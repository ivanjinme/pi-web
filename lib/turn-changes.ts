import { parseUnifiedPatch } from "./patch";
import { directFileChange, fileChanges, hasIncompleteFileHistory, isFileChange, type FileChange, type FileChangeRange, type RecordedTurnFile, type SettledTurnFile } from "./file-changes";
import type { AgentMessage, ToolCallContent } from "./types";

export type TurnChangeRow =
  | { kind: "hunk"; text: string }
  | { kind: "context" | "added" | "removed"; oldNo: number | null; newNo: number | null; text: string };

export type TurnChangeSection =
  | { toolCallId: string; kind: "edit"; patch: string; rows: TurnChangeRow[]; added: number; removed: number }
  | { toolCallId: string; kind: "replacement"; rows: TurnChangeRow[]; emptyDeleted?: boolean }
  | { toolCallId: string; kind: "write"; content?: string };

export interface TurnFileChange {
  path: string;
  sections: TurnChangeSection[];
  /** 仅有部分操作的记录，不能将这些片段的行数当成文件净变化。 */
  partial?: boolean;
  emptyCreated?: boolean;
  emptyDeleted?: boolean;
  added: number;
  removed: number;
}

export type TurnFileTarget = { turnId: string; path: string };

export interface TurnChange {
  id: string;
  turnIndex: number;
  files: TurnFileChange[];
  added: number;
  removed: number;
}

function patchRows(patch: string): TurnChangeRow[] {
  const rows: TurnChangeRow[] = [];
  for (const file of parseUnifiedPatch(patch) ?? []) {
    let removed: TurnChangeRow[] = [];
    let added: TurnChangeRow[] = [];
    const flush = () => {
      for (const [index, old] of removed.entries()) {
        const next = added[index];
        if (!next || old.text === next.text || old.text.replace(/\r$/, "") !== next.text.replace(/\r$/, "")) continue;
        for (const row of [old, next]) row.text = row.text.endsWith("\r") ? row.text.slice(0, -1) + "␍␊" : row.text + "␊";
      }
      rows.push(...removed, ...added);
      removed = [];
      added = [];
    };
    for (const row of file.rows) {
      if (row.type === "hunk") {
        flush();
        rows.push({ kind: "hunk", text: row.text });
      } else if (row.left.type === "context") {
        flush();
        rows.push({ kind: "context", oldNo: row.left.lineNo, newNo: row.right.lineNo, text: row.left.text });
      } else {
        if (row.left.type === "removed") {
          removed.push({ kind: "removed", oldNo: row.left.lineNo, newNo: null, text: row.left.text });
        }
        if (row.right.type === "added") {
          added.push({ kind: "added", oldNo: null, newNo: row.right.lineNo, text: row.right.text });
        }
      }
    }
    flush();
  }
  return rows;
}

function measuredEdit(toolCallId: string, patch: string): Extract<TurnChangeSection, { kind: "edit" }> | undefined {
  const rows = patchRows(patch);
  const added = rows.filter((row) => row.kind === "added").length;
  const removed = rows.filter((row) => row.kind === "removed").length;
  if (added + removed) return { toolCallId, kind: "edit", patch, rows, added, removed };
}

function changeSection(change: FileChange): TurnChangeSection | undefined {
  const { toolCallId } = change;
  if (change.kind === "edit") return measuredEdit(toolCallId, change.patch);
  if (change.kind === "write") return { kind: "write", toolCallId, content: change.content };

  const rows: TurnChangeRow[] = [];
  for (const edit of change.edits ?? []) {
    if (edit.oldText === edit.newText) continue;
    const changedEnding = edit.oldText.match(/\r?\n$/)?.[0] !== edit.newText.match(/\r?\n$/)?.[0];
    for (const [kind, value] of [["removed", edit.oldText], ["added", edit.newText]] as const) {
      if (value === "") continue;
      const preview = value.replace(/\r?\n$/, ending => changedEnding ? (ending === "\r\n" ? "␍␊" : "␊") : "");
      for (const text of preview.split(/\r?\n/)) {
        rows.push({ kind, text, oldNo: null, newNo: null });
      }
    }
  }
  return { kind: "replacement", toolCallId, rows };
}

