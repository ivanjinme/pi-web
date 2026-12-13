import type { SessionEntry as PiSessionEntry } from "@earendil-works/pi-coding-agent";
import type { SessionEntry, ToolResultMessage } from "./types";
import { PRESENT_FILES_TOOL } from "./deliverables.ts";
import { TURN_FILES_ENTRY } from "./file-changes.ts";

// Only locally executed coding tools can authorize paths from their result text.
// Remote MCP and extension results can contain attacker-controlled strings.
const CODING_TOOL_NAMES = new Set(["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"]);
const CODEMODE_STORE_ENTRY_TYPE = "codemode-store";

const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidSessionId(sessionId: string | null): sessionId is string {
  return !!sessionId && SESSION_ID_RE.test(sessionId);
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizeSlashes(value: string): string {
  return value.replace(/\\/g, "/");
}

function isPathChar(ch: string): boolean {
  return /[A-Za-z0-9._~+%@/\\:-]/.test(ch);
}

function hasReferenceBoundaryAfter(text: string, index: number): boolean {
  if (index >= text.length) return true;
  const ch = text[index];
  if (ch === ":") return /\d/.test(text[index + 1] ?? "");
  return !isPathChar(ch);
}

function containsExactPathReference(text: string, filePath: string): boolean {
  const target = normalizeSlashes(filePath);
  const targets = target.startsWith("/") ? [target, `file://${target}`] : [target];
  const haystacks = new Set([normalizeSlashes(text), normalizeSlashes(safeDecode(text))]);

  for (const haystack of haystacks) {
    for (const t of targets) {
      let index = haystack.indexOf(t);
      while (index !== -1) {
        const before = index === 0 ? "" : haystack[index - 1];
        const afterIndex = index + t.length;
        if ((index === 0 || !isPathChar(before)) && hasReferenceBoundaryAfter(haystack, afterIndex)) {
          return true;
        }
        index = haystack.indexOf(t, index + 1);
      }
    }
  }

  return false;
}

function collectStrings(value: unknown, out: string[]): void {
  if (typeof value === "string") {
    out.push(value);
    return;
  }
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
    return;
  }
  for (const item of Object.values(value)) collectStrings(item, out);
}

function recordField(value: unknown, key: string): unknown {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

/** For untrusted tool results, recognize only framework-managed spill paths
 * and arguments sent to actual nested coding tools, never arbitrary result text.
 */
function collectUntrustedToolResultStrings(message: ToolResultMessage, out: string[]): void {
  const fullOutputPath = recordField(message.details, "fullOutputPath");
  if (typeof fullOutputPath === "string") out.push(fullOutputPath);

  const nestedCalls = recordField(recordField(message, "nestedCalls"), "calls");
  if (!Array.isArray(nestedCalls)) return;
  for (const call of nestedCalls) {
    const name = recordField(call, "name");
    if (typeof name === "string" && CODING_TOOL_NAMES.has(name)) {
      collectStrings(recordField(call, "arguments"), out);
    }
  }
}

function collectEntryStrings(entry: SessionEntry, out: string[]): void {
  // 结算补丁包含磁盘正文而非对话中引用的路径，不能授予外部文件访问权限。
  if (entry.type === "custom" && (entry.customType === CODEMODE_STORE_ENTRY_TYPE || entry.customType === TURN_FILES_ENTRY)) return;
  // A context edit can reintroduce external tool output into stored context.
  if ((entry as { type: string }).type === "context_edit") return;
  if (entry.type === "message") {
    if (entry.message.role === "system") return;
    // 交付不是授权；连未通过校验的工具参数也不能成为外部文件引用。
    if (entry.message.role === "assistant" && Array.isArray(entry.message.content)) {
      const content = entry.message.content.filter((block) => block?.type !== "toolCall"
        || (block.toolName !== PRESENT_FILES_TOOL && !("name" in block && block.name === PRESENT_FILES_TOOL)));
      collectStrings({ ...entry, message: { ...entry.message, content } }, out);
      return;
    }
    if (entry.message.role === "toolResult" && entry.message.toolName === PRESENT_FILES_TOOL) return;
    if (entry.message.role === "toolResult") {
      if (!CODING_TOOL_NAMES.has(entry.message.toolName ?? "")) {
        collectUntrustedToolResultStrings(entry.message, out);
        return;
      }
      // 内测版本曾将磁盘快照写入工具结果，旧记录也不能用于授权。
      const message = { ...entry.message } as ToolResultMessage & { weclioTurnChanges?: unknown };
      delete message.weclioTurnChanges;
      const details = message.details;
      if (details && typeof details === "object" && !Array.isArray(details) && "weclioTurnChanges" in details) {
        message.details = Object.fromEntries(Object.entries(details).filter(([key]) => key !== "weclioTurnChanges"));
      }
      collectStrings({ ...entry, message }, out);
      return;
    }
  }
  collectStrings(entry, out);
}

export function isFilePathReferencedByEntries(filePath: string, entries: SessionEntry[]): boolean {
  for (const entry of entries) {
    const strings: string[] = [];
    collectEntryStrings(entry, strings);
    if (strings.some((text) => containsExactPathReference(text, filePath))) return true;
  }
  return false;
}

export function isBashOutputPathReferencedByEntries(filePath: string, entries: readonly (SessionEntry | PiSessionEntry)[]): boolean {
  return entries.some((entry) => (
    entry.type === "message"
    && entry.message.role === "bashExecution"
    && entry.message.fullOutputPath === filePath
  ));
}
