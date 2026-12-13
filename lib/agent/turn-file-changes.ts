import { constants } from "node:fs";
import { open, readlink, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { generateUnifiedPatch, type ExtensionFactory, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isPathWithinRoots } from "../path-security";
import { TURN_FILES_ENTRY, type FileChange, type SettledTurnFile } from "../file-changes";

const MAX_BYTES = 128 * 1024;
const MAX_LINES = 2000;
const MAX_FILES = 64;
const PATCH_BUDGET = 256 * 1024;
type Snapshot = string | null | undefined; // 不存在 / 无法采集 / 文本
type File = { path: string; absolute: string; before: Promise<Snapshot>; successes: number; fallback?: FileChange };

// 对齐 Pi 原生 edit/write 的路径格式；解析失败只跳过记录，不干预工具。
function resolveToolPath(path: string, cwd: string) {
  path = path.replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ").replace(/^@/, "");
  if (process.platform === "win32" && !path.includes("\\")) {
    path = path.replace(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i, (_, drive, suffix) =>
      drive.toUpperCase() + ":\\" + (suffix ?? "").replaceAll("/", "\\"));
  }
  if (path === "~") path = homedir();
  else if (path.startsWith("~/") || (process.platform === "win32" && path.startsWith("~\\"))) path = join(homedir(), path.slice(2));
  if (path.startsWith("file://")) path = fileURLToPath(path);
  return resolve(cwd, path);
}

const pathKey = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;

// 创建时也解析链接（包括尚未存在的目标），固定首次触及的文件路径。
async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    const parent = dirname(path);
    if (parent === path || (error as NodeJS.ErrnoException).code !== "ENOENT") return path;
    const link = await readlink(path).catch(() => undefined);
    return link ? canonicalPath(resolve(parent, link)) : join(await canonicalPath(parent), basename(path));
  }
}

async function snapshot(path: string, cwd: string): Promise<Snapshot> {
  let target: string;
  try {
    target = await realpath(path);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined;
  }
  try {
    const roots = new Set([await realpath(cwd)]);
    if (pathKey(path) !== pathKey(target) || !isPathWithinRoots(target, roots)) return;
    const info = await stat(target, { bigint: true });
    if (!info.isFile() || info.size > MAX_BYTES) return;
    const handle = await open(target, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
    try {
      // 打开后验证句柄身份；父目录在预检期间换目标时不读取内容。
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || await realpath(path) !== target) return;
      if (process.platform === "linux" && !isPathWithinRoots(await realpath(`/proc/self/fd/${handle.fd}`), roots)) return;
      const buffer = Buffer.alloc(MAX_BYTES + 1);
      let bytesRead = 0;
      while (bytesRead < buffer.length) {
        const chunk = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
        if (!chunk.bytesRead) break;
        bytesRead += chunk.bytesRead;
      }
      if (bytesRead > MAX_BYTES) return;
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, bytesRead));
      if (!text.includes("\0") && text.split("\n").length <= MAX_LINES) return text;
    } finally {
      await handle.close();
    }
  } catch {
    // 校验或读取失败不是文件不存在，降级为记录片段。
  }
}

function canDiff(before: string, after: string) {
  if (!before || !after) return true;
  const oldLines = before.split("\n");
  const newLines = after.split("\n");
  let start = 0, oldEnd = oldLines.length, newEnd = newLines.length;
  while (start < oldEnd && start < newEnd && oldLines[start] === newLines[start]) start++;
  while (start < oldEnd && start < newEnd && oldLines[oldEnd - 1] === newLines[newEnd - 1]) { oldEnd--; newEnd--; }
  // 限制同步 diff 的搜索范围。超限只展示已记录的片段。
  return (oldEnd - start) + (newEnd - start) <= 600;
}