// 历史记录只能做词法比较：不在今天的工作区解析链接或绝对路径。
const changePathKey = (path: string) => path.replace(/^(?:\.\/)+/, "");

type FileHistory = {
  path: string;
  sections: TurnChangeSection[];
  afterSettlement?: boolean;
  snapshot?: { record: RecordedTurnFile; callId: string; fallback?: FileChange };
};

function projectFile(path: string, { sections, snapshot }: FileHistory, incomplete: boolean): TurnFileChange | undefined {
  const newerOperations = !!snapshot && sections.length > 0;
  let partial = false;
  if (snapshot && !newerOperations) {
    const { record, callId, fallback } = snapshot;
    if (record.patch === null) return;
    const section = record.emptyCreated ? { kind: "write" as const, content: "", toolCallId: callId }
      : typeof record.patch === "string" ? measuredEdit(callId, record.patch)
      : fallback ? changeSection(fallback) : undefined;
    sections = [section ?? { kind: "replacement", toolCallId: callId, rows: [] }];
    partial = !!record.partial || record.patch === undefined && !record.emptyCreated;
  } else {
    // 整文件写入使之前的差异失效。之后若又编辑，只展示仍相关的片段。
    const write = sections.findLastIndex(section => section.kind === "write");
    if (write >= 0) sections = sections.slice(write === sections.length - 1 ? write : write + 1);
    partial = incomplete || newerOperations || sections.length > 1 || (write >= 0 && sections[0].kind !== "write");
    // 缺失的调用可能覆盖了这次写入，不能用旧全文作为最终预览。
    const last = sections.at(-1);
    if (incomplete && last?.kind === "write") sections = [{ ...last, content: undefined }];
  }
  const edit = !partial && sections[0]?.kind === "edit" ? sections[0] : undefined;
  return { path, sections, partial, emptyCreated: snapshot?.record.emptyCreated, added: edit?.added ?? 0, removed: edit?.removed ?? 0 };
}

const settledViews = new WeakMap<SettledTurnFile, TurnFileChange>();

function projectSettledFile(file: SettledTurnFile): TurnFileChange {
  const cached = settledViews.get(file);
  if (cached) return cached;
  const { path, patch, emptyCreated, emptyDeleted, fallback } = file;
  const excerpt = isFileChange(fallback) ? fallback : undefined;
  const id = excerpt?.toolCallId ?? path;
  const diff = typeof patch === "string" ? measuredEdit(id, patch) : undefined;
  const section = emptyCreated ? { kind: "write" as const, content: "", toolCallId: id }
    : diff ?? (excerpt && changeSection(excerpt)) ?? { kind: "replacement" as const, rows: [], toolCallId: id, emptyDeleted };
  const projected = { path, emptyCreated, emptyDeleted, sections: [section], partial: patch === undefined, added: diff?.added ?? 0, removed: diff?.removed ?? 0 };
  settledViews.set(file, projected);
  return projected;
}

/** 单个文件可独立计数，但不能把部分文件的数字当成完整合计。 */
export function netCounts(files: TurnFileChange[]) {
  if (!files.length || files.some(file => file.partial || (!file.emptyCreated && !file.emptyDeleted && !file.added && !file.removed))) return null;
  return {
    added: files.reduce((sum, file) => sum + file.added, 0),
    removed: files.reduce((sum, file) => sum + file.removed, 0),
  };
}

