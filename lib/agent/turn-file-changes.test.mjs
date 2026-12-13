import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const { turnFileChangesExtension } = await createJiti(import.meta.url).import("./turn-file-changes.ts");

async function setup(t) {
  const cwd = await mkdtemp(join(tmpdir(), "turn-files-"));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  const hooks = {};
  const entries = [];
  const ctx = { cwd, sessionManager: { getBranch: () => [
    { type: "message", id: "user", message: { role: "user" } },
    { type: "message", id: "assistant", message: { role: "assistant" } },
  ] } };
  turnFileChangesExtension({
    on(name, handler) { hooks[name] = handler; },
    getAllTools: () => [{ name: "write", sourceInfo: { path: "builtin:write" } }],
    appendEntry(type, data) { entries.push({ type, data }); },
  });
  const save = text => writeFile(join(cwd, "file.txt"), text);
  const call = (toolCallId, content) => ({ toolName: "write", toolCallId, input: { path: "file.txt", content } });
  const start = event => hooks.tool_call(event, ctx);
  const result = event => hooks.tool_result(event, ctx);
  const settle = () => hooks.agent_settled({}, ctx);
  const blocked = toolCallId => hooks.tool_execution_end({ toolCallId, isError: true }, ctx);
  return { cwd, entries, save, call, start, result, blocked, settle };
}

test("one settlement uses the actual final bytes, not tool bodies or result ordering", async t => {
  const { entries, save, call, start, result, settle } = await setup(t);
  await save("original\n");
  const a = call("a", "first\n"), b = call("b", "second\n");
  await start(a);
  await start(b);
  await save(a.input.content);
  await save(b.input.content);
  await result(b);
  await result(a);
  await save("external final\n");
  assert.deepEqual(entries, []);
  await settle();
  assert.equal(entries.length, 1);
  assert.match(entries[0].data.files[0].patch, /-original\n\+external final/);
});

test("blocked calls leave no baseline; external paths and empty deletions degrade truthfully", async t => {
  const { cwd, entries, save, call, start, result, blocked, settle } = await setup(t);
  await save("before blocked call\n");
  await start(call("blocked", "never written"));
  blocked("blocked");
  await save("");
  const local = call("local", "then removed");
  await start(local);
  await save(local.input.content);
  await result(local);
  await rm(join(cwd, "file.txt"));
  const outside = { ...call("outside", "written text"), input: { path: "../outside.txt", content: "written text" } };
  await start(outside);
  await result(outside);
  await settle();
  const [deleted, untracked] = entries[0].data.files;
  assert.equal(deleted.emptyDeleted, true);
  assert.equal(untracked.path, "../outside.txt");
  assert.equal(untracked.patch, undefined);
  assert.equal(untracked.fallback.content, "written text");
});

test("settlement bounds expensive diffs and records an unchanged turn as empty", async t => {
  const { entries, save, call, start, result, settle } = await setup(t);
  const original = "old\n".repeat(1900);
  const write = call("large", "new\n".repeat(1900));
  await save(original);
  await start(write);
  await save(write.input.content);
  await result(write);
  await settle();
  assert.equal(entries[0].data.files[0].patch, undefined);
  assert.equal(entries[0].data.files[0].fallback.content, write.input.content);
  await start(write);
  await result(write);
  await settle();
  assert.deepEqual(entries[1].data.files, []);
});
