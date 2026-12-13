import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { deriveTurnChanges } = await jiti.import("./turn-changes.ts");
const user = (content = "Change files") => ({ role: "user", content });
const call = (toolCallId, toolName = "edit", input = { path: "demo.ts", edits: [{ oldText: "old", newText: "new" }] }) => ({
  role: "assistant", model: "test", provider: "test",
  content: [{ type: "toolCall", toolCallId, toolName, input }],
});
const patch = `--- a/demo.ts
+++ b/demo.ts
@@ -10,3 +10,4 @@
 before
-old
+new
+extra
 after
`;
const result = (toolCallId, extra = {}) => ({ role: "toolResult", toolCallId, content: [], details: { patch }, ...extra });

test("groups only by user turns, not compactions, preserving chronological order", () => {
  const turns = deriveTurnChanges([
    user(), call("one"), result("one"),
    { role: "custom", customType: "compactionSummary", content: "Summary", display: true },
    call("two", "edit", { path: "other.ts", edits: [{ oldText: "old", newText: "new" }] }), result("two"),
    user("No file changes"), { role: "bashExecution", command: "touch manual.txt", output: "" },
    user(), call("three"), result("three"),
  ]);
  assert.deepEqual(turns.map((turn) => [turn.id, turn.turnIndex, turn.files.length]), [["turn-0", 0, 2], ["turn-2", 2, 1]]);
  assert.equal(turns.at(-1).files[0].sections[0].toolCallId, "three");
  assert.equal(turns[0].added, 4);
  assert.equal(turns[0].removed, 2);
});

test("keeps separate sections for repeated same-path tool calls and uses actual patch rows", () => {
  const turns = deriveTurnChanges([user(), call("one"), result("one"), call("two"), result("two")]);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].files.length, 1);
  const file = turns[0].files[0];
  assert.deepEqual(file.sections.map((section) => section.toolCallId), ["one", "two"]);
  assert.equal(file.added, 0, "intermediate historical changes are not net totals");
  assert.equal(file.removed, 0);
  assert.deepEqual(file.sections[0].rows, [
    { kind: "hunk", text: "@@ -10,3 +10,4 @@" },
    { kind: "context", oldNo: 10, newNo: 10, text: "before" },
    { kind: "removed", oldNo: 11, newNo: null, text: "old" },
    { kind: "added", oldNo: null, newNo: 11, text: "new" },
    { kind: "added", oldNo: null, newNo: 12, text: "extra" },
    { kind: "context", oldNo: 12, newNo: 13, text: "after" },
  ]);
});

test("excludes failed, pending, zero-change edits, shell and legacy fallback records", () => {
  assert.deepEqual(deriveTurnChanges([
    user(), call("pending"), call("failed"), result("failed", { isError: true }),
    call("noop"), result("noop", { details: { patch: "--- a/demo.ts\n+++ b/demo.ts\n@@ -1 +1 @@\n same\n" } }),
    call("legacy"), result("legacy", { details: { diff: "-old\n+new" } }),
    call("shell", "bash", { command: "echo new > demo.ts" }), result("shell"),
  ]), []);
});

test("direct legacy edits retain the native patch regardless of argument normalization", () => {
  const pair = { oldText: "old", newText: "new" };
  for (const input of [pair, { edits: pair }, { edits: JSON.stringify([pair]) }]) {
    const [turn] = deriveTurnChanges([user(), call("old-input", "edit", { path: "demo.ts", ...input }),
      result("old-input", { weclioTurnChanges: [{ path: "demo.ts", revision: 1 }] })]);
    assert.equal(turn.files[0].sections[0].patch, patch);
  }
});

test("write then edit previews the later patch, not the superseded write or invented totals", () => {
  const turns = deriveTurnChanges([
    user(), call("write", "write", { path: "demo.ts", content: "new\ncontent\n" }), result("write", { details: undefined }),
    call("edit"), result("edit"),
    call("empty", "write", { path: "empty.txt", content: "" }), result("empty", { details: undefined }),
    call("failed-write", "write", { path: "failed.txt", content: "no" }), result("failed-write", { isError: true }),
    call("pending-write", "write", { path: "pending.txt", content: "no" }),
  ]);
  assert.equal(turns[0].files.length, 2);
  assert.equal(turns[0].files[0].partial, true);
  assert.deepEqual(turns[0].files[0].sections.map(s => s.toolCallId), ["edit"]);
  assert.equal(turns[0].files[0].sections[0].patch, patch);
  assert.equal(turns[0].files[1].sections[0].content, "");
  assert.equal(turns[0].added, 0);
  assert.equal(turns[0].removed, 0);
  assert.equal(turns[0].files[1].added, 0);
  assert.equal(turns[0].files[1].removed, 0);
});

