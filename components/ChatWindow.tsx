"use client";
import { registerAbortHandler } from "@/hooks/useKeyboardShortcuts";
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { AgentMessage, AssistantMessage, ExtensionUiRequest, SessionRef, SessionTreeNode, ToolResultMessage } from "@/lib/types";
import { normalizeCustomPanelLines, parseAnsiLine } from "@/lib/ansi";
import { asBracketedPaste, toTerminalKeyData } from "@/lib/terminal-input";
import { getAssistantErrorMessage, projectChatMessage } from "@/lib/message-display";
import { MessageView } from "./MessageView";
import { DeliveryCards } from "./DeliveryCards";
import { ChangedFilesCard } from "./ChangedFilesCard";
import { ChatProcessGroup } from "./ChatProcessGroup";
import { ChatRunningTail, ChatTurnProblem, ChatTurnStatus } from "./ChatTurnStatus";
import { chatAssistantProcess, liveChatProcess, uniqueChatProcessSteps, type ChatProcessStep } from "@/lib/chat-process";
import type { SessionDelivery } from "@/lib/deliverables";
import { deriveTurnChanges, type TurnChange, type TurnFileTarget } from "@/lib/turn-changes";
import { ChatInput, type ChatInputHandle } from "./ChatInput";
import type { createComposerDraft } from "@/lib/draft-store";
import { ChatMinimap, useMessageRefs } from "./ChatMinimap";
import { TrajectoryView } from "./trajectory/TrajectoryView";
import { updateTrajectory, findTrajectoryToolSchema, type BuildTrajectoryOptions, type TrajectoryRow } from "@/lib/trajectory";
import { ExtensionStatusBar } from "./ExtensionStatusBar";
import { useI18n } from "@/hooks/useI18n";
import { useAgentSession, type NoticeItem } from "@/hooks/useAgentSession";
import { useDragDrop } from "@/hooks/useDragDrop";
import { useIsMobile } from "@/hooks/useIsMobile";
import type { SessionStatsInfo } from "@/lib/pi-types";
import {
  captureScrollDistance,
  getNextVisibleCount,
  getVisibleRenderWindow,
  restoreScrollTop,
  VISIBLE_PAGE_SIZE,
} from "@/lib/chat-lazy-load";

interface ChatRow {
  index: number;
  message: AgentMessage | null;
  refIndex?: number;
  notices: NoticeItem[];
  deliveries: SessionDelivery[];
  processSteps?: ChatProcessStep[];
  problem?: string;
}

interface ChatTurn {
  userIndex: number;
  lastAssistantIndex: number;
  lastAssistantReplyIndex: number;
  lastAssistant?: AssistantMessage;
  processSteps: ChatProcessStep[];
  rows: ChatRow[];
}

function newChatTurn(userIndex: number): ChatTurn {
  return { userIndex, lastAssistantIndex: -1, lastAssistantReplyIndex: -1, processSteps: [], rows: [] };
}

interface Props {
  session: SessionRef | null;
  showTrajectory?: boolean;
  newSessionCwd: string | null;
  workspaceCwd: string | null;
  onDraftWorkspace: (cwd: string | null) => void;
  draft: ReturnType<typeof createComposerDraft>;
  newTaskDraftId: string | null;
  showProjectPicker: boolean;
  onProjectSelect: (cwd: string) => void;
  onProjectClear: () => void;
  isCurrentChat: () => boolean;
  onAgentEnd?: () => void;
  onSessionCreated?: (session: SessionRef) => void;
  onSessionForked?: (newSessionId: string) => void;
  onInitialContentReady?: (sessionId: string) => void;
  modelsRefreshKey?: number;
  sessionReload: { sessionId: string } | null;
  chatInputRef?: React.RefObject<ChatInputHandle | null>;
  onOpenProjectTrust?: () => void;
  onBranchDataChange?: (tree: SessionTreeNode[], activeLeafId: string | null, onLeafChange: (leafId: string | null) => void) => void;
  onSystemPromptChange?: (prompt: string | null) => void;
  onSessionStatsChange?: (stats: SessionStatsInfo | null) => void;
  onContextUsageChange?: (usage: { percent: number | null; contextWindow: number; tokens: number | null } | null) => void;
  onOpenFile?: (filePath: string, sourceSessionId?: string) => void;
  onTurnChangesChange?: (turns: TurnChange[]) => void;
  onOpenChanges?: (target: TurnFileTarget) => void;
  playDoneSound: () => void;
  unlockAudio: () => void;
}

function getUserInputText(message: AgentMessage): string | null {
  if (message.role !== "user") return null;
  if (typeof message.content === "string") {
    const text = message.content.trim();
    return text.length > 0 ? text : null;
  }
  const text = message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();
  return text.length > 0 ? text : null;
}

