import {
  SessionManager,
  buildSessionContext as piBuildSessionContext,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { join, normalize as normalizePath } from "path";
import { discoverSessionFiles, readSessionTitles } from "./session-summary";
export { readSessionHeader } from "./session-summary";
import type { AgentMessage, SessionEntry, SessionInfo, SessionContext } from "./types";
import type { SessionEntry as PiSessionEntry } from "@earendil-works/pi-coding-agent";
import { normalizeToolCalls } from "./normalize";
import { sessionPathKey } from "./session-path";
import { projectSessionSettlement } from "./agent/delivery";
import { projectTurnFileSettlements } from "./file-changes";

export { getAgentDir };

async function loadAllSessions(): Promise<SessionInfo[]> {
  const files = await discoverSessionFiles(join(getAgentDir(), "sessions"));
  const pathToId = new Map(files.map((file) => [sessionPathKey(file.path), file.header.id]));

  return files.map(({ path, header, modified }) => ({
    path,
    id: header.id,
    cwd: header.cwd,
    created: header.timestamp,
    modified,
    firstMessage: "",
    titleLoaded: false,
    parentSessionId: header.parentSession ? pathToId.get(sessionPathKey(header.parentSession)) : undefined,
  }));
}

export async function listAllSessions(): Promise<SessionInfo[]> {
  const generation = globalThis.__piSessionListGeneration ?? 0;

  // Return cached result if still fresh (avoids re-scanning session files).
  if (globalThis.__piSessionListCache && Date.now() - globalThis.__piSessionListCache.ts < SESSION_LIST_CACHE_TTL_MS) {
    return globalThis.__piSessionListCache.data;
  }

  // Coalescing dedup: concurrent callers share the same in-flight promise
  // only while it belongs to the current cache generation.
  if (globalThis.__piSessionListPromise && globalThis.__piSessionListPromiseGeneration === generation) {
    return globalThis.__piSessionListPromise;
  }

  const loadPromise = loadAllSessions().then((data) => {
    // 失效后的扫描结果不能重新写入目录或双向路径缓存。
    if ((globalThis.__piSessionListGeneration ?? 0) === generation) {
      for (const { id, path } of data) cacheSessionPath(id, path);
      globalThis.__piSessionListCache = { data, ts: Date.now() };
    }
    return data;
  });
  const trackedPromise = loadPromise.finally(() => {
    if (globalThis.__piSessionListPromise === trackedPromise) {
      globalThis.__piSessionListPromise = undefined;
      globalThis.__piSessionListPromiseGeneration = undefined;
    }
  });

  globalThis.__piSessionListPromise = trackedPromise;
  globalThis.__piSessionListPromiseGeneration = generation;
  return trackedPromise;
}

// ============================================================================
// Session path caches, stored in globalThis for hot-reload safety.
// ============================================================================
declare global {
  var __piSessionPathCache: Map<string, string> | undefined;
  var __piPathToSessionIdCache: Map<string, string> | undefined;
  var __piSessionListPromise: Promise<SessionInfo[]> | undefined;
  var __piSessionListPromiseGeneration: number | undefined;
  var __piSessionListGeneration: number | undefined;
  var __piSessionListCache: { data: SessionInfo[]; ts: number } | undefined;
  var __piSessionListListeners: Set<() => void> | undefined;
}

const SESSION_LIST_CACHE_TTL_MS = 30_000;

export function invalidateSessionListCache(): void {
  globalThis.__piSessionListGeneration = (globalThis.__piSessionListGeneration ?? 0) + 1;
  globalThis.__piSessionListCache = undefined;
  for (const listener of globalThis.__piSessionListListeners ?? []) listener();
}

export function subscribeSessionListChanges(listener: () => void): () => void {
  const listeners = globalThis.__piSessionListListeners ??= new Set();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function getPathCache(): Map<string, string> {
  if (!globalThis.__piSessionPathCache) globalThis.__piSessionPathCache = new Map();
  return globalThis.__piSessionPathCache;
}

function getPathToIdCache(): Map<string, string> {
  if (!globalThis.__piPathToSessionIdCache) globalThis.__piPathToSessionIdCache = new Map();
  return globalThis.__piPathToSessionIdCache;
}

export async function loadSessionTitles(ids: string[]) {
  const sessions = await listAllSessions();
  const requested = new Set(ids);
  return readSessionTitles(sessions.filter((session) => requested.has(session.id)));
}

async function lookupSessionPathCache(cache: Map<string, string>, key: string): Promise<string | undefined> {
  let cached = cache.get(key);
  while (cached === undefined) {
    const generation = globalThis.__piSessionListGeneration ?? 0;
    await listAllSessions();
    cached = cache.get(key);
    // 被失效的扫描没有填充路径缓存，不能据此判定不存在。
    if ((globalThis.__piSessionListGeneration ?? 0) === generation) break;
  }
  return cached;
}

export async function resolveSessionPath(sessionId: string): Promise<string | null> {
  return await lookupSessionPathCache(getPathCache(), sessionId) ?? null;
}

export function resolveSessionIdByPath(filePath: string): Promise<string | undefined> {
  return lookupSessionPathCache(getPathToIdCache(), sessionPathKey(filePath));
}

export function cacheSessionPath(sessionId: string, filePath: string): void {
  const normalizedPath = normalizePath(filePath);
  const pathKey = sessionPathKey(normalizedPath);
  const pathCache = getPathCache();
  const reverseCache = getPathToIdCache();
  const previousPath = pathCache.get(sessionId);
  const previousPathKey = previousPath ? sessionPathKey(previousPath) : undefined;
  const previousSessionId = reverseCache.get(pathKey);
  const previousOwnerPath = previousSessionId ? pathCache.get(previousSessionId) : undefined;
  if (previousPathKey && previousPathKey !== pathKey && reverseCache.get(previousPathKey) === sessionId) {
    reverseCache.delete(previousPathKey);
  }
  if (
    previousSessionId &&
    previousSessionId !== sessionId &&
    previousOwnerPath &&
    sessionPathKey(previousOwnerPath) === pathKey
  ) {
    pathCache.delete(previousSessionId);
  }
  pathCache.set(sessionId, normalizedPath);
  reverseCache.set(pathKey, sessionId);
}

export function invalidateSessionPathCache(sessionId: string): void {
  const pathCache = getPathCache();
  const reverseCache = getPathToIdCache();
  const filePath = pathCache.get(sessionId);
  pathCache.delete(sessionId);
  const pathKey = filePath ? sessionPathKey(filePath) : undefined;
  if (pathKey && reverseCache.get(pathKey) === sessionId) {
    reverseCache.delete(pathKey);
  }
}

export function getSessionEntries(filePath: string): SessionEntry[] {
  const entries = SessionManager.open(filePath).getEntries();
  return entries as unknown as SessionEntry[];
}

export function buildSessionContext(
  entries: SessionEntry[],
  leafId?: string | null,
  options: { deferThinking?: boolean; deferToolResultImages?: boolean } = {},
): SessionContext {
  const byId = new Map<string, SessionEntry>();
  for (const e of entries) byId.set(e.id, e);

  const piEntries = entries as unknown as PiSessionEntry[];
  const piCtx = piBuildSessionContext(piEntries, leafId, byId as unknown as Map<string, PiSessionEntry>);

  // 聊天展示沿当前分支保留完整历史；模型上下文仍由 SDK 独立处理压缩。
  const timelineEntries: SessionEntry[] = [];
  let current = leafId === null
    ? undefined
    : (leafId ? byId.get(leafId) : undefined) ?? entries[entries.length - 1];
  while (current) {
    timelineEntries.push(current);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  timelineEntries.reverse();

  // 消息和持久化 ID 同步转换，保持分支导航、编辑与 fork 的定位一致。
  const messages: AgentMessage[] = [];
  const entryIds: string[] = [];
  for (const entry of timelineEntries) {
    const localEntry = entry as unknown as SessionEntry;
    const m = entryToUiMessage(localEntry, options);
    if (m) {
      messages.push(m);
      entryIds.push(localEntry.id);
    }
  }

  const settled = projectTurnFileSettlements(timelineEntries);
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    const turn = settled.get(entryIds[index]);
    if (message.role === "user" && turn) messages[index] = {
      ...message, settledFiles: [...turn.files.values()], fileChangeRanges: turn.ranges,
    };
  }

  const { deliveries, stoppedIndexes } = projectSessionSettlement(timelineEntries, entryIds);
  for (const index of stoppedIndexes) {
    const message = messages[index];
    if (message.role === "assistant" && message.stopReason === "error") {
      messages[index] = { ...message, turnWasStopped: true };
    }
  }
  return {
    messages,
    entryIds,
    ...(deliveries ? { deliveries } : {}),
    thinkingLevel: piCtx.thinkingLevel,
    model: piCtx.model,
  };
}

function parseEntryTimestamp(timestamp: string): number | undefined {
  const parsed = Date.parse(timestamp);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function base64ImageInfo(block: unknown): { bytes: number; mime?: string } | null {
  if (!isRecord(block) || block.type !== "image") return null;

  let data: string | undefined;
  let mime: string | undefined;
  if (typeof block.data === "string") {
    data = block.data;
    mime = typeof block.mimeType === "string" ? block.mimeType : undefined;
  } else if (isRecord(block.source) && block.source.type === "base64" && typeof block.source.data === "string") {
    data = block.source.data;
    mime = typeof block.source.media_type === "string" ? block.source.media_type : undefined;
  }
  if (!data) return null;

  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return { bytes: Math.max(0, Math.floor(data.length * 3 / 4) - padding), mime };
}

function omitToolResultBase64Images(message: AgentMessage): AgentMessage {
  if (message.role !== "toolResult") return message;

  let omitted = 0;
  let bytes = 0;
  const mimes = new Set<string>();
  const content = message.content.filter((block) => {
    const image = base64ImageInfo(block);
    if (!image) return true;
    omitted += 1;
    bytes += image.bytes;
    if (image.mime) mimes.add(image.mime);
    return false;
  });
  if (omitted === 0) return message;

  const mimeText = mimes.size > 0 ? `: ${[...mimes].join(", ")}` : "";
  content.push({
    type: "text",
    text: `[${omitted} tool result image${omitted === 1 ? "" : "s"} omitted from initial history payload${mimeText}, ~${bytes} bytes]`,
  });
  return { ...message, content };
}

// Convert a session entry on the active branch into a UI message.
// Returns null for entries that do not map to chat history (metadata, non-message types).
function entryToUiMessage(
  entry: SessionEntry,
  options: { deferThinking?: boolean; deferToolResultImages?: boolean },
): AgentMessage | null {
  // Supported message roles: user, assistant, toolResult, bashExecution.
  // bashExecution messages enter the case "message" branch (entry.type === "message").
  // The early return at line below ("!options.deferThinking || message.role !== "assistant"")
  // passes non-assistant messages — including bashExecution — through unchanged.
  // normalizeToolCalls is a secondary guard (returns non-assistant messages as-is).
  switch (entry.type) {
    case "message": {
      const normalized = normalizeToolCalls(entry.message);
      // 模型时间戳是生成开始时间；历史 UI 的耗时需要落盘时的完成时间。
      const completed = normalized.role === "assistant"
        ? { ...normalized, timestamp: parseEntryTimestamp(entry.timestamp) ?? normalized.timestamp }
        : normalized;
      const message = options.deferToolResultImages
        ? omitToolResultBase64Images(completed)
        : completed;
      if (!options.deferThinking || message.role !== "assistant") return message;
      return {
        ...message,
        content: message.content.map((block) => (
          block.type === "thinking" && block.thinking.trim() !== ""
            ? { ...block, thinking: "", deferred: true }
            : block
        )),
      };
    }
    case "compaction":
      return {
        role: "custom",
        customType: "compaction",
        content: entry.summary,
        display: true,
        details: {
          tokensBefore: entry.tokensBefore,
          firstKeptEntryId: entry.firstKeptEntryId,
        },
        timestamp: parseEntryTimestamp(entry.timestamp),
      };
    case "branch_summary":
      if (!entry.summary) return null;
      return {
        role: "user",
        content: `*The conversation briefly explored another branch and returned with this summary:*\n\n${entry.summary}`,
        timestamp: parseEntryTimestamp(entry.timestamp),
      };
    case "custom_message":
      return {
        role: "custom",
        customType: entry.customType,
        content: entry.content,
        display: entry.display,
        details: entry.details,
        timestamp: parseEntryTimestamp(entry.timestamp),
      };
    default:
      return null;
  }
}
