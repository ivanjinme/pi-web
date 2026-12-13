"use client";

import { useState, useCallback, useRef, useEffect, useMemo, useReducer } from "react";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type {
  AgentMessage,
  ExtensionStatusItem,
  ExtensionUiRequest,
  ExtensionWidgetItem,
  SessionContext,
  SessionInfo,
  SessionRef,
  SessionTreeNode,
  UserMessage,
} from "@/lib/types";
import { normalizeToolCalls } from "@/lib/normalize";
import { getDefaultAgentClient, sendAgentCommand } from "@/lib/agent-client";
import { resolveThinkingLevel } from "@/lib/thinking-level";
import type { AgentCommand, CompactCommandResult, QueuedMessages, SlashCommandInfo } from "@/lib/agent/protocol/commands";

import type { ComposerPart } from "@/lib/composer";
export type { QueuedMessages, SlashCommandInfo } from "@/lib/agent/protocol/commands";
import type { SessionStatsInfo } from "@/lib/pi-types";
import {
  INITIAL_STREAMING_STATE,
  reconcileUserMessage,
  streamReducer,
  type ClientAssistantMessageEvent,
} from "@/lib/streaming-message";
import { apiUrl } from "@/lib/api-base";
import { apiFetch } from "@/lib/api-fetch";
import { createEventStream, EVENT_STREAM_CLOSED, EVENT_STREAM_OPEN, type EventStreamLike } from "@/lib/event-stream";

export interface SessionData {
  sessionId: string;
  filePath: string;
  info?: SessionInfo | null;
  tree: SessionTreeNode[];
  leafId: string | null;
  context: SessionContext;
}

interface AgentEvent {
  type: string;
  [key: string]: unknown;
}

type AgentStateResponse = {
  sessionFile?: string;
  contextUsage?: { percent: number | null; contextWindow: number; tokens: number | null } | null;
  systemPrompt?: string;
  thinkingLevel?: string;
  isStreaming?: boolean;
  isPromptRunning?: boolean;
  isBashRunning?: boolean;
  isCompacting?: boolean;
  extensionStatuses?: ExtensionStatusItem[];
  extensionWidgets?: ExtensionWidgetItem[];
  queuedMessages?: { steering?: string[]; followUp?: string[] } | null;
};

function normalizeQueuedMessages(q?: { steering?: string[]; followUp?: string[] } | null): QueuedMessages {
  return { steering: q?.steering ?? [], followUp: q?.followUp ?? [] };
}

type ExtensionUiDialogRequest = Extract<ExtensionUiRequest, { method: "select" | "confirm" | "input" | "editor" }>;
type ExtensionUiCustomRequest = Extract<ExtensionUiRequest, { method: "custom" }>;
export type NoticeType = "info" | "success" | "warning" | "error";

export type NoticeItem = {
  id: string;
  message: string;
  type: NoticeType;
  createdAt: number;
};

export type AgentPhase =
  | { kind: "waiting_model" }
  | { kind: "running_command" }
  | { kind: "running_tools"; tools: { id: string; name: string }[] }
  | null;

export interface CompactResultInfo {
  reason: "manual" | "threshold" | "overflow" | "auto" | string;
  tokensBefore: number;
  estimatedTokensAfter: number;
}

const BUILTIN_COMMAND_NAMES = new Set(["compact", "reload", "name"]);

export type SubmitInputResult = "accepted" | "rejected" | "unknown";

export type BuiltinSlashCommandResult =
  | { handled: false }
  | { handled: true; message?: string; error?: string; rejected?: boolean };

export interface UseAgentSessionOptions {
  session: SessionRef | null;
  newSessionCwd: string | null;
  isCurrentChat: () => boolean;
  onDraftWorkspace?: (cwd: string | null) => void;
  onAgentEnd?: () => void;
  onSessionCreated?: (session: SessionRef) => void;
  onSessionForked?: (newSessionId: string) => void;
  modelsRefreshKey?: number;
  sessionReload?: { sessionId: string } | null;
  chatInputRef?: React.RefObject<ChatInputHandle | null>;
  conversationHidden?: boolean;
  onBranchDataChange?: (tree: SessionTreeNode[], activeLeafId: string | null, onLeafChange: (leafId: string | null) => void) => void;
  onSystemPromptChange?: (prompt: string | null) => void;
}

export type ThinkingLevelOption = ThinkingLevel;

const PROMPT_SETTLE_INITIAL_DELAY_MS = 800;
const PROMPT_SETTLE_POLL_MS = 600;
const PROMPT_SETTLE_MAX_MS = 20_000;
const AGENT_STATE_RECONCILE_MS = 15_000;
const BASH_STATE_RECONCILE_MS = 1_000;
const EVENT_STREAM_CONNECT_TIMEOUT_MS = 5_000;
const RELOAD_SUCCESS_NOTICE_DURATION_MS = 3_000;
type EventStreamConnectionStatus = "connected" | "timeout" | "closed";

type EventStreamConnectionResult = {
  status: EventStreamConnectionStatus;
  source: EventStreamLike;
  httpStatus?: number;
};

class EventStreamConnectionError extends Error {
  constructor(status: Exclude<EventStreamConnectionStatus, "connected">, public readonly httpStatus?: number) {
    super(status === "timeout"
      ? "Timed out connecting to the agent event stream. Please try again."
      : "Failed to connect to the agent event stream. Please try again.");
    this.name = "EventStreamConnectionError";
  }
}

/** 跨模块副本也能识别的协议错误码；不依赖 instanceof。 */
function hasProtocolCode(error: unknown, code: string): boolean {
  return error instanceof Error && (error as { code?: unknown }).code === code;
}

function isRejectedCommand(error: unknown): boolean {
  return ["invalid_command", "invalid_argument", "session_not_found", "command_failed", "unauthorized",
    "forbidden_origin", "payload_too_large", "not_found", "forbidden", "conflict"]
    .some((code) => hasProtocolCode(error, code));
}

function promptExtras(images?: Pick<AttachedImage, "data" | "mimeType">[], parts?: ComposerPart[]) {
  return {
    ...(parts ? { parts } : {}),
    ...(images?.length ? { images: images.map(({ data, mimeType }) => ({ type: "image" as const, data, mimeType })) } : {}),
  };
}

function createNoticeId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isCompactionCancellation(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /compaction cancelled|\baborterror\b|\b(?:this |the )?operation was aborted\b/i.test(message)
    || (error instanceof Error && error.name === "AbortError");
}

function readCompactResult(result: unknown, reason: string): CompactResultInfo | null {
  if (!result || typeof result !== "object") return null;
  const r = result as CompactCommandResult;
  if (typeof r.tokensBefore !== "number" || typeof r.estimatedTokensAfter !== "number") return null;
  return { reason, tokensBefore: r.tokensBefore, estimatedTokensAfter: r.estimatedTokensAfter };
}

export interface ChatInputHandle {
  insertText: (text: string) => void;
  prependText: (text: string) => void;
  addImages: (files: File[]) => void;
}

export interface AttachedImage {
  data: string;
  mimeType: string;
  previewUrl: string;
}

type SelectedModel = { provider: string; modelId: string };
type ModelEntry = { id: string; name: string; provider: string };
type ModelsResponse = {
  models: Record<string, string>;
  modelList?: ModelEntry[];
  defaultModel?: SelectedModel | null;
  thinkingLevels?: Record<string, ThinkingLevel[]>;
  modelError?: string;
};