function projectConversation(
  messages: AgentMessage[], notices: NoticeItem[], deliveries?: SessionDelivery[],
  toolResults?: ReadonlyMap<string, ToolResultMessage>,
) {
  const deliveriesByIndex = new Map<number, SessionDelivery[]>();
  for (const delivery of deliveries ?? []) {
    const atIndex = deliveriesByIndex.get(delivery.afterMessageIndex);
    if (atIndex) atIndex.push(delivery);
    else deliveriesByIndex.set(delivery.afterMessageIndex, [delivery]);
  }
  const noticesByIndex = new Map<number, NoticeItem[]>();
  for (const notice of notices) {
    const index = messages.findLastIndex((message) => message.timestamp === undefined || message.timestamp <= notice.createdAt);
    const atIndex = noticesByIndex.get(index);
    if (atIndex) atIndex.push(notice);
    else noticesByIndex.set(index, [notice]);
  }

  const turns: ChatTurn[] = [];
  const minimapMessages: AgentMessage[] = [];
  let turn = newChatTurn(-1);
  turns.push(turn);
  let pendingProcess: ChatProcessStep[] = [];
  let rowCount = 0;
  messages.forEach((raw, index) => {
    if (raw.role === "user") {
      turn = newChatTurn(index);
      turns.push(turn);
      pendingProcess = [];
    }
    const message = projectChatMessage(raw, { omitError: true });
    let toolsAfterReply: ChatProcessStep[] | undefined;
    if (raw.role === "assistant") {
      turn.lastAssistant = raw;
      turn.lastAssistantIndex = index;
      const process = chatAssistantProcess(raw, index, toolResults);
      if (process.analysis) pendingProcess.push(process.analysis);
      // 播报和调用可出现在同一条消息。调用留在播报之后，同一个组继续承接运行态。
      if (message?.role === "assistant") toolsAfterReply = process.tools;
      else pendingProcess.push(...process.tools);
    }
    const problem = raw.role === "assistant" ? getAssistantErrorMessage(raw) ?? undefined : undefined;
    const rowNotices = noticesByIndex.get(index) ?? [];
    const rowDeliveries = deliveriesByIndex.get(index) ?? [];
    if (message?.role === "assistant") turn.lastAssistantReplyIndex = index;
    // 回复和模型失败划分二级过程组；完整记录不改变。
    const processSteps = (message?.role === "assistant" || problem) && pendingProcess.length ? pendingProcess : undefined;
    if (processSteps) pendingProcess = [];
    if (toolsAfterReply?.length) pendingProcess.push(...toolsAfterReply);
    turn.processSteps = pendingProcess;
    if (!message && !problem && !rowNotices.length && !rowDeliveries.length) return;
    const refIndex = message?.role === "user" || message?.role === "assistant" ? minimapMessages.push(message) - 1 : undefined;
    turn.rows.push({ index, message, refIndex, notices: rowNotices, deliveries: rowDeliveries, processSteps, problem });
    rowCount++;
  });
  return { turns, minimapMessages, rowCount, latestUserIndex: turn.userIndex, leadingNotices: noticesByIndex.get(-1) ?? [] };
}