test("Code Mode uses successful child records, not preview strings or the parent outcome", () => {
  const args = { path: "demo.ts", edits: [{ oldText: "old\r\nline", newText: "new" }, { oldText: "remove", newText: "" }] };
  const parent = result("code", {
    toolName: "codemode", isError: true,
    details: { calls: [{ name: "edit", args: "truncated..." }] },
    nestedCalls: { complete: false, calls: [
      { id: "code/1", name: "edit", status: "ok", arguments: args },
      { id: "code/2", name: "write", status: "ok", arguments: { path: "copy.ts", content: "copy" } },
      { id: "code/3", name: "edit", status: "error", arguments: args },
      { id: "code/4", name: "edit", status: "unfinished", arguments: args },
      { id: "code/5", name: "write", status: "ok", argumentsBytes: 9000 },
      { id: "code/6", name: "bash", status: "ok", arguments: args },
    ] },
  });
  const messages = [user(), call("code", "codemode"), parent, call("direct"), result("direct")];
  const [turn] = deriveTurnChanges(messages);
  assert.deepEqual(turn.files.map(file => file.sections.map(s => s.toolCallId)), [["code/1", "direct"], ["code/2"]]);
  const snippet = turn.files[0].sections[0];
  assert.equal(snippet.kind, "replacement");
  assert.deepEqual(snippet.rows.map(row => row.text), ["old", "line", "new", "remove"]);
  assert.ok(snippet.rows.every(row => row.oldNo === null && row.newNo === null));
  assert.deepEqual([turn.added, turn.removed], [0, 0], "mixed historical operations cannot supply net totals");
  assert.equal(turn.files[1].sections[0].content, undefined);
  assert.equal(turn.files[1].partial, true);
  assert.deepEqual(deriveTurnChanges([user(), call("code", "codemode")]), []);
});

test("an incomplete historical trace does not claim a stale write or full totals", () => {
  const calls = [
    { id: "code/1", name: "write", status: "ok", arguments: { path: "demo.ts", content: "old body" } },
    { id: "code/2", name: "write", status: "ok", argumentsBytes: 12000 },
  ];
  const [turn, next] = deriveTurnChanges([user(), call("one", "edit", { path: "b.ts" }), result("one"),
    call("code", "codemode"), result("code", { nestedCalls: { complete: false, calls } }),
    user("new turn"), call("two"), result("two")]);
  assert.deepEqual([turn.added, turn.removed], [0, 0]);
  assert.ok(turn.files.every(file => file.partial));
  assert.equal(turn.files[1].sections[0].content, undefined);
  assert.equal(next.added, 2);
});

test("custom tools also recover successful children even if the parent failed", () => {
  const nestedCalls = { calls: [{ id: "custom/1", name: "write", status: "ok", arguments: { path: "file", content: "ok" } }] };
  const [turn] = deriveTurnChanges([user(), call("custom", "change_probe", {}), result("custom", { nestedCalls, isError: true })]);
  assert.equal(turn.files[0].sections[0].content, "ok");
});

test("historical turns with repeated operations never show partial totals as a net change", () => {
  const [turn] = deriveTurnChanges([user(), call("one"), result("one"), call("two"), result("two"),
    call("write", "write", { path: "b.ts", content: "x" }), result("write", { details: undefined })]);
  assert.deepEqual([turn.added, turn.removed], [0, 0]);
  assert.deepEqual(turn.files.map(file => file.sections.length), [2, 1]);
});

test("an uncertain file does not erase another file's measured diff", () => {
  const [turn] = deriveTurnChanges([user(), call("one"), result("one"), call("two"), result("two"),
    call("independent", "edit", { path: "b.ts", edits: [] }), result("independent")]);
  assert.deepEqual(turn.files.map(file => [file.added, file.removed]), [[0, 0], [2, 1]]);
  assert.deepEqual([turn.added, turn.removed], [0, 0]);
});

test("a verified empty creation contributes zero rather than hiding the turn total", () => {
  const [turn] = deriveTurnChanges([user(), call("one"), result("one"), call("other", "codemode"),
    result("other", { weclioTurnChanges: [{ path: ".gitkeep", revision: 1, patch: "", emptyCreated: true }] })]);
  assert.equal(turn.files[1].sections[0].content, "");
  assert.deepEqual([turn.added, turn.removed], [2, 1]);
});