export function deriveTurnChanges(messages: AgentMessage[]): TurnChange[] {
  const pending = new Map<string, { call: ToolCallContent; assistantIndex: number }[]>();
  const turns: TurnChange[] = [];
  let turnIndex = -1;
  let incomplete = false;
  let settled: SettledTurnFile[] | undefined;
  let assistantIndex = -1;
  let ranges: FileChangeRange[] = [];
  const histories = new Map<string, FileHistory>();
  function history(path: string) {
    const key = changePathKey(path);
    let file = histories.get(key);
    if (!file) {
      file = { path, sections: [] };
      histories.set(key, file);
    }
    return file;
  }
  function finish() {
    const projected = new Map<string, TurnFileChange>();
    pending.clear();
    for (const [key, entry] of histories) {
      const file = projectFile(entry.path, entry, incomplete);
      if (file) projected.set(key, file);
    }
    for (const record of settled ?? []) {
      const key = changePathKey(record.path);
      const prior = projected.get(key);
      const file = histories.get(key)?.afterSettlement && prior ? prior : projectSettledFile(record);
      // 旧片段、结算和续跑各自有据，但不能合成同一次净差异。
      projected.set(key, prior
        ? { ...file, partial: true, added: 0, removed: 0, emptyCreated: false, emptyDeleted: false } : file);
    }
    const files = [...projected.values()];
    histories.clear();
    incomplete = false;
    if (!files.length) return;
    const counts = netCounts(files) ?? { added: 0, removed: 0 };
    turns.push({ id: `turn-${turnIndex}`, turnIndex, files, ...counts });
  }
  for (const message of messages) {
    if (message.role === "user") {
      finish();
      turnIndex++;
      settled = message.settledFiles;
      assistantIndex = -1;
      ranges = message.fileChangeRanges ?? (settled ? [[0, Infinity]] : []);
      continue;
    }
    if (turnIndex < 0) continue;
    if (message.role === "assistant") {
      assistantIndex++;
      if (message.stopReason === "error" || message.stopReason === "aborted") continue;
      for (const call of message.content) {
        if (call.type !== "toolCall") continue;
        const queue = pending.get(call.toolCallId) ?? [];
        if (!queue.length) pending.set(call.toolCallId, queue);
        queue.push({ call, assistantIndex });
      }
      continue;
    }
    if (message.role !== "toolResult") continue;
    const queue = pending.get(message.toolCallId);
    const paired = queue?.shift();
    if (!queue?.length) pending.delete(message.toolCallId);
    if (!paired || ranges.some(([first, last]) => first <= paired.assistantIndex && paired.assistantIndex <= last)) continue;
    const { call } = paired;
    const result = message;
    const afterSettlement = !!ranges.length && ranges.every(([, last]) => paired.assistantIndex > last);
    const details = result.details;
    const records = "weclioTurnChanges" in result ? result.weclioTurnChanges
      : details && typeof details === "object" && "weclioTurnChanges" in details ? details.weclioTurnChanges : undefined;
    if (Array.isArray(records)) {
      for (const record of records as RecordedTurnFile[]) {
        if (typeof record?.path !== "string" || typeof record.revision !== "number") continue;
        const file = history(record.path);
        if (file.snapshot && file.snapshot.record.revision >= record.revision) continue;
        const sameCall = record.toolCallId === call.toolCallId || (!record.toolCallId && typeof call.input.path === "string" && changePathKey(call.input.path) === changePathKey(record.path));
        const fallback = isFileChange(record.fallback) ? record.fallback
          : record.patch === undefined && sameCall ? directFileChange(call, result) : undefined;
        file.snapshot = { record, callId: call.toolCallId, fallback };
        file.sections = [];
        file.afterSettlement ||= afterSettlement;
      }
    } else {
      incomplete ||= hasIncompleteFileHistory(call, result);
      for (const change of fileChanges(call, result)) {
        const section = changeSection(change);
        if (section) {
          const file = history(change.path);
          file.sections.push(section);
          file.afterSettlement ||= afterSettlement;
        }
      }
    }
  }
  finish();
  return turns;
}