export function ChatWindow({ session, draft, showTrajectory = false, newSessionCwd, workspaceCwd, onDraftWorkspace, newTaskDraftId, showProjectPicker, onProjectSelect, onProjectClear, isCurrentChat, onAgentEnd, onSessionCreated, onSessionForked, onInitialContentReady, modelsRefreshKey, sessionReload, chatInputRef, onOpenProjectTrust, onBranchDataChange, onSystemPromptChange, onSessionStatsChange, onContextUsageChange, onOpenFile, onTurnChangesChange, onOpenChanges, playDoneSound, unlockAudio }: Props) {
  const { t } = useI18n();
  const isMinimapHidden = useIsMobile(400);
  const wrappedOnAgentEnd = useCallback(() => {
    playDoneSound();
    onAgentEnd?.();
  }, [onAgentEnd, playDoneSound]);

  const {
    loading, error, messages, entryIds, deliveries, streamState, branchRevision, isSettlingPrompt,
    agentRunning, bashRunning, pendingBash, modelNames, modelList, modelError, modelThinkingLevels, thinkingLevel,
    retryInfo, contextUsage, forkingEntryId,
    isCompacting, compactResult, displayModel: displayModelValue, sessionStats,
    slashCommands, slashCommandsLoading, queuedMessages,
    notices, extensionDialog, extensionCustomUi, extensionStatuses, extensionWidgets, respondToExtensionUi, sendExtensionCustomInput,
    isAutoModelSelection,
    agentPhase, pendingToolResultIds,
    isNew,
    sessionIdRef, messagesEndRef, scrollContainerRef,
    lastUserMsgRef,
    handleSend, handleAbort, handleFork, handleEditFromHere, handleModelChange,
    handleSteer, handleFollowUp, handlePromptWithStreamingBehavior,
    handleRecallQueue, handleDeleteQueue,
    handleBuiltinSlashCommand,
    handleThinkingLevelChange, loadSlashCommands,
  } = useAgentSession({
    session, newSessionCwd, onAgentEnd: wrappedOnAgentEnd, onSessionCreated, onSessionForked,
    modelsRefreshKey, sessionReload, chatInputRef, onBranchDataChange, onSystemPromptChange, isCurrentChat, onDraftWorkspace,
    conversationHidden: showTrajectory,
  });
  // loading 结束包含成功和失败；错误界面也必须能结束开屏。
  useEffect(() => {
    if (!loading && session) onInitialContentReady?.(session.id);
  }, [loading, session, onInitialContentReady]);

  const turnChanges = useMemo(() => deriveTurnChanges(messages), [messages]);
  const changesByTurn = useMemo(() => new Map(turnChanges.map((turn) => [turn.turnIndex, turn])), [turnChanges]);
  useEffect(() => {
    onTurnChangesChange?.(turnChanges);
  }, [turnChanges, onTurnChangesChange]);
  useEffect(() => () => { onTurnChangesChange?.([]); }, [onTurnChangesChange]);

  const [expandedProcesses, setExpandedProcesses] = useState<ReadonlySet<string>>(() => new Set());
  const [turnChoices, setTurnChoices] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const setProcessExpanded = useCallback((key: string, expanded: boolean) => {
    setExpandedProcesses((current) => {
      if (current.has(key) === expanded) return current;
      const next = new Set(current);
      if (expanded) next.add(key); else next.delete(key);
      return next;
    });
  }, []);

  const sessionBusy = agentRunning || bashRunning || isCompacting;
  const canCompact = messages.some((message) => message.role === "assistant" && message.stopReason !== "error");
  const toolResultsByCall = useMemo(() => {
    const byCall = new Map<string, ToolResultMessage>();
    for (const message of messages) if (message.role === "toolResult") byCall.set(message.toolCallId, message);
    return byCall;
  }, [messages]);
  const { turns, minimapMessages, rowCount, latestUserIndex, leadingNotices } = useMemo(
    () => projectConversation(messages, notices, deliveries, toolResultsByCall),
    [messages, notices, deliveries, toolResultsByCall],
  );
  const streamingMessage = streamState.isStreaming && streamState.streamingMessage?.role === "assistant"
    ? streamState.streamingMessage : null;
  const chatStreamingMessage = streamingMessage ? projectChatMessage(streamingMessage, { omitError: true }) : null;
  const currentTurn = turns.at(-1);
  const currentLive = currentTurn !== undefined && (agentRunning || streamState.isStreaming) && !isSettlingPrompt
    ? liveChatProcess(currentTurn.processSteps, streamingMessage, messages.length,
      agentPhase?.kind === "running_tools" ? agentPhase.tools : [], pendingToolResultIds)
    : undefined;

  // Register the abort handler for the global Esc shortcut
  useEffect(() => {
    registerAbortHandler(sessionBusy ? handleAbort : null);
  }, [sessionBusy, handleAbort]);

  // --- Lazy-load historical messages ---
  // Only render the last N messages initially. When the user scrolls to the
  // top, load another page while keeping the scroll position stable.
  const [visibleCount, setVisibleCount] = useState(VISIBLE_PAGE_SIZE);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const latestTurnRef = useRef<HTMLDivElement>(null);
  const prevScrollDistanceRef = useRef<number | null>(null);

  // IntersectionObserver on the sentinel div at the top of the message list.
  // When it becomes visible, load the next page of older messages.
  useEffect(() => {
    if (showTrajectory) return;
    const sentinel = sentinelRef.current;
    const container = scrollContainerRef.current;
    if (!sentinel || !container) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          // Save distance from top before prepending to restore scroll later
          prevScrollDistanceRef.current = captureScrollDistance(container.scrollHeight, container.scrollTop);
          setVisibleCount((prev) => getNextVisibleCount(prev));
        }
      },
      { root: container, threshold: 0 }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [visibleCount, rowCount, scrollContainerRef, showTrajectory]);

  // After visibleCount increases (more messages prepended), restore the
  // scroll position so the viewport doesn't jump.
  useEffect(() => {
    if (showTrajectory || prevScrollDistanceRef.current == null) return;
    const container = scrollContainerRef.current;
    if (!container) return;
    container.scrollTop = restoreScrollTop(container.scrollHeight, prevScrollDistanceRef.current);
    prevScrollDistanceRef.current = null;
  }, [visibleCount, scrollContainerRef, showTrajectory]);

  useEffect(() => {
    if (!agentRunning || showTrajectory) return;
    const container = scrollContainerRef.current;
    const latestTurn = latestTurnRef.current;
    if (!container || !latestTurn) return;
    let scrollHeight = container.scrollHeight;
    const observer = new ResizeObserver(() => {
      const nextScrollHeight = container.scrollHeight;
      const shouldFollow = nextScrollHeight > scrollHeight
        && scrollHeight - container.clientHeight - container.scrollTop <= 24;
      scrollHeight = nextScrollHeight;
      if (shouldFollow) container.scrollTo({ top: nextScrollHeight });
    });
    observer.observe(latestTurn);
    return () => observer.disconnect();
  }, [agentRunning, latestUserIndex, scrollContainerRef, showTrajectory]);

  // Push session stats up to AppShell for the top bar.
  // Compare scalar fields to avoid loops from new object identity each render.
  const statsKey = sessionStats
    ? [
      sessionStats.sessionId,
      sessionStats.sessionFile ?? "",
      sessionStats.sessionName ?? "",
      sessionStats.userMessages,
      sessionStats.assistantMessages,
      sessionStats.toolCalls,
      sessionStats.toolResults,
      sessionStats.totalMessages,
      sessionStats.tokens.input,
      sessionStats.tokens.output,
      sessionStats.tokens.cacheRead,
      sessionStats.tokens.cacheWrite,
      sessionStats.tokens.total,
      sessionStats.cost ?? 0,
    ].join("|")
    : null;
  const sessionStatsRef = useRef(sessionStats);
  sessionStatsRef.current = sessionStats;
  useEffect(() => {
    onSessionStatsChange?.(sessionStatsRef.current);
  }, [statsKey, onSessionStatsChange]);
  useEffect(() => () => { onSessionStatsChange?.(null); }, [onSessionStatsChange]);

  // Push context usage up to AppShell as well.
  const ctxKey = contextUsage
    ? `${contextUsage.percent ?? "null"}|${contextUsage.contextWindow}|${contextUsage.tokens ?? "null"}`
    : null;
  const contextUsageRef = useRef(contextUsage);
  contextUsageRef.current = contextUsage;
  useEffect(() => {
    onContextUsageChange?.(contextUsageRef.current);
  }, [ctxKey, onContextUsageChange]);
  useEffect(() => () => { onContextUsageChange?.(null); }, [onContextUsageChange]);

  const onDrop = useCallback((files: File[]) => {
    if (sessionBusy) return;
    chatInputRef?.current?.addImages(files);
  }, [sessionBusy, chatInputRef]);

  const { isDragOver, handleDragEnter, handleDragOver, handleDragLeave, handleDrop } = useDragDrop(onDrop);

  const inputHistory = useMemo(() => {
    const seen = new Set<string>();
    const history: string[] = [];
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const text = getUserInputText(messages[i]);
      if (!text || seen.has(text)) continue;
      seen.add(text);
      history.push(text);
      if (history.length >= 50) break;
    }
    return history.reverse();
  }, [messages]);
  const messageRefs = useMessageRefs(minimapMessages.length);

  const isEmptyNew = isNew && messages.length === 0 && !streamState.isStreaming && !sessionBusy;
  const showEmptyWelcome = isEmptyNew && !showTrajectory;
  const messageCwd = workspaceCwd ?? undefined;

  const availableThinkingLevels = displayModelValue
    ? (modelThinkingLevels[`${displayModelValue.provider}:${displayModelValue.modelId}`] ?? null)
    : null;

  const chatInputElement = (
    <ChatInput
      ref={chatInputRef}
      onSend={handleSend}
      onAbort={handleAbort}
      onSteer={agentRunning && !isSettlingPrompt ? handleSteer : undefined}
      onFollowUp={agentRunning && !isSettlingPrompt ? handleFollowUp : undefined}
      onPromptWithStreamingBehavior={agentRunning && !isSettlingPrompt ? handlePromptWithStreamingBehavior : undefined}
      isStreaming={sessionBusy}
      contextUsage={minimapMessages.length > 0 ? contextUsage : null}
      model={displayModelValue}
      isAutoModelSelection={isAutoModelSelection}
      modelNames={modelNames}
      modelList={modelList}
      modelError={modelError}
      onModelChange={handleModelChange}
      compactResult={compactResult}
      canCompact={canCompact}
      isCompacting={isCompacting}
      thinkingLevel={thinkingLevel}
      onThinkingLevelChange={session || isNew ? handleThinkingLevelChange : undefined}
      availableThinkingLevels={availableThinkingLevels}
      retryInfo={showTrajectory ? retryInfo : undefined}
      queuedMessages={queuedMessages}
      inputHistory={inputHistory}
      onRecallQueue={handleRecallQueue}
      onDeleteQueue={handleDeleteQueue}
      slashCommands={slashCommands}
      slashCommandsLoading={slashCommandsLoading}
      onLoadSlashCommands={loadSlashCommands}
      onBuiltinCommand={handleBuiltinSlashCommand}
      onAudioUnlock={unlockAudio}
      onOpenProjectTrust={onOpenProjectTrust}
      draft={draft}
      cwd={messageCwd}
      autoFocus={isNew}
      projectPicker={showProjectPicker && isNew && !sessionBusy ? {
        resetKey: newTaskDraftId ?? "new-task",
        selectedCwd: newSessionCwd,
        onSelect: onProjectSelect,
        onClear: onProjectClear,
      } : undefined}
    />
  );

  const aboveEditorWidgets = extensionWidgets.filter((widget) => widget.placement !== "belowEditor");
  const belowEditorWidgets = extensionWidgets.filter((widget) => widget.placement === "belowEditor");

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center text-text-muted">
         {t("chat.loadingSession")}
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex h-full items-center justify-center text-red-400">
        {error}
      </div>
    );
  }

  return (
    <div
      className="relative flex h-full flex-col overflow-hidden"
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {isDragOver && !sessionBusy && (
        <div className="pointer-events-none absolute inset-0 z-50 flex animate-[drop-zone-in_0.15s_ease_both] items-center justify-center bg-[rgba(37,99,235,0.06)] backdrop-blur-[1px]">
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            {[0, 0.8, 1.6].map((delay) => (
              <div
                key={delay}
                className="absolute h-[720px] w-[720px] rounded-full border-[1.5px] border-solid border-[rgba(37,99,235,0.5)] animate-[drop-ripple_2.4s_ease-out_infinite_backwards]"
                style={{ transformOrigin: "center", animationDelay: `${delay}s` }}
              />
            ))}
          </div>
          <svg
            width="280" height="280" viewBox="0 0 140 140" fill="none" xmlns="http://www.w3.org/2000/svg"
            className="drop-shadow-[0_6px_18px_rgba(37,99,235,0.18)]"
          >
            <rect x="28" y="44" width="84" height="60" rx="8" fill="rgba(37,99,235,0.08)" stroke="rgba(37,99,235,0.50)" strokeWidth="1.8"/>
            <path d="M36 100 L54 72 L68 88 L80 74 L104 100Z" fill="rgba(37,99,235,0.16)" stroke="rgba(37,99,235,0.40)" strokeWidth="1.4" strokeLinejoin="round"/>
            <circle cx="96" cy="58" r="8" fill="rgba(37,99,235,0.22)" stroke="rgba(37,99,235,0.55)" strokeWidth="1.6"/>
            <g stroke="rgba(37,99,235,0.45)" strokeWidth="1.4" strokeLinecap="round">
              <line x1="96" y1="46" x2="96" y2="43"/>
              <line x1="96" y1="70" x2="96" y2="73"/>
              <line x1="84" y1="58" x2="81" y2="58"/>
              <line x1="108" y1="58" x2="111" y2="58"/>
              <line x1="87.5" y1="49.5" x2="85.4" y2="47.4"/>
              <line x1="104.5" y1="66.5" x2="106.6" y2="68.6"/>
              <line x1="104.5" y1="49.5" x2="106.6" y2="47.4"/>
              <line x1="87.5" y1="66.5" x2="85.4" y2="68.6"/>
            </g>
          </svg>
        </div>
      )}

      {extensionDialog && (
        <ExtensionDialog
          request={extensionDialog}
          onRespond={respondToExtensionUi}
        />
      )}

      {extensionCustomUi && (
        <ExtensionCustomPanel
          request={extensionCustomUi}
          onInput={sendExtensionCustomInput}
        />
      )}

      {showTrajectory && (
        <TrajectoryTranscript key={branchRevision} sessionId={session?.id ?? sessionIdRef.current ?? undefined}
          messages={messages} entryIds={entryIds} streamState={streamState} runningToolCallIds={pendingToolResultIds} />
      )}
      {!isEmptyNew && (
      <div className="chat-conversation-region relative flex flex-1 overflow-hidden" style={showTrajectory ? { display: "none" } : undefined}>
        {isMinimapHidden ? null : (
          <ChatMinimap
            messages={minimapMessages}
            streamingMessage={chatStreamingMessage}
            layoutRevision={turnChoices}
            scrollContainer={scrollContainerRef}
            messageRefs={messageRefs}
          />
        )}
        <div ref={scrollContainerRef} className="flex-1 overflow-y-auto pt-4 [scrollbar-width:none]">
          <div className="chat-content-gutter">
            <div className="chat-content-column">
              <ExtensionWidgets widgets={aboveEditorWidgets} />

            {(() => {
              const { startIndex, hasMore } = getVisibleRenderWindow(rowCount, visibleCount);
              const currentSessionId = session?.id ?? sessionIdRef.current ?? undefined;
              const liveOutput = (
                <>
                  {chatStreamingMessage && (
                    <div className="chat-turn-reply">
                      <MessageView message={chatStreamingMessage} isStreaming compactReply cwd={messageCwd} onOpenFile={onOpenFile} sessionId={currentSessionId} showActions={false} />
                    </div>
                  )}
                  {pendingBash && (
                    <MessageView
                      message={{ role: "bashExecution", command: pendingBash.command, output: "", excludeFromContext: pendingBash.excludeFromContext }}
                      sessionId={currentSessionId}
                    />
                  )}
                  {(isCompacting || retryInfo || bashRunning) && !showTrajectory && (
                    <div className="chat-run-notice" role="status">
                      {isCompacting ? t("chat.compacting")
                        : retryInfo ? t("chat.retrying", { attempt: retryInfo.attempt, max: retryInfo.maxAttempts })
                        : t("chat.runningCommand")}
                    </div>
                  )}
                </>
              );

              let offset = 0;
              return (
                <>
                  {hasMore ? (
                    <div ref={sentinelRef} className="py-3 text-center text-xs text-text-muted">
                      {t("chat.loadEarlier", { count: startIndex })}
                    </div>
                  ) : <NoticeShelf notices={leadingNotices} />}
                  {turns.map(({ userIndex, lastAssistantIndex, lastAssistantReplyIndex, lastAssistant, processSteps, rows }, index) => {
                    const visibleRows = rows.slice(Math.max(0, startIndex - offset));
                    offset += rows.length;
                    const isLatestTurn = index === turns.length - 1;
                    if (!visibleRows.length && !isLatestTurn) return null;
                    const isLiveTurn = isLatestTurn && (sessionBusy || streamState.isStreaming);
                    const isGeneratingTurn = isLatestTurn && (agentRunning || streamState.isStreaming);
                    const startedAt = messages[userIndex]?.timestamp;
                    const endedAt = lastAssistant?.timestamp;
                    const outcome = !isGeneratingTurn && userIndex >= 0 && lastAssistant
                      ? lastAssistant.turnWasStopped || lastAssistant.stopReason === "aborted" ? "stopped"
                        : lastAssistant.stopReason === "error" ? "failed"
                          : lastAssistant.stopReason === "stop" || lastAssistant.stopReason === "length" ? "completed" : undefined
                      : undefined;
                    const elapsedMs = startedAt !== undefined && endedAt !== undefined && endedAt >= startedAt ? endedAt - startedAt : undefined;
                    const finalReply = outcome === "completed" && lastAssistant && lastAssistantReplyIndex === lastAssistantIndex
                      && !lastAssistant.content.some(({ type }) => type === "toolCall")
                      ? projectChatMessage(lastAssistant, { omitError: true, omitCommentary: true }) : null;
                    const answerIndex = finalReply ? lastAssistantIndex : -1;
                    const isIntermediate = (row: ChatRow) => row.message?.role === "assistant" && row.index !== answerIndex;
                    const canFold = outcome === "completed" && (processSteps.length > 0
                      || visibleRows.some((row) => row.processSteps || row.problem || isIntermediate(row)
                        || (row.index === answerIndex && row.message?.role === "assistant" && finalReply?.role === "assistant"
                          && row.message.content.length > finalReply.content.length)));
                    const turnKey = `${currentSessionId}:${branchRevision}:turn-${userIndex}`;
                    const groupPrefix = `${turnKey}:`;
                    const open = !canFold || (turnChoices.get(turnKey)
                      ?? [...expandedProcesses].some((key) => key.startsWith(groupPrefix)));
                    const finish = outcome && <ChatTurnStatus outcome={outcome} elapsedMs={elapsedMs} open={open}
                      onToggle={canFold ? () => {
                        setTurnChoices((previous) => new Map(previous).set(turnKey, !open));
                        if (open) setExpandedProcesses((previous) => new Set([...previous].filter((key) => !key.startsWith(groupPrefix))));
                      } : undefined} />;
                    const group = (steps: ChatProcessStep[], live?: NonNullable<typeof currentLive>["live"]) => {
                      if (!open || !steps[0]) return null;
                      const id = `${groupPrefix}${steps[0].id}`;
                      return <ChatProcessGroup steps={uniqueChatProcessSteps(steps)} live={live} id={id}
                        expanded={expandedProcesses.has(id)}
                        onExpandedChange={(next) => setProcessExpanded(id, next)} />;
                    };
                    const live = isLatestTurn && !showTrajectory ? currentLive : undefined;
                    const process = group(live?.steps ?? processSteps, live?.live);
                    const change = onOpenChanges && changesByTurn.get(index - 1);
                    const deliveryCards = onOpenFile && currentSessionId ? rows.flatMap(({ deliveries }) => deliveries) : [];
                    const tail = !isGeneratingTurn && (change || deliveryCards.length > 0) ? (
                      <div className="mt-3 mb-2 flex min-w-0 flex-col gap-3" data-chat-turn-tail>
                        {change && onOpenChanges && <ChangedFilesCard change={change} onOpenChanges={onOpenChanges} />}
                        {onOpenFile && currentSessionId && deliveryCards.map((delivery) => (
                          <DeliveryCards key={delivery.id} delivery={delivery} sessionId={currentSessionId} onOpenFile={onOpenFile} />
                        ))}
                      </div>
                    ) : undefined;
                    // 轮次结束后的压缩不改变交付位置；轮内压缩仍按历史顺序显示。
                    const postTurnStart = tail && lastAssistantIndex >= userIndex
                      && visibleRows.find((row) => row.index > lastAssistantIndex
                      && row.message?.role === "custom" && row.message.customType === "compaction");
                    const finalVisible = visibleRows.findLast((row) => (!postTurnStart || row.index < postTurnStart.index)
                      && ((row.message && (open || !isIntermediate(row)))
                      || row.notices.length || (row.problem && (open || row.index === lastAssistantIndex))));
                    const tailMessageIndex = finalVisible?.message?.role === "assistant" && !finalVisible.notices.length
                      && !finalVisible.problem && !process ? finalVisible.index : undefined;
                    const turnEnd = <>{process}{tailMessageIndex === undefined && tail}</>;
                    return (
                      <div className="chat-turn-flow" key={userIndex}
                        ref={isLatestTurn ? latestTurnRef : undefined}
                        style={isLatestTurn && userIndex >= 0 ? { minHeight: scrollContainerRef.current?.clientHeight ?? "80vh" } : undefined}
                      >
                        {visibleRows[0]?.index !== userIndex && finish}
                        {visibleRows.map((row) => {
                          const { index: rowIndex, refIndex, notices: rowNotices, processSteps: beforeMessage, problem } = row;
                          const message = !open && rowIndex === answerIndex ? finalReply : row.message;
                          const isLastReply = rowIndex === lastAssistantReplyIndex;
                          const forkEntryId = isLastReply && !sessionBusy && !isNew && !isLiveTurn
                            ? entryIds[lastAssistantIndex] : undefined;
                          const terminal = rowIndex === lastAssistantIndex && !isGeneratingTurn;
                          return (
                            <Fragment key={rowIndex}>
                              {row === postTurnStart && turnEnd}
                              {beforeMessage && group(beforeMessage)}
                              {message && (open || !isIntermediate(row)) && (
                                <div className={message.role === "assistant" ? "chat-turn-reply" : undefined}
                                  ref={refIndex === undefined ? undefined : (el) => {
                                    messageRefs.current[refIndex] = el;
                                    if (rowIndex === latestUserIndex) lastUserMsgRef.current = el;
                                  }}>
                                  <MessageView message={message} compactReply cwd={messageCwd} onOpenFile={onOpenFile}
                                    entryId={entryIds[rowIndex]} forkEntryId={forkEntryId} onFork={forkEntryId ? handleFork : undefined}
                                    forking={forkEntryId !== undefined && forkingEntryId === forkEntryId}
                                    onEditFromHere={sessionBusy ? undefined : handleEditFromHere}
                                    showTimestamp={isLastReply && !isLiveTurn} showActions={isLastReply && !isLiveTurn}
                                    turnTail={rowIndex === tailMessageIndex ? tail : undefined} sessionId={currentSessionId} />
                                </div>
                              )}
                              {rowIndex === userIndex && finish}
                              {problem && (terminal || (open && rowIndex !== lastAssistantIndex)) && (
                                <ChatTurnProblem message={problem} terminal={terminal && outcome !== "stopped"} />
                              )}
                              {rowNotices.length > 0 && <NoticeShelf notices={rowNotices} />}
                            </Fragment>
                          );
                        })}
                        {!postTurnStart && turnEnd}
                        {isLatestTurn && liveOutput}
                        {isGeneratingTurn && !showTrajectory && <ChatRunningTail startedAt={startedAt} holding={isSettlingPrompt}
                          divided={Boolean(process || chatStreamingMessage || visibleRows.some((row) => row.index > userIndex))} />}
                      </div>
                    );
                  })}
                </>
              );
            })()}

            <div ref={messagesEndRef} />
            </div>
          </div>
        </div>
      </div>

      )}

      {/* 首条消息只切换布局，不重挂载编辑器，以保留提交中状态和失败恢复。 */}
      <div className={showEmptyWelcome ? "chat-content-gutter flex flex-1 flex-col items-center justify-center overflow-y-auto py-8" : "relative"}>
        <div className={showEmptyWelcome ? "chat-content-column" : undefined}>
          {showEmptyWelcome && (
            <div
              className="mb-3"
              style={{ color: "var(--text)", fontFamily: "var(--font-mono)", fontSize: 22, fontWeight: 700, lineHeight: 1.4, textAlign: "center" }}
            >
              What’s on your mind today?
            </div>
          )}
          {!isEmptyNew && (
            <div className="chat-content-gutter">
              <div className="chat-content-column">
                {showTrajectory && <ExtensionWidgets widgets={aboveEditorWidgets} />}
                <ExtensionWidgets widgets={belowEditorWidgets} />
              </div>
            </div>
          )}
          <div style={{ position: "relative" }}>
            {chatInputElement}
            {(isEmptyNew || showTrajectory) && (
              <div style={{ position: "absolute", bottom: "calc(100% - 30px)", left: 24, right: 24, zIndex: 10, pointerEvents: "none" }}>
                <NoticeShelf notices={notices} compact />
              </div>
            )}
          </div>
          {!isEmptyNew && <ExtensionStatusBar statuses={extensionStatuses} />}
        </div>
      </div>
    </div>
  );
}