export function useAgentSession(opts: UseAgentSessionOptions) {
  const {
    session, newSessionCwd, onAgentEnd, onSessionCreated, onSessionForked,
    modelsRefreshKey, sessionReload, onBranchDataChange, onSystemPromptChange, isCurrentChat, onDraftWorkspace, chatInputRef,
    conversationHidden = false,
  } = opts;

  const isNew = session === null;

  const [data, setData] = useState<SessionData | null>(null);
  const [loading, setLoading] = useState(!isNew);
  const [error, setError] = useState<string | null>(null);
  const [activeLeafId, setActiveLeafId] = useState<string | null>(null);
  const [branchRevision, setBranchRevision] = useState(0);
  const [messages, setMessages] = useState<AgentMessage[]>([]);
  const [entryIds, setEntryIds] = useState<string[]>([]);
  const [deliveries, setDeliveries] = useState<SessionContext["deliveries"]>();
  const [streamState, dispatch] = useReducer(streamReducer, INITIAL_STREAMING_STATE);
  const [agentRunning, setAgentRunning] = useState(false);
  const [isSettlingPrompt, setIsSettlingPrompt] = useState(false);
  const [bashRunning, setBashRunning] = useState(false);
  const [pendingBash, setPendingBash] = useState<{ command: string; excludeFromContext: boolean } | null>(null);
  const [modelNames, setModelNames] = useState<Record<string, string>>({});
  const [modelList, setModelList] = useState<ModelEntry[]>([]);
  const [modelError, setModelError] = useState<string | null>(null);
  const [modelThinkingLevels, setModelThinkingLevels] = useState<Record<string, ThinkingLevel[]>>({});
  const [newSessionModel, setNewSessionModel] = useState<SelectedModel | null>(null);
  const [newSessionDefaultModel, setNewSessionDefaultModel] = useState<SelectedModel | null>(null);
  const [requestedThinkingLevel, setThinkingLevel] = useState<ThinkingLevelOption | null>(isNew ? "medium" : null);
  const [retryInfo, setRetryInfo] = useState<{ attempt: number; maxAttempts: number; errorMessage?: string } | null>(null);
  const [contextUsage, setContextUsage] = useState<{ percent: number | null; contextWindow: number; tokens: number | null } | null>(null);
  const [systemPrompt, setSystemPrompt] = useState<string | null>(null);
  const [forkingEntryId, setForkingEntryId] = useState<string | null>(null);
  const [currentModelOverride, setCurrentModelOverride] = useState<{ provider: string; modelId: string } | null>(null);
  const [pendingModel, setPendingModel] = useState<{ provider: string; modelId: string } | null>(null);
  const [isCompacting, setIsCompacting] = useState(false);
  const [compactResult, setCompactResult] = useState<CompactResultInfo | null>(null);
  const [agentPhase, setAgentPhase] = useState<AgentPhase>(null);
  const [pendingToolResultIds, setPendingToolResultIds] = useState<ReadonlySet<string>>();
  const [slashCommands, setSlashCommands] = useState<SlashCommandInfo[]>([]);
  const [slashCommandsLoading, setSlashCommandsLoading] = useState(false);
  const [notices, setNotices] = useState<NoticeItem[]>([]);
  const [extensionDialog, setExtensionDialog] = useState<ExtensionUiDialogRequest | null>(null);
  const [extensionCustomUi, setExtensionCustomUi] = useState<ExtensionUiCustomRequest | null>(null);
  const [extensionStatuses, setExtensionStatuses] = useState<ExtensionStatusItem[]>([]);
  const [extensionWidgets, setExtensionWidgets] = useState<ExtensionWidgetItem[]>([]);
  const [queuedMessages, setQueuedMessages] = useState<QueuedMessages>({ steering: [], followUp: [] });

  const eventSourceRef = useRef<EventStreamLike | null>(null);
  const sessionIdRef = useRef<string | null>(session?.id ?? null);
  const agentRunningRef = useRef(false);
  const bashRunningRef = useRef(false);
  const bashRecoveryIdRef = useRef(0);
  const handleAgentEventRef = useRef<((event: AgentEvent) => void) | null>(null);
  const initialScrollDoneRef = useRef(false);
  const lastUserMsgRef = useRef<HTMLDivElement | null>(null);
  const pendingScrollToUserRef = useRef(false);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const ensuringNewSessionRef = useRef<Promise<string | null> | null>(null);
  const draftRuntimeCwdRef = useRef<string | null>(null);
  const newSessionPromotedRef = useRef(false);
  const promptRunIdRef = useRef(0);
  const finishingPromptRef = useRef<number | null>(null);
  const compactionReadIdRef = useRef(0);
  const optimisticUserMessageRef = useRef<UserMessage | null>(null);
  const compactingRef = useRef(false);
  const manualCompactionRef = useRef(false);
  const recoveringCompactionRef = useRef<{ refreshing: boolean } | null>(null);

  const updateCompacting = useCallback((value: boolean) => {
    compactingRef.current = value;
    setIsCompacting(value);
  }, []);


  const currentModel = currentModelOverride ?? data?.context.model ?? pendingModel ?? null;
  const displayModel = isNew ? (newSessionModel ?? newSessionDefaultModel) : currentModel;
  const thinkingLevel = isNew
    ? resolveThinkingLevel(requestedThinkingLevel, displayModel ? modelThinkingLevels[`${displayModel.provider}:${displayModel.modelId}`] : undefined)
    : requestedThinkingLevel;

  const sessionStats = useMemo(() => {
    const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
    let cost = 0;
    let userMessages = 0;
    let assistantMessages = 0;
    let toolResults = 0;
    let toolCalls = 0;
    for (const msg of messages) {
      if (msg.role === "user") userMessages += 1;
      if (msg.role === "toolResult") toolResults += 1;
      if (msg.role !== "assistant") continue;
      assistantMessages += 1;
      const u = (msg as import("@/lib/types").AssistantMessage).usage;
      toolCalls += (msg as import("@/lib/types").AssistantMessage).content.filter((c) => c.type === "toolCall").length;
      if (!u) continue;
      tokens.input += u.input ?? 0;
      tokens.output += u.output ?? 0;
      tokens.cacheRead += u.cacheRead ?? 0;
      tokens.cacheWrite += u.cacheWrite ?? 0;
      cost += u.cost?.total ?? 0;
    }
    tokens.total = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
    if (tokens.total === 0 && messages.length === 0) return null;
    return {
      sessionFile: data?.filePath || undefined,
      sessionId: sessionIdRef.current ?? session?.id ?? "",
      sessionName: data?.info?.name,
      userMessages,
      assistantMessages,
      toolCalls,
      toolResults,
      totalMessages: messages.length,
      tokens,
      cost,
      ...(contextUsage ? { contextUsage } : {}),
    } satisfies SessionStatsInfo;
  }, [messages, contextUsage, data?.filePath, data?.info?.name, session?.id]);

  // 服务端只回收内存、不保存未落盘草稿；旧 ID 无法再 resume。
  const forgetExpiredDraft = useCallback(() => {
    if (!isNew || newSessionPromotedRef.current || !sessionIdRef.current) return false;
    sessionIdRef.current = null;
    draftRuntimeCwdRef.current = null;
    onDraftWorkspace?.(null);
    ensuringNewSessionRef.current = null;
    eventSourceRef.current?.close();
    eventSourceRef.current = null;
    return true;
  }, [isNew, onDraftWorkspace]);

  const promoteSavedSession = useCallback(() => {
    const id = sessionIdRef.current;
    const cwd = draftRuntimeCwdRef.current;
    if (!isNew || !cwd || !id || newSessionPromotedRef.current) return;
    newSessionPromotedRef.current = true;
    onSessionCreated?.({ id, cwd });
  }, [isNew, onSessionCreated]);

  const loadSession = useCallback(async (sid: string, showLoading = false, includeState: boolean | "before-history" = false, isCurrent: () => boolean = () => true) => {
    const fetchState = async () => {
      try {
        const res = await apiFetch(apiUrl(`/sessions/${encodeURIComponent(sid)}/state`));
        if (!res.ok) return null;
        return await res.json() as { running: boolean; state?: AgentStateResponse };
      } catch (error) {
        console.error("Failed to load agent state:", error);
        return null;
      }
    };
    let messagesLoaded = false;
    try {
      if (showLoading) setLoading(true);
      // 挂载时先读运行状态：如果已空闲，随后读取的历史一定覆盖已保存的交付。
      const mountedState = includeState === "before-history" ? await fetchState() : null;
      if (!isCurrent()) return null;
      const params = new URLSearchParams({ deferThinking: "1", deferMedia: "1", tree: "preview" });
      const res = await apiFetch(apiUrl(`/sessions/${encodeURIComponent(sid)}?${params}`));
      if (!isCurrent()) return null;
      if (res.status === 404) {
        if (showLoading) {
          setData(null);
          setActiveLeafId(null);
          setMessages([]);
          setEntryIds([]);
          setDeliveries(undefined);
          setError(null);
        }
        return null;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await res.json() as SessionData;
      if (sessionIdRef.current !== sid || !isCurrent()) return null;
      setData(d);
      setActiveLeafId(d.leafId);
      setMessages(d.context.messages);
      setEntryIds(d.context.entryIds ?? []);
      setDeliveries(d.context.deliveries);
      setCurrentModelOverride(null);
      setError(null);
      if (d.context.thinkingLevel) {
        setThinkingLevel(d.context.thinkingLevel as ThinkingLevelOption);
      }
      promoteSavedSession();

      messagesLoaded = true;
      if (showLoading) setLoading(false);
      if (!includeState) return null;

      const agentState = includeState === "before-history" ? mountedState : await fetchState();
      if (!agentState || sessionIdRef.current !== sid || !isCurrent()) return null;
      const liveState = agentState.state;
      if (liveState) {
        if (liveState.contextUsage !== undefined) setContextUsage(liveState.contextUsage ?? null);
        if (liveState.systemPrompt !== undefined) setSystemPrompt(liveState.systemPrompt ?? null);
        if (liveState.thinkingLevel !== undefined) setThinkingLevel((liveState.thinkingLevel as ThinkingLevelOption) ?? null);
        if (liveState.extensionStatuses !== undefined) setExtensionStatuses(liveState.extensionStatuses ?? []);
        if (liveState.extensionWidgets !== undefined) setExtensionWidgets(liveState.extensionWidgets ?? []);
        if (liveState.queuedMessages !== undefined) setQueuedMessages(normalizeQueuedMessages(liveState.queuedMessages));
      } else if (!agentState.running) {
        setQueuedMessages({ steering: [], followUp: [] });
      }
      return agentState;
    } catch (e) {
      if (isCurrent()) setError(String(e));
      return null;
    } finally {
      if (showLoading && !messagesLoaded && isCurrent()) setLoading(false);
    }
  }, [promoteSavedSession]);

  const loadContext = useCallback(async (sid: string, leafId: string | null) => {
    try {
      const params = new URLSearchParams({ deferThinking: "1", deferMedia: "1" });
      if (leafId) params.set("leafId", leafId);
      const url = apiUrl(`/sessions/${encodeURIComponent(sid)}/context?${params}`);
      const res = await apiFetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await res.json() as { context: SessionContext };
      setMessages(d.context.messages);
      setEntryIds(d.context.entryIds ?? []);
      setDeliveries(d.context.deliveries);
      // 常规快照会推进叶节点，只有主动换分支才重置轨迹视图。
      setBranchRevision((revision) => revision + 1);
    } catch (e) {
      console.error("Failed to load context:", e);
    }
  }, []);

  const ensureNewSession = useCallback(async () => {
    if (sessionIdRef.current) return sessionIdRef.current;
    if (!isNew) return null;
    if (ensuringNewSessionRef.current) return ensuringNewSessionRef.current;

    const promise = (async () => {
      const selectedModel = newSessionModel ?? newSessionDefaultModel;
      if (selectedModel) setPendingModel(selectedModel);
      const res = await apiFetch(apiUrl("/agent/new"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(newSessionCwd ? { cwd: newSessionCwd } : {}),
          type: "ensure_session",
          ...(selectedModel ? { provider: selectedModel.provider, modelId: selectedModel.modelId } : {}),
          ...(thinkingLevel !== null ? { thinkingLevel } : {}),
        }),
      });
      const result = await res.json() as { sessionId: string; cwd: string; error?: { message?: string } };
      if (!res.ok) throw new Error(result.error?.message ?? `HTTP ${res.status}`);
      draftRuntimeCwdRef.current = result.cwd;
      sessionIdRef.current = result.sessionId;
      onDraftWorkspace?.(result.cwd);
      return result.sessionId;
    })();

    ensuringNewSessionRef.current = promise;
    try {
      return await promise;
    } finally {
      ensuringNewSessionRef.current = null;
    }
  }, [isNew, newSessionCwd, newSessionModel, newSessionDefaultModel, thinkingLevel, onDraftWorkspace]);

  const loadSlashCommands = useCallback(async () => {
    const sid = sessionIdRef.current ?? (newSessionCwd ? await ensureNewSession() : null);
    if (!sid) {
      setSlashCommands([]);
      return [] as SlashCommandInfo[];
    }
    setSlashCommandsLoading(true);
    try {
      const data = await sendAgentCommand(sid, { type: "get_commands" });
      const commands = data?.commands ?? [];
      setSlashCommands(commands);
      return commands;
    } catch (e) {
      console.error("Failed to load slash commands:", e);
      setSlashCommands([]);
      return [] as SlashCommandInfo[];
    } finally {
      setSlashCommandsLoading(false);
    }
  }, [ensureNewSession, newSessionCwd]);

  const connectEvents = useCallback((sid: string): Promise<EventStreamConnectionResult> => {
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }
    const es = createEventStream(getDefaultAgentClient().routes.events(sid));
    eventSourceRef.current = es;

    return new Promise((resolve) => {
      let settled = false;
      const settle = (status: EventStreamConnectionStatus, httpStatus?: number) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        resolve({ status, source: es, httpStatus });
      };
      const timeout = setTimeout(() => settle("timeout"), EVENT_STREAM_CONNECT_TIMEOUT_MS);

      es.onmessage = (e) => {
        if (eventSourceRef.current !== es || sessionIdRef.current !== sid) return;
        try {
          const event = JSON.parse(e.data) as AgentEvent;
          if (event.type === "connected") settle("connected");
          handleAgentEventRef.current?.(event);
        } catch {
          // ignore
        }
      };
      es.onerror = (error) => {
        if (es.readyState === EVENT_STREAM_CLOSED) {
          // 仅终止性错误进入 CLOSED；鉴权失败不可另起重连循环。
          const httpStatus = (error as { status?: number } | null)?.status;
          settle("closed", httpStatus);
        }
        // 暂时性错误保持 CONNECTING，由 fetch SSE 客户端携带游标重连。
        // The timeout above resolves only to let callers decide whether this
        // connection must be ready before they continue.
      };
    });
  }, []);

  const ensureEventsConnected = useCallback(async (sid: string) => {
    const result = await connectEvents(sid);
    if (result.status === "connected" || result.source.readyState === EVENT_STREAM_OPEN) return;
    if (eventSourceRef.current === result.source) eventSourceRef.current = null;
    result.source.close();
    throw new EventStreamConnectionError(result.status, result.httpStatus);
  }, [connectEvents]);

  const respondToExtensionUi = useCallback(async (
    request: ExtensionUiDialogRequest,
    response: { value: string } | { confirmed: boolean } | { cancelled: true },
  ) => {
    const sid = sessionIdRef.current;
    setExtensionDialog((current) => current?.id === request.id ? null : current);
    if (!sid) return;
    try {
      await sendAgentCommand(sid, {
        type: "extension_ui_response",
        id: request.id,
        ...response,
      });
    } catch (e) {
      console.error("Failed to send extension UI response:", e);
    }
  }, []);

  const sendExtensionCustomInput = useCallback(async (request: ExtensionUiCustomRequest, data: string) => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      await sendAgentCommand(sid, {
        type: "extension_ui_input",
        id: request.id,
        data,
      });
    } catch (e) {
      console.error("Failed to send extension custom UI input:", e);
    }
  }, []);

  const addNotice = useCallback((notice: { id?: string; message: string; type?: NoticeType }) => {
    const message = notice.message.trim();
    if (!message) return;
    setNotices((current) => [...current, {
      id: notice.id ?? createNoticeId(),
      message,
      type: notice.type ?? "info",
      createdAt: Date.now(),
    }]);
  }, []);

  const handleExtensionUiRequest = useCallback((request: ExtensionUiRequest) => {
    switch (request.method) {
      case "select":
      case "confirm":
      case "input":
      case "editor":
        setExtensionDialog(request);
        break;
      case "notify": {
        addNotice({
          id: request.id,
          message: request.message,
          type: request.notifyType ?? "info",
        });
        break;
      }
      case "setStatus":
        setExtensionStatuses((prev) => {
          const rest = prev.filter((item) => item.key !== request.statusKey);
          return request.statusText !== undefined
            ? [...rest, { key: request.statusKey, text: request.statusText }]
            : rest;
        });
        break;
      case "setWidget":
        setExtensionWidgets((prev) => {
          const rest = prev.filter((item) => item.key !== request.widgetKey);
          return request.widgetLines
            ? [...rest, {
                key: request.widgetKey,
                lines: request.widgetLines,
                placement: request.widgetPlacement ?? "aboveEditor",
              }]
            : rest;
        });
        break;
      case "setTitle":
        if (request.title) document.title = request.title;
        break;
      case "set_editor_text":
        chatInputRef?.current?.insertText(request.text);
        break;
      case "custom":
        setExtensionCustomUi((current) => {
          if (request.closed) return current?.id === request.id ? null : current;
          return request;
        });
        break;
    }
  }, [addNotice, chatInputRef]);

  const discardUnconfirmedUserMessage = useCallback(() => {
    const unconfirmed = optimisticUserMessageRef.current;
    optimisticUserMessageRef.current = null;
    if (!unconfirmed) return;
    setMessages((current) => current.filter((message) => message !== unconfirmed));
    pendingScrollToUserRef.current = false;
  }, []);

  const refreshSettledPrompt = useCallback(async (sid = sessionIdRef.current, runId = promptRunIdRef.current) => {
    const isCurrent = () => isCurrentChat() && promptRunIdRef.current === runId && sessionIdRef.current === sid;
    if (!isCurrent() || !agentRunningRef.current || finishingPromptRef.current === runId) return;
    finishingPromptRef.current = runId;
    compactionReadIdRef.current++;
    setIsSettlingPrompt(true);
    try {
      // 结算事件、prompt_done 和轮询共用一次刷新，避免旧快照覆盖新输入。
      if (sid) await loadSession(sid, false, true, isCurrent);
    } finally {
      if (finishingPromptRef.current === runId) {
        finishingPromptRef.current = null;
        setIsSettlingPrompt(false);
      }
      if (isCurrent() && agentRunningRef.current) {
        discardUnconfirmedUserMessage();
        agentRunningRef.current = false;
        setAgentRunning(false);
        setAgentPhase(null);
        setPendingToolResultIds(undefined);
        setRetryInfo(null);
        dispatch({ type: "end" });
        onAgentEnd?.();
      }
    }
  }, [discardUnconfirmedUserMessage, isCurrentChat, loadSession, onAgentEnd]);

  const waitForPromptSettlement = useCallback(async (sid: string, runId?: number) => {
    await delay(PROMPT_SETTLE_INITIAL_DELAY_MS);
    const startedAt = Date.now();

    while (agentRunningRef.current && Date.now() - startedAt < PROMPT_SETTLE_MAX_MS) {
      if (runId !== undefined && promptRunIdRef.current !== runId) return;
      try {
        const res = await apiFetch(apiUrl(`/agent/${encodeURIComponent(sid)}`));
        if (res.ok) {
          const data = await res.json() as { running?: boolean; state?: AgentStateResponse };
          const state = data.state;
          if (!data.running || !state || (!state.isStreaming && !state.isPromptRunning)) {
            await refreshSettledPrompt(sid, runId);
            return;
          }
        }
      } catch {
        // SSE remains the primary completion path.
      }
      await delay(PROMPT_SETTLE_POLL_MS);
    }
  }, [refreshSettledPrompt]);

  const waitForBashSettlement = useCallback(async (sid: string) => {
    const recoveryId = bashRecoveryIdRef.current + 1;
    bashRecoveryIdRef.current = recoveryId;

    while (
      bashRunningRef.current
      && bashRecoveryIdRef.current === recoveryId
      && sessionIdRef.current === sid
    ) {
      await delay(BASH_STATE_RECONCILE_MS);
      try {
        const res = await apiFetch(apiUrl(`/agent/${encodeURIComponent(sid)}`));
        if (!res.ok) continue;
        const data = await res.json() as { state?: AgentStateResponse };
        if (data.state?.isBashRunning) continue;

        await loadSession(sid);
        if (bashRecoveryIdRef.current !== recoveryId || sessionIdRef.current !== sid) return;
        bashRunningRef.current = false;
        setBashRunning(false);
        setPendingBash(null);
        return;
      } catch {
        // Keep polling while the page is mounted; network recovery is transparent.
      }
    }
  }, [loadSession]);

  const finishMountedCompaction = useCallback(async (sid: string, reload: boolean) => {
    const recovery = recoveringCompactionRef.current;
    if (!recovery || recovery.refreshing) return;
    recovery.refreshing = true;
    const isCurrent = () => recoveringCompactionRef.current === recovery;
    try {
      if (reload) await loadSession(sid, false, true, isCurrent);
    } finally {
      // 刷新期间保持禁用发送，避免旧消息覆盖新一轮对话。
      if (isCurrent()) {
        recoveringCompactionRef.current = null;
        updateCompacting(false);
      }
    }
  }, [loadSession, updateCompacting]);

  // Reconcile client streaming state with the server. When SSE events are
  // missed (network drop, mobile tab backgrounded, half-open connection),
  // agent_settled never arrives and the UI stays in streaming state forever.
  // If the server reports idle while we still think it's running, finish
  // through the same path as prompt_done.
  const reconcileAgentState = useCallback(async (sid: string) => {
    const recovery = recoveringCompactionRef.current;
    if (recovery?.refreshing || (!agentRunningRef.current && !recovery)) return;
    const runId = promptRunIdRef.current;
    try {
      const res = await apiFetch(apiUrl(`/agent/${encodeURIComponent(sid)}`));
      if (!res.ok) return;
      const data = await res.json() as { running?: boolean; state?: AgentStateResponse };
      // A slow response can straddle a run boundary (previous run finished
      // and the user already started the next one while this request was in
      // flight) — everything in it is stale, drop it.
      if (promptRunIdRef.current !== runId || recoveringCompactionRef.current !== recovery || recovery?.refreshing) return;
      const state = data.state;
      if (state?.sessionFile) promoteSavedSession();
      if (recovery && !state?.isCompacting) {
        await finishMountedCompaction(sid, true);
        return;
      }
      // Mirror compaction state unconditionally: a missed compaction_end
      // would otherwise leave the "Stop compaction" UI stuck. No state
      // (wrapper destroyed) means nothing is compacting.
      updateCompacting(state?.isCompacting ?? false);
      setQueuedMessages(normalizeQueuedMessages(state?.queuedMessages));
      const busy = data.running && state
        && (state.isStreaming || state.isPromptRunning || state.isCompacting);
      if (busy || !agentRunningRef.current) return;
      if (state) {
        if (state.contextUsage !== undefined) setContextUsage(state.contextUsage ?? null);
        if (state.systemPrompt !== undefined) setSystemPrompt(state.systemPrompt ?? null);
        if (state.extensionStatuses !== undefined) setExtensionStatuses(state.extensionStatuses ?? []);
        if (state.extensionWidgets !== undefined) setExtensionWidgets(state.extensionWidgets ?? []);
      }
      await refreshSettledPrompt(sid, runId);
    } catch {
      // Network still down — the next poll / visibility / online tick retries.
    }
  }, [finishMountedCompaction, refreshSettledPrompt, promoteSavedSession, updateCompacting]);

  // 对账覆盖正在运行的 prompt，以及页面挂载时已在进行的压缩。
  useEffect(() => {
    if (!agentRunning && !(isCompacting && recoveringCompactionRef.current)) return;
    const reconcile = () => {
      // Read the ref on every tick: for brand-new sessions the id is
      // assigned only after ensure_session returns.
      const sid = sessionIdRef.current;
      if (sid) void reconcileAgentState(sid);
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") reconcile();
    };
    const interval = setInterval(reconcile, AGENT_STATE_RECONCILE_MS);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", reconcile);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", reconcile);
    };
  }, [agentRunning, isCompacting, reconcileAgentState]);

  useEffect(() => {
    agentRunningRef.current = agentRunning;
  }, [agentRunning]);

  const loadModels = useCallback(async (signal?: AbortSignal) => {
    const modelCwd = newSessionCwd ?? session?.cwd ?? "";
    const modelsUrl = apiUrl(modelCwd ? `/models?cwd=${encodeURIComponent(modelCwd)}` : "/models");
    const res = await apiFetch(modelsUrl, signal ? { signal } : undefined);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const d = await res.json() as ModelsResponse;
    setModelNames(d.models);
    setModelError(d.modelError ?? null);
    setModelThinkingLevels(d.thinkingLevels ?? {});
    const nextModelList = d.modelList ?? [];
    setModelList(nextModelList);
    if (isNew) {
      const match = d.defaultModel
        ? nextModelList.find((m) => m.id === d.defaultModel?.modelId && m.provider === d.defaultModel?.provider)
        : undefined;
      const displayModel = match ?? nextModelList[0];
      setNewSessionDefaultModel(displayModel ? { provider: displayModel.provider, modelId: displayModel.id } : null);
    }
  }, [isNew, newSessionCwd, session?.cwd]);

  const refreshReloadedResources = useCallback(async (sid: string) => {
    if (sessionIdRef.current !== sid) return;
    try {
      const [state] = await Promise.all([
        sendAgentCommand(sid, { type: "get_state" }),
        loadSlashCommands(),
        loadModels().catch((err) => console.error("Failed to refresh models after reload:", err)),
      ]);
      if (sessionIdRef.current !== sid || !state) return;
      setSystemPrompt(state.systemPrompt ?? null);
      setThinkingLevel((state.thinkingLevel as ThinkingLevelOption) ?? null);
      setExtensionStatuses(state.extensionStatuses ?? []);
      setExtensionWidgets(state.extensionWidgets ?? []);
    } catch (err) {
      console.error("Failed to refresh session resources after reload:", err);
    }
  }, [loadModels, loadSlashCommands]);

  const handledSessionReload = useRef(sessionReload);
  useEffect(() => {
    if (handledSessionReload.current === sessionReload) return;
    handledSessionReload.current = sessionReload;
    // 空闲会话可能没有 SSE；插件页成功后仍要刷新。
    if (sessionReload) void refreshReloadedResources(sessionReload.sessionId);
  }, [sessionReload, refreshReloadedResources]);

  const handleAgentEvent = useCallback((event: AgentEvent) => {
    switch (event.type) {
      case "connected":
        dispatch({ type: "end" });
        if (event.isStreaming === true) {
          agentRunningRef.current = true;
          setAgentRunning(true);
          setAgentPhase({ kind: "waiting_model" });
        }
        break;
      case "session_reloaded":
        if (sessionIdRef.current) void refreshReloadedResources(sessionIdRef.current);
        break;
      case "session_info_changed": {
        const name = typeof event.name === "string" ? event.name : undefined;
        setData((current) => current?.info ? { ...current, info: { ...current.info, name } } : current);
        break;
      }
      case "agent_start":
        // 扩展可在上轮结算事件之后立即启动新一轮；重试不会进入此分支。
        if (finishingPromptRef.current !== null) {
          promptRunIdRef.current++;
          finishingPromptRef.current = null;
          setIsSettlingPrompt(false);
          setPendingToolResultIds(undefined);
          setRetryInfo(null);
        }
        agentRunningRef.current = true;
        setAgentRunning(true);
        setAgentPhase({ kind: "waiting_model" });
        dispatch({ type: "start" });
        break;
      case "agent_settled":
      case "prompt_done":
        // Pi 的 agent_end 之后还可能自动重试；交付和进展以真实结算为准。
        void refreshSettledPrompt();
        break;
      case "session_saved":
        promoteSavedSession();
        break;
      case "prompt_error":
        discardUnconfirmedUserMessage();
        addNotice({ type: "error", message: (event.errorMessage as string | undefined) ?? "Command failed" });
        break;
      case "extension_error":
        addNotice({
          type: "error",
          message: (event.error as string | undefined) ?? "Extension command failed",
        });
        break;
      case "message_start":
      case "message_update": {
        if (!agentRunningRef.current || finishingPromptRef.current !== null) break;
        if (event.type === "message_start") {
          const message = event.message as AgentMessage | undefined;
          if (message?.role === "user") break;
          if (message?.role === "assistant") {
            dispatch({ type: "snapshot", message });
            if (message.content.length > 0) setAgentPhase(null);
          } else if (message) {
            setAgentPhase(null);
          }
        } else {
          const delta = event.assistantMessageEvent as ClientAssistantMessageEvent | undefined;
          if (delta) {
            dispatch({ type: "delta", event: delta });
            if (delta.type !== "toolcall_start" && delta.type !== "toolcall_delta") {
              setAgentPhase(null);
            }
          }
        }
        break;
      }
      case "message_end": {
        // 结算快照已包含本轮消息，不再合并延迟到达的消息事件。
        if (!agentRunningRef.current || finishingPromptRef.current !== null) break;
        const completed = event.message as AgentMessage | undefined;
        if (completed && completed.role === "user") {
          // 首条用户确认替换本地气泡；标记只消费一次，后续队列投递正常追加。
          const optimistic = optimisticUserMessageRef.current;
          optimisticUserMessageRef.current = null;
          const files = event.previousTurnFiles as UserMessage["settledFiles"];
          const ranges = event.previousTurnFileChangeRanges as UserMessage["fileChangeRanges"];
          setMessages((prev) => reconcileUserMessage(prev, optimistic, completed,
            Array.isArray(files) ? { settledFiles: files, fileChangeRanges: ranges } : undefined));
        } else if (completed) {
          setMessages((prev) => [...prev, normalizeToolCalls(completed)]);
          if (completed.role === "toolResult") {
            setPendingToolResultIds((prev) => {
              if (!prev?.has(completed.toolCallId)) return prev;
              const next = new Set(prev);
              next.delete(completed.toolCallId);
              return next.size ? next : undefined;
            });
          }
        }
        dispatch({ type: "end" });
        setAgentPhase({ kind: "waiting_model" });
        break;
      }
      case "tool_execution_start":
      case "tool_execution_end": {
        const id = event.toolCallId as string;
        // 并行执行先结束，工具结果等整批完成后才发布；轨迹在结果到达前继续显示运行中。
        if (!agentRunningRef.current || finishingPromptRef.current !== null) break;
        setPendingToolResultIds((prev) => prev?.has(id) ? prev : new Set(prev).add(id));
        if (event.type === "tool_execution_start") {
          const name = event.toolName as string;
          setAgentPhase((prev) => {
            const tools = prev?.kind === "running_tools" ? [...prev.tools] : [];
            if (!tools.some((tool) => tool.id === id)) tools.push({ id, name });
            return { kind: "running_tools", tools };
          });
          break;
        }
        setAgentPhase((prev) => {
          if (prev?.kind !== "running_tools") return prev;
          const tools = prev.tools.filter((tool) => tool.id !== id);
          if (tools.length === 0) return { kind: "waiting_model" };
          return { kind: "running_tools", tools };
        });
        break;
      }
      case "queue_update":
        setQueuedMessages({
          steering: [...((event.steering as string[] | undefined) ?? [])],
          followUp: [...((event.followUp as string[] | undefined) ?? [])],
        });
        break;
      case "auto_retry_start":
        setRetryInfo({ attempt: event.attempt as number, maxAttempts: event.maxAttempts as number, errorMessage: event.errorMessage as string | undefined });
        break;
      case "auto_retry_end":
        setRetryInfo(null);
        break;
      case "compaction_start":
        updateCompacting(true);
        setCompactResult(null);
        break;
      case "compaction_end": {
        // 本地 /compact 等命令返回后统一刷新，避免 SSE 重复读历史或提前解锁输入。
        if (manualCompactionRef.current) break;
        const sid = sessionIdRef.current;
        const succeeded = !event.errorMessage && !event.aborted;
        if (event.errorMessage) {
          setCompactResult(null);
        } else if (!event.aborted) {
          setCompactResult(readCompactResult(event.result, (event.reason as string | undefined) ?? "auto"));
        }
        if (sid && recoveringCompactionRef.current) {
          void finishMountedCompaction(sid, succeeded);
        } else {
          updateCompacting(false);
          if (sid && succeeded && finishingPromptRef.current === null) {
            const runId = promptRunIdRef.current;
            const stream = eventSourceRef.current;
            const readId = ++compactionReadIdRef.current;
            const isCurrent = () => promptRunIdRef.current === runId && eventSourceRef.current === stream
              && compactionReadIdRef.current === readId;
            void loadSession(sid, false, true, isCurrent);
          }
        }
        break;
      }
      case "extension_ui_request":
        handleExtensionUiRequest(event as ExtensionUiRequest);
        break;
    }
  }, [addNotice, discardUnconfirmedUserMessage, finishMountedCompaction, refreshSettledPrompt, handleExtensionUiRequest, loadSession, promoteSavedSession, refreshReloadedResources, updateCompacting]);
  handleAgentEventRef.current = handleAgentEvent;

  const sendMessage = useCallback(async (
    message: string,
    images?: Pick<AttachedImage, "data" | "mimeType">[],
    parts?: ComposerPart[],
    take: () => boolean = () => true,
  ): Promise<SubmitInputResult> => {
    const trimmedMessage = message.trim();
    if (!isCurrentChat() || (!trimmedMessage && !images?.length)) return "rejected";
    if (agentRunningRef.current || bashRunningRef.current || compactingRef.current) return "rejected";

    const isSlashCommandPrompt = !parts && !images?.length && trimmedMessage.startsWith("/");

    const promptRunId = promptRunIdRef.current + 1;

    const imageBlocks = images?.map((img) => ({ type: "image" as const, source: { type: "base64" as const, media_type: img.mimeType, data: img.data } }));
    const userMsg: UserMessage = {
      role: "user",
      content: imageBlocks?.length
        ? [...(message.trim() ? [{ type: "text" as const, text: message }] : []), ...imageBlocks]
        : message,
      timestamp: Date.now(),
    };
    setMessages((prev) => [...prev, userMsg]);
    optimisticUserMessageRef.current = userMsg;
    promptRunIdRef.current = promptRunId;
    agentRunningRef.current = true;
    setAgentRunning(true);
    setAgentPhase(isSlashCommandPrompt ? { kind: "running_command" } : { kind: "waiting_model" });
    dispatch({ type: "start" });
    pendingScrollToUserRef.current = true;

    const resetRejectedPrompt = () => {
      discardUnconfirmedUserMessage();
      agentRunningRef.current = false;
      setAgentRunning(false);
      setAgentPhase(null);
      setPendingToolResultIds(undefined);
      dispatch({ type: "end" });
    };

    let postingPrompt = false;
    try {
      const existingSid = session?.id ?? sessionIdRef.current ?? await ensuringNewSessionRef.current;
      const sid = existingSid ?? await ensureNewSession();
      if (!isCurrentChat()) return "rejected";
      if (!sid) throw new Error("Unable to create a session");

      if (isNew && newSessionModel && existingSid) {
        setPendingModel(newSessionModel);
        // SDK 切换模型时会重置推理档位。
        await sendAgentCommand(sid, { type: "set_model", provider: newSessionModel.provider, modelId: newSessionModel.modelId });
        if (thinkingLevel !== null) await sendAgentCommand(sid, { type: "set_thinking_level", level: thinkingLevel });
      }
      await ensureEventsConnected(sid);
      if (!isCurrentChat()) return "rejected";

      if (!take()) {
        resetRejectedPrompt();
        return "rejected";
      }
      postingPrompt = true;
      await sendAgentCommand(sid, {
        type: "prompt",
        message,
        ...promptExtras(images, parts),
      });
      if (isSlashCommandPrompt && isCurrentChat()) void waitForPromptSettlement(sid, promptRunId);
    } catch (e) {
      const rejected = !postingPrompt || isRejectedCommand(e);
      if (!isCurrentChat() || promptRunIdRef.current !== promptRunId) return rejected ? "rejected" : "unknown";
      console.error("Failed to send message:", e);
      const expired = (hasProtocolCode(e, "session_not_found")
        || (e instanceof EventStreamConnectionError && e.httpStatus === 404)) && forgetExpiredDraft();
      const errorMessage = e instanceof Error ? e.message : String(e);
      // 传输或响应异常无法证明服务端拒绝了 prompt。
      if (!rejected) {
        addNotice({ type: "warning", message: "Message delivery is unknown. Check the conversation before sending it again." });
        return "unknown";
      }
      resetRejectedPrompt();
      addNotice({
        type: "error",
        message: expired ? "This draft expired. Send again to start a new session." : errorMessage,
      });
      return "rejected";
    }
    return "accepted";
  }, [isNew, newSessionModel, thinkingLevel, session, ensureNewSession, ensureEventsConnected, isCurrentChat, waitForPromptSettlement, addNotice, discardUnconfirmedUserMessage, forgetExpiredDraft]);

  const executeBash = useCallback(async (command: string, excludeFromContext: boolean, take: () => boolean): Promise<SubmitInputResult> => {
    if (!isCurrentChat() || agentRunningRef.current || bashRunningRef.current || compactingRef.current) return "rejected";
    bashRunningRef.current = true;
    setBashRunning(true);
    let posted = false;
    try {
      const sid = sessionIdRef.current ?? session?.id ?? await ensureNewSession();
      if (!sid) throw new Error("Unable to create a session for the shell command");
      if (!isCurrentChat() || !take()) return "rejected";
      posted = true;
      setPendingBash({ command, excludeFromContext });
      const result = await sendAgentCommand(sid, { type: "bash", command, excludeFromContext });
      if (session || newSessionPromotedRef.current) {
        await loadSession(sid);
      } else {
        const message = { ...result, role: "bashExecution", command, excludeFromContext, timestamp: Date.now() } as const;
        setMessages((current) => [...current, message]);
      }
      return "accepted";
    } catch (e) {
      const rejected = !posted || (isRejectedCommand(e) && !hasProtocolCode(e, "command_failed"));
      const outcome = rejected ? "rejected" : "unknown";
      if (!isCurrentChat()) return outcome;
      console.error("Failed to execute shell command:", e);
      const expired = hasProtocolCode(e, "session_not_found") && forgetExpiredDraft();
      let message: string;
      if (expired) message = "This draft expired. Send again to start a new session.";
      else if (!rejected) message = "Shell command outcome is unknown. Check before sending it again.";
      else message = e instanceof Error ? e.message : String(e);
      addNotice({ type: "error", message });
      return outcome;
    } finally {
      bashRunningRef.current = false;
      setPendingBash(null);
      setBashRunning(false);
    }
  }, [addNotice, ensureNewSession, isCurrentChat, loadSession, session, forgetExpiredDraft]);

  const handleSend = useCallback((
    message: string, images?: AttachedImage[], parts?: ComposerPart[], take: () => boolean = () => true,
  ): Promise<SubmitInputResult> => {
    if (!parts && !images?.length && message.startsWith("!")) {
      const excluded = message.startsWith("!!");
      const command = message.slice(excluded ? 2 : 1).trim();
      return command ? executeBash(command, excluded, take) : Promise.resolve("rejected");
    }
    return sendMessage(message, images, parts, take);
  }, [executeBash, sendMessage]);

  const clearQueuedMessages = useCallback(async (restoreToInput: boolean) => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    const result = await sendAgentCommand(sid, { type: "clear_queue" });
    // clearQueue also emits an empty queue_update, but SSE may already be
    // settling after an abort. Clear locally so the card disappears at once.
    setQueuedMessages({ steering: [], followUp: [] });
    if (restoreToInput) {
      const texts = [...(result?.steering ?? []), ...(result?.followUp ?? [])];
      if (texts.length > 0) chatInputRef?.current?.prependText(texts.join("\n\n"));
    }
  }, [chatInputRef]);

  const handleAbort = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    if (bashRunningRef.current) {
      try {
        await sendAgentCommand(sid, { type: "abort_bash" });
      } catch (e) {
        console.error("Failed to abort bash:", e);
      }
      return;
    }
    const wasCompacting = compactingRef.current;
    try {
      await sendAgentCommand(sid, { type: "abort" });
    } catch (e) {
      console.error("Failed to abort:", e);
      return;
    }
    // Compaction has its own abort controller. It has no agent queue to
    // restore, and clearing here could discard messages from a prior run.
    if (wasCompacting) return;
    try {
      await clearQueuedMessages(true);
    } catch (e) {
      console.error("Failed to restore queued messages after abort:", e);
      addNotice({ type: "error", message: "Failed to restore queued messages" });
    }
  }, [addNotice, clearQueuedMessages]);

  const handleFork = useCallback(async (entryId: string) => {
    if (bashRunningRef.current) return;
    const sid = sessionIdRef.current;
    if (!sid) return;
    setForkingEntryId(entryId);
    try {
      const result = await sendAgentCommand(sid, { type: "fork", entryId });
      if (result && !result.cancelled && result.newSessionId) {
        onSessionForked?.(result.newSessionId);
      }
    } catch (e) {
      console.error("Fork failed:", e);
    } finally {
      setForkingEntryId(null);
    }
  }, [onSessionForked]);

  const handleEditFromHere = useCallback(async (
    entryId: string,
    message: string,
    images?: Array<{ data: string; mimeType: string }>,
  ) => {
    if (agentRunningRef.current || bashRunningRef.current) {
      throw new Error("Wait for the current operation to finish before editing this message.");
    }
    const sid = sessionIdRef.current;
    if (!sid) throw new Error("Session is unavailable.");

    const result = await sendAgentCommand(sid, {
      type: "navigate_before",
      entryId,
    });
    if (result?.cancelled || !result?.targetId) throw new Error("The edit was cancelled.");

    setActiveLeafId(result.targetId);
    await loadContext(sid, result.targetId);
    await sendMessage(message, images);
  }, [sendMessage, loadContext]);

  const handleLeafChange = useCallback(async (leafId: string | null) => {
    if (bashRunningRef.current) return;
    setActiveLeafId(leafId);
    const sid = sessionIdRef.current;
    if (!sid) return;
    await loadContext(sid, leafId);
    if (leafId) {
      sendAgentCommand(sid, { type: "navigate_tree", targetId: leafId }).catch(() => {});
    }
  }, [loadContext]);

  const handleModelChange = useCallback(async (provider: string, modelId: string) => {
    void apiFetch(apiUrl("/models-config/default"), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider, modelId }),
    }).catch(() => {});
    if (isNew) {
      setNewSessionModel({ provider, modelId });
      setPendingModel({ provider, modelId });
      const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
      if (!sid) return;
      try {
        await sendAgentCommand(sid, { type: "set_model", provider, modelId });
        const level = resolveThinkingLevel(requestedThinkingLevel, modelThinkingLevels[`${provider}:${modelId}`]);
        if (level !== null) await sendAgentCommand(sid, { type: "set_thinking_level", level });
      } catch (e) {
        console.error("Failed to set model:", e);
      }
      return;
    }
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      await sendAgentCommand(sid, { type: "set_model", provider, modelId });
      setCurrentModelOverride({ provider, modelId });
    } catch (e) {
      console.error("Failed to set model:", e);
    }
  }, [isNew, setNewSessionModel, requestedThinkingLevel, modelThinkingLevels]);

  const handleBuiltinSlashCommand = useCallback(async (text: string, take: () => boolean): Promise<BuiltinSlashCommandResult> => {
    if (!text.startsWith("/")) return { handled: false };
    const match = text.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
    if (!match) return { handled: false };

    const [, commandName, rawArgs = ""] = match;
    const args = rawArgs.trim();
    if (!BUILTIN_COMMAND_NAMES.has(commandName)) return { handled: false };

    const complete = (result: BuiltinSlashCommandResult): BuiltinSlashCommandResult => {
      if (!result.handled) return result;
      if (result.error) {
        addNotice({ type: "error", message: result.error });
      } else {
        const noticeId = createNoticeId();
        addNotice({ id: noticeId, type: "success", message: result.message ?? "Command completed" });
        if (commandName === "reload") {
          setTimeout(() => {
            setNotices((current) => current.filter((item) => item.id !== noticeId));
          }, RELOAD_SUCCESS_NOTICE_DURATION_MS);
        }
      }
      return result;
    };

    try {
      const sid = sessionIdRef.current ?? (newSessionCwd ? await ensureNewSession() : null);
      if (!isCurrentChat()) return { handled: true };
      switch (commandName) {
        case "compact": {
          if (!sid) return complete({ handled: true, error: "No active session" });
          if (compactingRef.current) return complete({ handled: true, error: "Compaction already in progress" });
          if (!take()) return { handled: true };

          manualCompactionRef.current = true;
          updateCompacting(true);
          setCompactResult(null);
          try {
            const result = await sendAgentCommand(sid, {
              type: "compact",
              ...(args ? { customInstructions: args } : {}),
            });
            setCompactResult(readCompactResult(result, "manual"));
            await loadSession(sid, false, true);
            return { handled: true };
          } finally {
            manualCompactionRef.current = false;
            updateCompacting(false);
          }
        }

        case "reload": {
          if (!sid) return complete({ handled: true, error: "No active session to reload" });
          if (!take()) return { handled: true };
          await sendAgentCommand(sid, { type: "reload" });
          await refreshReloadedResources(sid);
          return complete({ handled: true, message: "Reloaded session resources" });
        }

        case "name": {
          if (!sid) return complete({ handled: true, error: "No active session to name" });
          if (!args) return complete({ handled: true, error: "Usage: /name <name>" });
          if (!take()) return { handled: true };
          await sendAgentCommand(sid, { type: "set_session_name", name: args });
          if (session || newSessionPromotedRef.current) await loadSession(sid);
          return complete({ handled: true, message: `Session renamed to ${args}` });
        }

        default:
          return { handled: false };
      }
    } catch (e) {
      // User-initiated Stop rejects pi's blocking compact() promise. That is a
      // normal cancellation, not a command failure and should not show a red notice.
      if (commandName === "compact" && isCompactionCancellation(e)) return { handled: true };
      return complete({
        handled: true, error: e instanceof Error ? e.message : String(e),
        rejected: isRejectedCommand(e),
      });
    }
  }, [addNotice, ensureNewSession, isCurrentChat, loadSession, newSessionCwd, refreshReloadedResources, session, updateCompacting]);

  // Queued (undelivered) messages live in the queue panel only; the chat gets
  // the real user message when pi delivers it (user message_end event). An
  // optimistic chat bubble here would duplicate the queue panel and turn into
  // a ghost message if the queue is recalled.
  const submitQueuedInput = useCallback(async (
    label: "Steer" | "Follow up", command: Extract<AgentCommand, { type: "steer" | "follow_up" | "prompt" }>,
  ): Promise<SubmitInputResult> => {
    const sid = sessionIdRef.current;
    if (!sid || !isCurrentChat() || finishingPromptRef.current !== null) return "rejected";
    try {
      await sendAgentCommand(sid, command);
    } catch (cause) {
      const rejected = isRejectedCommand(cause);
      console.error(`Failed to send ${label}:`, cause);
      addNotice(rejected
        ? { type: "error", message: `Failed to send ${label}: ${cause instanceof Error ? cause.message : String(cause)}` }
        : { type: "warning", message: "Message delivery is unknown. Check the queue before sending it again." });
      return rejected ? "rejected" : "unknown";
    }
    return "accepted";
  }, [addNotice, isCurrentChat]);

  const handleSteer = useCallback((message: string, images?: AttachedImage[], parts?: ComposerPart[]) => (
    submitQueuedInput("Steer", { type: "steer", message, ...promptExtras(images, parts) })
  ), [submitQueuedInput]);

  const handlePromptWithStreamingBehavior = useCallback((
    message: string, behavior: "steer" | "followUp", images?: AttachedImage[], parts?: ComposerPart[],
  ) => submitQueuedInput(behavior === "steer" ? "Steer" : "Follow up", {
    type: "prompt", message, streamingBehavior: behavior, ...promptExtras(images, parts),
  }), [submitQueuedInput]);

  const handleFollowUp = useCallback((message: string, images?: AttachedImage[], parts?: ComposerPart[]) => (
    submitQueuedInput("Follow up", { type: "follow_up", message, ...promptExtras(images, parts) })
  ), [submitQueuedInput]);

  const handleRecallQueue = useCallback(async () => {
    try {
      await clearQueuedMessages(true);
    } catch (e) {
      console.error("Failed to recall queued messages:", e);
      addNotice({ type: "error", message: "Failed to recall queued messages" });
    }
  }, [addNotice, clearQueuedMessages]);

  const handleDeleteQueue = useCallback(async () => {
    try {
      await clearQueuedMessages(false);
    } catch (e) {
      console.error("Failed to delete queued message:", e);
      addNotice({ type: "error", message: "Failed to delete queued message" });
    }
  }, [addNotice, clearQueuedMessages]);

  const handleThinkingLevelChange = useCallback(async (level: ThinkingLevelOption) => {
    setThinkingLevel(level);
    const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
    if (!sid) return;
    try {
      await sendAgentCommand(sid, { type: "set_thinking_level", level });
    } catch (e) {
      console.error("Failed to set thinking level:", e);
    }
  }, []);

  // Existing-session switches remount ChatWindow in AppShell, so this effect
  // only loads the session present at mount. A brand-new session is promoted
  // in the same instance and keeps its optimistic message and live connection.
  useEffect(() => {
    let cancelled = false;
    if (session) {
      sessionIdRef.current = session.id;
      const runId = promptRunIdRef.current;
      const source = eventSourceRef.current;
      const isCurrent = () => !cancelled && promptRunIdRef.current === runId && eventSourceRef.current === source;
      loadSession(session.id, true, "before-history", isCurrent).then((agentState) => {
        if (cancelled) return;
        if (!isCurrent()) {
          setLoading(false);
          return;
        }
        if (agentState?.state?.isCompacting) {
          recoveringCompactionRef.current = { refreshing: false };
          updateCompacting(true);
        }
        if (agentState?.running) {
          if (agentState.state?.isStreaming || agentState.state?.isPromptRunning) {
            agentRunningRef.current = true;
            setAgentRunning(true);
            setAgentPhase(agentState.state.isStreaming ? { kind: "waiting_model" } : { kind: "running_command" });
            dispatch({ type: "start" });
            if (!agentState.state.isStreaming && agentState.state.isPromptRunning) {
              void waitForPromptSettlement(session.id);
            }
          }
          if (agentState.state?.isStreaming || agentState.state?.isPromptRunning || agentState.state?.isCompacting) {
            void connectEvents(session.id);
          }
          if (agentState.state?.isBashRunning) {
            bashRunningRef.current = true;
            setBashRunning(true);
            void waitForBashSettlement(session.id);
          }
        }
        if (agentState?.state) {
          if (agentState.state.contextUsage !== undefined) setContextUsage(agentState.state.contextUsage ?? null);
          if (agentState.state.systemPrompt !== undefined) setSystemPrompt(agentState.state.systemPrompt ?? null);
          if (agentState.state.thinkingLevel !== undefined) setThinkingLevel((agentState.state.thinkingLevel as ThinkingLevelOption) ?? null);
          if (agentState.state.extensionStatuses !== undefined) setExtensionStatuses(agentState.state.extensionStatuses ?? []);
          if (agentState.state.extensionWidgets !== undefined) setExtensionWidgets(agentState.state.extensionWidgets ?? []);
          if (agentState.state.queuedMessages !== undefined) setQueuedMessages(normalizeQueuedMessages(agentState.state.queuedMessages));
        }
      });
    }
    return () => {
      cancelled = true;
      recoveringCompactionRef.current = null;
      bashRecoveryIdRef.current += 1;
      eventSourceRef.current?.close();
      eventSourceRef.current = null;
    };
    // Session changes remount this hook via ChatWindow's key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    onSystemPromptChange?.(systemPrompt);
  }, [systemPrompt, onSystemPromptChange]);

  useEffect(() => {
    if (!onBranchDataChange) return;
    onBranchDataChange(data?.tree ?? [], activeLeafId, handleLeafChange);
  }, [data?.tree, activeLeafId, handleLeafChange, onBranchDataChange]);

  useEffect(() => {
    if (conversationHidden || messages.length === 0) return;
    if (initialScrollDoneRef.current && !pendingScrollToUserRef.current) return;
    const container = scrollContainerRef.current;
    if (!container?.getClientRects().length) return;
    if (pendingScrollToUserRef.current) {
      const userMessage = lastUserMsgRef.current;
      if (!userMessage) return;
      pendingScrollToUserRef.current = false;
      initialScrollDoneRef.current = true;
      const top = userMessage.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop;
      container.scrollTo({ top: top - 16, behavior: "smooth" });
      return;
    }
    initialScrollDoneRef.current = true;
    messagesEndRef.current?.scrollIntoView({ behavior: "instant" });
  }, [conversationHidden, messages.length]);

  // Load model list
  useEffect(() => {
    const controller = new AbortController();
    loadModels(controller.signal).catch((e) => {
      if (e instanceof DOMException && e.name === "AbortError") return;
    });
    return () => controller.abort();
  }, [loadModels, modelsRefreshKey]);

  useEffect(() => {
    if (!compactResult) return;
    const t = setTimeout(() => setCompactResult(null), 6000);
    return () => clearTimeout(t);
  }, [compactResult]);

  return {
    // State
    data, loading, error, activeLeafId, branchRevision, messages, entryIds, deliveries, streamState, isSettlingPrompt,
    agentRunning, modelNames, modelList, modelError, modelThinkingLevels, newSessionModel, thinkingLevel,
    retryInfo, contextUsage, systemPrompt, forkingEntryId,
    isCompacting, compactResult, currentModel, displayModel, sessionStats,
    slashCommands, slashCommandsLoading, queuedMessages,
    notices, extensionDialog, extensionCustomUi, extensionStatuses, extensionWidgets, respondToExtensionUi, sendExtensionCustomInput,
    isAutoModelSelection: isNew && newSessionModel === null,
    agentPhase, pendingToolResultIds,
    isNew,
    // Refs
    sessionIdRef, eventSourceRef, messagesEndRef, scrollContainerRef,
    lastUserMsgRef, pendingScrollToUserRef, initialScrollDoneRef,
    // Actions
    handleSend, handleAbort, handleFork, handleEditFromHere, handleModelChange,
    handleSteer, handleFollowUp, handlePromptWithStreamingBehavior,
    handleRecallQueue, handleDeleteQueue,
    handleBuiltinSlashCommand,
    handleThinkingLevelChange, loadSlashCommands, setActiveLeafId, setData, setMessages,
    dispatch, setAgentRunning, setForkingEntryId,
    bashRunning, pendingBash,
    // Subscriptions
    handleAgentEventRef,
  };
}