test("a settlement covers only the new part of a resumed historical turn", () => {
  const [turn] = deriveTurnChanges([
    { ...user(), fileChangeRanges: [[1, 1]], settledFiles: [{ path: "new.ts", patch }] },
    call("before-upgrade"), result("before-upgrade"),
    call("measured", "edit", { path: "ignored.ts" }), result("measured"),
    call("unfinished", "edit", { path: "later.ts" }), result("unfinished"),
  ]);
  assert.deepEqual(turn.files.map(file => file.path), ["demo.ts", "later.ts", "new.ts"]);
});

test("an unsettled continuation takes precedence over the older preview for the same file", () => {
  const [turn] = deriveTurnChanges([
    { ...user(), fileChangeRanges: [[0, 0]], settledFiles: [{ path: "demo.ts", patch }] },
    call("settled"), result("settled"),
    call("later", "write", { path: "demo.ts", content: "newest body" }), result("later"),
  ]);
  const [file] = turn.files;
  assert.equal(file.partial, true);
  assert.equal(file.sections[0].content, "newest body");
  assert.deepEqual([file.added, file.removed], [0, 0]);
});

test("tool call IDs can repeat across user turns without sharing results", () => {
  const [turn] = deriveTurnChanges([
    user(), call("repeat", "read", { path: "other.ts" }), result("repeat", { details: {} }),
    user("second"), call("repeat", "codemode", {}), result("repeat", { nestedCalls: { complete: true, calls: [
      { id: "repeat/1", name: "write", status: "ok", arguments: { path: "demo.ts", content: "new" } },
    ] } }),
  ]);
  assert.equal(turn.turnIndex, 1);
  assert.equal(turn.files[0].path, "demo.ts");
});

test("a failed assistant attempt cannot consume a retried tool result", () => {
  const write = (path) => call("retry", "write", { path, content: "saved" });
  const [turn] = deriveTurnChanges([user(), { ...write("never"), stopReason: "error" }, write("saved"), result("retry")]);
  assert.deepEqual(turn.files.map(file => file.path), ["saved"]);
});

test("a newer legacy operation supersedes an older snapshot, even a reversion", () => {
  const [turn] = deriveTurnChanges([
    user(), call("old"), result("old", { details: { weclioTurnChanges: [{ path: "demo.ts", revision: 1, patch: null }] } }),
    call("new", "write", { path: "demo.ts", content: "after resuming" }), result("new"),
  ]);
  assert.equal(turn.files[0].partial, true);
  assert.equal(turn.files[0].sections[0].content, "after resuming");
});

test("a malformed preview excerpt only removes that excerpt", () => {
  const fallback = { kind: "edit", path: "broken" };
  const [turn] = deriveTurnChanges([
    { ...user(), fileChangeRanges: [[0, 0]], settledFiles: [{ path: "broken", fallback }] },
    call("already-settled"), result("already-settled"), call("old"), result("old", { details: {
      weclioTurnChanges: [{ path: "also-broken", revision: 1, fallback }],
    } }),
  ]);
  assert.deepEqual(turn.files.map(file => [file.path, file.sections[0].rows]), [["also-broken", []], ["broken", []]]);
});

test("historic recorded snapshots without a net patch keep excerpts without totals", () => {
  const [turn] = deriveTurnChanges([
    user(), call("before"), result("before"),
    call("after"), result("after", { details: { patch, weclioTurnChanges: [{ path: "demo.ts", revision: 2 }] } }),
  ]);
  assert.equal(turn.files[0].sections[0].patch, patch);
  assert.equal(turn.files[0].partial, true);
  assert.deepEqual([turn.added, turn.removed], [0, 0]);
});

test("settled previews show line-ending edits and account for empty-file removal", () => {
  const settledFiles = [
    { path: "empty.txt", patch: "", emptyDeleted: true },
    { path: "line.txt", patch: "--- line.txt\n+++ line.txt\n@@ -1 +1 @@\n-same\r\n+same\n" },
  ];
  const [turn] = deriveTurnChanges([{ ...user(), settledFiles }]);
  assert.deepEqual(turn.files[1].sections[0].rows.slice(1).map(row => row.text), ["same␍␊", "same␊"]);
  assert.deepEqual([turn.added, turn.removed], [1, 1]);
  assert.equal(turn.files[0].sections[0].emptyDeleted, true);
});

test("a measured file next to a missing patch retains its own statistics only", () => {
  const [turn] = deriveTurnChanges([user(), call("one"), result("one"), call("other", "codemode"),
    result("other", { details: { weclioTurnChanges: [{ path: "large", revision: 1 }] } })]);
  assert.deepEqual(turn.files.map(file => [file.added, file.removed]), [[2, 1], [0, 0]]);
  assert.deepEqual([turn.added, turn.removed], [0, 0]);
});