function TrajectoryTranscript({ sessionId, messages, entryIds, streamState, runningToolCallIds }: BuildTrajectoryOptions & { sessionId?: string }) {
  const committed = useRef<ReturnType<typeof updateTrajectory>>(undefined);
  const projection = useMemo(() => updateTrajectory({ messages, entryIds, streamState, runningToolCallIds }, committed.current),
    [messages, entryIds, streamState, runningToolCallIds]);
  // 只继承已提交画面的显示 ID；中断的渲染不能消耗或替换它们。
  useLayoutEffect(() => { committed.current = projection; }, [projection]);
  const findToolSchema = useCallback((source: TrajectoryRow["schemaSource"]) => findTrajectoryToolSchema(messages, source), [messages]);
  return <TrajectoryView turns={projection.turns} sessionId={sessionId} findToolSchema={findToolSchema} />;
}

function ExtensionWidgets({ widgets }: { widgets: Array<{ key: string; lines: string[] }> }) {
  if (widgets.length === 0) return null;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 10 }}>
      {widgets.map((widget) => (
        <div
          key={widget.key}
          style={{
            border: "1px solid var(--border)",
            borderRadius: 7,
            background: "var(--bg-panel)",
            overflow: "hidden",
          }}
        >
          <div style={{ padding: "5px 9px", borderBottom: "1px solid var(--border)", color: "var(--text-dim)", fontSize: 11, fontFamily: "var(--font-mono)" }}>
            {widget.key}
          </div>
          <pre style={{ margin: 0, padding: "8px 9px", color: "var(--text-muted)", fontSize: 12, lineHeight: 1.5, whiteSpace: "pre-wrap", wordBreak: "break-word", fontFamily: "var(--font-mono)" }}>
            {widget.lines.join("\n")}
          </pre>
        </div>
      ))}
    </div>
  );
}

