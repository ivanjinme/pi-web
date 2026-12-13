import type { NestedToolCalls } from "@earendil-works/pi-ai";
import type { ToolCallContent, ToolResultMessage } from "./types";

export const TURN_FILES_ENTRY = "weclio.files.settled.v1";

export type FileChangeRange = [fromAssistant: number, throughAssistant: number];
export type SettledTurnFile = { path: string; patch?: string; emptyCreated?: boolean; emptyDeleted?: boolean; fallback?: FileChange };

export function readTurnFileSettlement(entry: unknown) {
  if (!entry || typeof entry !== "object") return;
  const { type, customType, data } = entry as Record<string, unknown>;
  if (type !== "custom" || customType !== TURN_FILES_ENTRY || !data || typeof data !== "object") return;
  const { userId, anchorId, startId, files } = data as Record<string, unknown>;
  if (typeof userId !== "string" || typeof anchorId !== "string" || !Array.isArray(files)) return;
  return { userId, anchorId, startId: typeof startId === "string" ? startId : undefined, files: files.filter((file): file is SettledTurnFile => typeof file?.path === "string") };
}

/** 同一用户消息可能被扩展续跑；独立结算的补丁不能冒充完整净差异。 */
type TimelineEntry = { id: string; type: string; message?: { role: string } };
export function projectTurnFileSettlements(entries: TimelineEntry[]) {
  const byUser = new Map<string, { files: Map<string, SettledTurnFile>; ranges: FileChangeRange[] }>();
  const assistantIndexes = new Map<string, number>();
  let count = 0;
  for (const entry of entries) {
    if (entry.type === "message" && entry.message?.role === "user") count = 0;
    if (entry.type === "message" && entry.message?.role === "assistant") assistantIndexes.set(entry.id, count++);
    const settled = readTurnFileSettlement(entry);
    if (!settled) continue;
    let turn = byUser.get(settled.userId);
    if (!turn) {
      turn = { files: new Map(), ranges: [] };
      byUser.set(settled.userId, turn);
    }
    turn.ranges.push([settled.startId ? assistantIndexes.get(settled.startId) ?? 0 : 0,
      assistantIndexes.get(settled.anchorId) ?? count - 1]);
    const { files } = turn;
    for (const file of settled.files) {
      if (!files.has(file.path)) files.set(file.path, file);
      else {
        const fallback: FileChange | undefined = file.patch
          ? { kind: "edit", path: file.path, toolCallId: settled.anchorId, patch: file.patch }
          : file.fallback;
        files.set(file.path, { path: file.path, fallback });
      }
    }
  }
  return byUser;
}

/** 兼容结算记录引入前的逐工具快照。 */
export type RecordedTurnFile = {
  path: string;
  revision: number;
  toolCallId?: string;
  /** null 表示已还原；缺失表示快照不可用，不能据此推断净变化。 */
  patch?: string | null;
  emptyCreated?: boolean;
  fallback?: FileChange;
  partial?: boolean;
};

type Replacement = { oldText: string; newText: string };
export type FileChange = { toolCallId: string; path: string } & (
  | { kind: "edit"; patch: string }
  | { kind: "replacement"; edits?: Replacement[] }
  | { kind: "write"; content?: string }
);

export function isFileChange(value: unknown): value is FileChange {
  if (!value || typeof value !== "object") return false;
  const { path, toolCallId, kind, patch, content, edits } = value as Record<string, unknown>;
  if (typeof path !== "string" || typeof toolCallId !== "string") return false;
  if (kind === "edit") return typeof patch === "string";
  if (kind === "write") return content === undefined || typeof content === "string";
  return kind === "replacement" && (edits === undefined || Array.isArray(edits) && edits.every(isReplacement));
}

function isReplacement(value: unknown): value is Replacement {
  return !!value && typeof value === "object" && "oldText" in value && "newText" in value
    && typeof value.oldText === "string" && typeof value.newText === "string";
}

// 旧会话保存的是 Pi 规范化前的参数。只读结构化记录，不解析脚本和截断的参数预览。
function* historicalChanges(nested?: NestedToolCalls): Generator<FileChange> {
  for (const { id: toolCallId, name, status, arguments: input } of nested?.calls ?? []) {
    if (status !== "ok" || typeof input?.path !== "string") continue;
    const path = input.path;
    if (name === "write") {
      yield { kind: "write", toolCallId, path, content: typeof input.content === "string" ? input.content : undefined };
    } else if (name === "edit") {
      let raw: unknown = input.edits;
      if (typeof raw === "string") {
        try { raw = JSON.parse(raw); } catch { raw = undefined; }
      }
      const edits = [...(Array.isArray(raw) ? raw : [raw]), input].filter(isReplacement)
        .filter(edit => edit.oldText !== edit.newText);
      if (edits.length) yield { kind: "replacement", toolCallId, path, edits };
    }
  }
}

/** 原生历史跟踪超出预算时，未知的子调用可能影响任一已知文件。 */
export function hasIncompleteFileHistory(call: ToolCallContent, result: ToolResultMessage & { nestedCalls?: NestedToolCalls }) {
  const { nestedCalls, details } = result;
  if (nestedCalls?.complete !== false) return false;
  return !(call.toolName === "codemode" && details && typeof details === "object"
    && "weclioChanges" in details && Array.isArray(details.weclioChanges));
}

/** 将原生工具结果、新版脚本记录和历史会话映射为同一种文件变更。 */
export function* fileChanges(call: ToolCallContent, result: ToolResultMessage & { nestedCalls?: NestedToolCalls }): Generator<FileChange> {
  const { toolName } = call;
  const details = result.details;
  if (toolName === "codemode") {
    if (details && typeof details === "object" && "weclioChanges" in details && Array.isArray(details.weclioChanges)) {
      for (const change of details.weclioChanges) {
        if (isFileChange(change)) yield change;
      }
    } else {
      yield* historicalChanges(result.nestedCalls);
    }
    return;
  }
  yield* historicalChanges(result.nestedCalls);
  const direct = directFileChange(call, result);
  if (direct) yield direct;
}

export function directFileChange(call: ToolCallContent, result: ToolResultMessage): FileChange | undefined {
  const { toolCallId, toolName, input } = call;
  const details = result.details;
  if (result.isError || typeof input.path !== "string") return;
  if (toolName === "write" && typeof input.content === "string") {
    return { kind: "write", toolCallId, path: input.path, content: input.content };
  } else if (toolName === "edit" && details && typeof details === "object"
    && "patch" in details && typeof details.patch === "string") {
    return { kind: "edit", toolCallId, path: input.path, patch: details.patch };
  }
}