test("a root edit's own fallback cannot borrow a child's preview (or vice versa)", () => {
  const nestedCalls = { complete: true, calls: [
    { id: "root/1", name: "write", status: "ok", arguments: { path: "b.ts", content: "child body" } },
  ] };
  const weclioTurnChanges = [
    { path: "demo.ts", revision: 2, toolCallId: "root" },
    { path: "b.ts", revision: 1, toolCallId: "root/1" },
  ];
  const load = details => deriveTurnChanges([user(), call("root"),
    result("root", { details, nestedCalls, weclioTurnChanges })])[0].files.map(file => file.sections[0]);
  assert.deepEqual(load({}).map(section => section.kind), ["replacement", "replacement"]);
  assert.deepEqual(load({ patch }).map(section => section.kind), ["edit", "replacement"]);
});

test("a final overwrite supersedes earlier edits in both hover and sidebar data", () => {
  const [turn] = deriveTurnChanges([user(), call("one"), result("one"),
    call("overwrite", "write", { path: "./demo.ts", content: "final" }), result("overwrite")]);
  assert.equal(turn.files.length, 1);
  assert.deepEqual(turn.files[0].sections, [{ kind: "write", content: "final", toolCallId: "overwrite" }]);
  assert.deepEqual([turn.added, turn.removed], [0, 0]);
});

test("one file per path keeps the latest revision regardless of message or completion order", () => {
  const record = (id, revision, state, path = "demo.ts") => result(id, { details: {
    weclioTurnChanges: [{ path, revision, patch: state }],
  } });
  const [turn] = deriveTurnChanges([user(),
    call("last", "codemode"), call("first"), record("last", 2, patch), record("first", 1, patch.replace("+extra\n", "")),
    call("other"), record("other", 3, patch, "other.ts"),
    user(), call("revert"), record("revert", 4, null),
  ]);
  assert.deepEqual(turn.files.map(file => file.path), ["demo.ts", "other.ts"]);
  assert.equal(turn.files[0].sections.length, 1);
  assert.deepEqual([turn.added, turn.removed], [4, 2]);
  assert.deepEqual(deriveTurnChanges([user(), call("revert"), record("revert", 5, null)]), []);
});

test("recorded changes are authoritative even when empty or contradicted by Pi metadata", () => {
  const calls = [{ id: "code/1", name: "write", status: "ok", arguments: { path: "ignored", content: "wrong" } }];
  const replay = weclioChanges => deriveTurnChanges([user(), call("code", "codemode"),
    result("code", { details: { weclioChanges }, nestedCalls: { complete: true, calls } })]);
  assert.deepEqual(replay([]), []);
  const [turn] = replay([{ kind: "write", path: "saved", toolCallId: "code/1", content: "" }]);
  assert.deepEqual(turn.files.map(file => [file.path, file.sections[0].content]), [["saved", ""]]);
});

test("historical Code Mode edits accept Pi's pre-normalization argument shapes", () => {
  const pair = { oldText: "old", newText: "new" };
  const inputs = [pair, { edits: pair }, { edits: JSON.stringify(pair) }, { edits: JSON.stringify([pair]) },
    { ...pair, edits: [{ oldText: "before", newText: "after" }] }, { edits: "invalid" }];
  const calls = inputs.map((args, i) => ({ id: `code/${i + 1}`, name: "edit", status: "ok", arguments: { path: "a", ...args } }));
  const parent = result("code", { nestedCalls: { calls, complete: true }, details: {} });
  const [turn] = deriveTurnChanges([user(), call("code", "codemode"), parent]);
  assert.deepEqual(turn.files[0].sections.map(section => section.rows.map(row => row.text)), [
    ["old", "new"], ["old", "new"], ["old", "new"], ["old", "new"], ["before", "after", "old", "new"],
  ]);
});

test("replacement previews identify added and removed trailing line breaks", () => {
  const edits = [{ oldText: "foo", newText: "foo\n" }, { oldText: "bar\r\n", newText: "bar" }];
  const calls = [{ id: "code/1", name: "edit", status: "ok", arguments: { path: "a", edits } }];
  const parent = result("code", { nestedCalls: { calls, complete: true }, details: {} });
  const [turn] = deriveTurnChanges([user(), call("code", "codemode"), parent]);
  assert.deepEqual(turn.files[0].sections[0].rows.map(row => row.text), ["foo", "foo␊", "bar␍␊", "bar"]);
});

test("does not mutate input messages and ignores unowned calls before a user turn", () => {
  const messages = [call("orphan"), result("orphan"), user(), call("owned"), result("owned")];
  const original = structuredClone(messages);
  assert.equal(deriveTurnChanges(messages)[0].files[0].sections.length, 1);
  assert.deepEqual(messages, original);
});