function NoticeShelf({ notices, compact = false }: { notices: NoticeItem[]; compact?: boolean }) {
  if (notices.length === 0) return null;
  return (
    <div aria-live="polite" style={{ display: "flex", flexDirection: "column", alignItems: compact ? "center" : undefined, gap: 4, margin: compact ? "0 0 6px" : "32px 0 16px", textAlign: compact ? "center" : undefined }}>
      {notices.map((notice) => {
        const color = notice.type === "error"
          ? "#dc2626"
          : notice.type === "warning"
            ? "#b45309"
            : notice.type === "success"
              ? "var(--text-muted)"
              : "var(--text-dim)";
        return (
          <div key={notice.id} style={{ color, fontSize: 12.5, lineHeight: 1.5 }}>
            {notice.message}
          </div>
        );
      })}
    </div>
  );
}

type ExtensionDialogRequest = Extract<ExtensionUiRequest, { method: "select" | "confirm" | "input" | "editor" }>;

function ExtensionDialog({
  request,
  onRespond,
}: {
  request: ExtensionDialogRequest;
  onRespond: (request: ExtensionDialogRequest, response: { value: string } | { confirmed: boolean } | { cancelled: true }) => void;
}) {
  const { t } = useI18n();
  const [value, setValue] = useState(request.method === "editor" ? request.prefill ?? "" : "");

  useEffect(() => {
    setValue(request.method === "editor" ? request.prefill ?? "" : "");
  }, [request]);

  const submitValue = () => {
    if (request.method === "confirm") {
      onRespond(request, { confirmed: true });
    } else {
      onRespond(request, { value });
    }
  };

  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        zIndex: 90,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 20,
        background: "rgba(0,0,0,0.18)",
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        style={{
          width: "min(560px, 100%)",
          border: "1px solid var(--border)",
          borderRadius: 8,
          background: "var(--bg)",
          boxShadow: "0 20px 60px rgba(0,0,0,0.28)",
          overflow: "hidden",
        }}
      >
        <div style={{ padding: "12px 14px", borderBottom: "1px solid var(--border)" }}>
          <div style={{ color: "var(--text)", fontSize: 14, fontWeight: 650 }}>{request.title}</div>
          <div style={{ marginTop: 3, color: "var(--text-dim)", fontSize: 11, fontFamily: "var(--font-mono)" }}>{t("chat.extensionRequest")}</div>
        </div>

        <div style={{ padding: 14 }}>
          {request.method === "confirm" && (
            <div style={{ color: "var(--text-muted)", fontSize: 13, lineHeight: 1.6, whiteSpace: "pre-wrap" }}>{request.message}</div>
          )}
          {request.method === "select" && (
            <div style={{ display: "grid", gap: 8 }}>
              {request.options.map((option) => (
                <button
                  key={option}
                  onClick={() => onRespond(request, { value: option })}
                  style={{
                    width: "100%",
                    padding: "9px 10px",
                    borderRadius: 7,
                    border: "1px solid var(--border)",
                    background: "var(--bg-panel)",
                    color: "var(--text)",
                    cursor: "pointer",
                    textAlign: "left",
                    fontSize: 13,
                  }}
                >
                  {option}
                </button>
              ))}
            </div>
          )}
          {request.method === "input" && (
            <input
              autoFocus
              value={value}
              placeholder={request.placeholder}
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") submitValue();
                if (e.key === "Escape") onRespond(request, { cancelled: true });
              }}
              style={{
                width: "100%",
                padding: "9px 10px",
                borderRadius: 7,
                border: "1px solid var(--border)",
                background: "var(--bg-panel)",
                color: "var(--text)",
                outline: "none",
                fontSize: 13,
              }}
            />
          )}
          {request.method === "editor" && (
            <textarea
              autoFocus
              value={value}
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") onRespond(request, { cancelled: true });
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") submitValue();
              }}
              style={{
                width: "100%",
                minHeight: 220,
                padding: 10,
                borderRadius: 7,
                border: "1px solid var(--border)",
                background: "var(--bg-panel)",
                color: "var(--text)",
                outline: "none",
                resize: "vertical",
                fontSize: 13,
                lineHeight: 1.55,
                fontFamily: "var(--font-mono)",
              }}
            />
          )}
        </div>

        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, padding: "10px 14px", borderTop: "1px solid var(--border)", background: "var(--bg-panel)" }}>
          <button
            onClick={() => onRespond(request, { cancelled: true })}
            style={{
              padding: "6px 10px",
              borderRadius: 6,
              border: "1px solid var(--border)",
              background: "var(--bg)",
              color: "var(--text-muted)",
              cursor: "pointer",
            }}
          >
             {t("chat.cancel")}
          </button>
          {request.method === "confirm" ? (
            <button
              onClick={submitValue}
              style={{
                padding: "6px 10px",
                borderRadius: 6,
                border: "1px solid var(--accent)",
                background: "var(--accent)",
                color: "#fff",
                cursor: "pointer",
              }}
            >
               {t("chat.confirm")}
            </button>
          ) : request.method !== "select" ? (
            <button
              onClick={submitValue}
              style={{
                padding: "6px 10px",
                borderRadius: 6,
                border: "1px solid var(--accent)",
                background: "var(--accent)",
                color: "#fff",
                cursor: "pointer",
              }}
            >
               {t("chat.submit")}
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

type ExtensionCustomRequest = Extract<ExtensionUiRequest, { method: "custom" }>;

function renderAnsiLine(line: string, keyPrefix: string): ReactNode[] {
  return parseAnsiLine(line).map((segment, index) => (
    Object.keys(segment.style).length > 0
      ? <span key={`${keyPrefix}-${index}`} style={segment.style}>{segment.text}</span>
      : segment.text
  ));
}

function ExtensionCustomPanel({
  request,
  onInput,
}: {
  request: ExtensionCustomRequest;
  onInput: (request: ExtensionCustomRequest, data: string) => void;
}) {
  const { t } = useI18n();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  const displayLines = normalizeCustomPanelLines(request.lines);

  useEffect(() => {
    inputRef.current?.focus();
  }, [request.id]);

  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        zIndex: 95,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 20,
        background: "rgba(0,0,0,0.18)",
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        onClick={(event) => {
          if (!(event.target as HTMLElement).closest("button")) inputRef.current?.focus();
        }}
        style={{
          position: "relative",
          width: "min(920px, 100%)",
          maxHeight: "min(760px, calc(100vh - 40px))",
          border: "1px solid var(--border)",
          borderRadius: 8,
          background: "var(--bg)",
          boxShadow: "0 20px 60px rgba(0,0,0,0.28)",
          overflow: "hidden",
          outline: "none",
        }}
      >
        <textarea
          ref={inputRef}
           aria-label={t("chat.extensionInput")}
          autoCapitalize="off"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          onKeyDown={(event) => {
            if (composingRef.current || event.nativeEvent.isComposing) return;
            const data = toTerminalKeyData(event);
            if (!data) return;
            event.preventDefault();
            event.stopPropagation();
            onInput(request, data);
          }}
          onInput={(event) => {
            if (composingRef.current || event.nativeEvent.isComposing) return;
            const text = event.currentTarget.value;
            event.currentTarget.value = "";
            if (text) onInput(request, text);
          }}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={(event) => {
            composingRef.current = false;
            const input = event.currentTarget;
            queueMicrotask(() => {
              const text = input.value;
              input.value = "";
              if (text) onInput(request, text);
            });
          }}
          onPaste={(event) => {
            event.preventDefault();
            const text = event.clipboardData.getData("text");
            if (text) onInput(request, asBracketedPaste(text));
          }}
          style={{
            position: "absolute",
            width: 1,
            height: 1,
            padding: 0,
            border: 0,
            opacity: 0,
            pointerEvents: "none",
          }}
        />
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, padding: "10px 12px", borderBottom: "1px solid var(--border)" }}>
           <div style={{ color: "var(--text)", fontSize: 13, fontWeight: 650 }}>{t("chat.extensionPanel")}</div>
          <button
            onClick={() => onInput(request, "\x03")}
            style={{
              padding: "5px 9px",
              borderRadius: 6,
              border: "1px solid var(--border)",
              background: "var(--bg-panel)",
              color: "var(--text-muted)",
              cursor: "pointer",
              fontSize: 12,
            }}
          >
             {t("chat.close")}
          </button>
        </div>
        <pre
          style={{
            margin: 0,
            padding: 14,
            maxHeight: "calc(min(760px, 100vh - 40px) - 48px)",
            overflow: "auto",
            background: "var(--bg-panel)",
            color: "var(--text)",
            fontFamily: "var(--font-mono)",
            fontSize: 13,
            lineHeight: 1.45,
            whiteSpace: "pre",
          }}
        >
          {(displayLines.length ? displayLines : [""]).map((line, index, allLines) => (
            <Fragment key={index}>
              {renderAnsiLine(line, `line-${index}`)}
              {index < allLines.length - 1 ? "\n" : null}
            </Fragment>
          ))}
        </pre>
      </div>
    </div>
  );
}