export const turnFileChangesExtension: ExtensionFactory = (pi) => {
  const files = new Map<string, File>();
  const calls = new Map<string, { key: string; file: File }>();
  let startId: string | undefined;
  let sawFileTool = false;

  async function settle({ cwd, userId, anchorId }: { cwd: string; userId?: string; anchorId: string | null }) {
    const touched = [...files.values()].filter(file => file.successes);
    files.clear();
    calls.clear();
    const first = startId;
    const observed = sawFileTool;
    startId = undefined;
    sawFileTool = false;
    if (!observed || !userId || !anchorId) return;

    let budget = PATCH_BUDGET;
    const records: SettledTurnFile[] = [];
    for (const file of touched) {
      const before = await file.before;
      const after = before === undefined ? undefined : await snapshot(file.absolute, cwd);
      if (before !== undefined && before === after) continue;
      if (before !== undefined && after !== undefined && canDiff(before ?? "", after ?? "")) {
        const patch = generateUnifiedPatch(file.path, before ?? "", after ?? "");
        const size = Buffer.byteLength(patch);
        if (size <= budget) {
          budget -= size;
          records.push({ path: file.path, patch,
            ...(before === null && after === "" ? { emptyCreated: true } : {}),
            ...(before === "" && after === null ? { emptyDeleted: true } : {}) });
          continue;
        }
      }
      const size = file.fallback ? Buffer.byteLength(JSON.stringify(file.fallback)) : 0;
      const fallback = file.fallback && size <= budget ? file.fallback : undefined;
      if (fallback) budget -= size;
      records.push({ path: file.path, ...(fallback ? { fallback } : {}) });
    }
    // 空数组也是结果：本轮成功触及的文件均已恢复原状。
    pi.appendEntry(TURN_FILES_ENTRY, { userId, anchorId, startId: first, files: records });
  }

  const finish = (ctx: ExtensionContext) => {
    if (!sawFileTool) { startId = undefined; return; }
    const branch = ctx.sessionManager.getBranch();
    const userId = branch.findLast(entry => entry.type === "message" && entry.message.role === "user")?.id;
    const anchorId = branch.findLast(entry => entry.type === "message" && entry.message.role === "assistant")?.id ?? null;
    return settle({ cwd: ctx.cwd, userId, anchorId });
  };
  // 下一条用户消息入树前结清上一轮；agent_end 可能只是自动重试。
  pi.on("message_start", ({ message }, ctx) => {
    if (message.role === "user") return finish(ctx);
  });
  pi.on("agent_settled", (_event, ctx) => finish(ctx));

  function take(id: string) {
    const call = calls.get(id);
    calls.delete(id);
    return call;
  }

  function release({ key, file }: { key: string; file: File }) {
    if (!file.successes && ![...calls.values()].some(call => call.file === file)) files.delete(key);
  }

  // 被拦截的子调用没有 tool_result，但仍有 execution_end。
  pi.on("tool_execution_end", ({ toolCallId }) => {
    const blocked = take(toolCallId);
    if (blocked) release(blocked);
  });

  pi.on("tool_call", async ({ toolName, toolCallId, input }, { cwd, sessionManager }) => {
    if (!startId) startId = sessionManager.getBranch().findLast(entry =>
      entry.type === "message" && entry.message.role === "assistant")?.id;
    if ((toolName !== "edit" && toolName !== "write") || typeof input.path !== "string") return;
    sawFileTool = true;
    const native = pi.getAllTools().some(tool => tool.name === toolName && tool.sourceInfo.path === `builtin:${toolName}`);
    if (!native) return;
    let absolute: string;
    try { absolute = resolveToolPath(input.path, cwd); } catch { return; }
    const local = isPathWithinRoots(absolute, new Set([cwd]));
    const canonical = local ? await canonicalPath(absolute) : absolute;
    const root = local ? await canonicalPath(cwd) : cwd;
    const inScope = local && isPathWithinRoots(canonical, new Set([root]));
    const target = inScope ? canonical : absolute;
    const key = pathKey(target);
    let file = files.get(key);
    if (!file) {
      const path = inScope ? relative(root, canonical).split(sep).join("/") : input.path;
      file = { path, absolute: canonical, successes: 0,
        before: inScope && files.size < MAX_FILES ? snapshot(canonical, cwd) : Promise.resolve(undefined) };
      files.set(key, file);
    }
    calls.set(toolCallId, { key, file });
    await file.before;
  });

  pi.on("tool_result", ({ toolCallId, toolName, input, details, isError }) => {
    const call = take(toolCallId);
    if (!call) return;
    if (isError) return release(call);
    const { file } = call;
    const path = file.path;
    if (++file.successes !== 1) {
      file.fallback = undefined;
      return;
    }
    // 只保留单次调用的有限片段；不从多次操作猜测最终内容。
    const patch = details && typeof details === "object" && "patch" in details ? details.patch : undefined;
    if (toolName === "edit" && typeof patch === "string" && Buffer.byteLength(patch) <= 16 * 1024) {
      file.fallback = { kind: "edit", toolCallId, path, patch };
    } else if (toolName === "write" && typeof input.content === "string" && Buffer.byteLength(input.content) <= 8192) {
      file.fallback = { kind: "write", toolCallId, path, content: input.content };
    }
  });
};
