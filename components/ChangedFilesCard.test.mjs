import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { createJiti } from "jiti";
import * as jsxRuntime from "react/jsx-runtime";
import ts from "typescript";
import * as filePaths from "../lib/file-paths.ts";
import { interpolateMessage } from "../lib/i18n/format.ts";
import { enLocale } from "../lib/i18n/messages/en.ts";

const { netCounts } = await createJiti(import.meta.url).import("../lib/turn-changes.ts");
const source = await readFile(new URL("./ChangedFilesCard.tsx", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: {
  target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
} }).outputText;

function mount(files) {
  const slots = [];
  const listeners = new Map();
  const opened = [];
  let cursor;
  const modules = {
    react: {
      useCallback: (callback) => callback,
      useId: () => `file-id-${cursor++}`,
      useRef(initial) { return slots[cursor++] ??= { current: initial }; },
      useState(initial) {
        const slot = slots[cursor++] ??= { value: initial };
        return [slot.value, (update) => { slot.value = typeof update === "function" ? update(slot.value) : update; }];
      },
      useEffect(effect, deps) {
        const index = cursor++;
        const prior = slots[index];
        if (prior && deps.every((value, i) => value === prior.deps[i])) return;
        prior?.cleanup?.();
        slots[index] = { deps, cleanup: effect() };
      },
    },
    "react-dom": { createPortal: (child) => child },
    "react/jsx-runtime": jsxRuntime,
    "@/hooks/useI18n": { useI18n: () => ({ locale: "en", t: (key, params) => interpolateMessage(enLocale.messages[key], params) }) },
    "@/lib/file-paths": filePaths,
    "./FileIcons": { getFileIcon: () => null },
  };
  const window = {
    innerWidth: 900,
    innerHeight: 800,
    addEventListener(type, callback, capture = false) { listeners.set(`${type}:${capture}`, callback); },
    removeEventListener(type, _callback, capture = false) { listeners.delete(`${type}:${capture}`); },
  };
  const exports = {};
  runInNewContext(compiled, { exports, require: (id) => modules[id], window, document: { body: {} }, setTimeout, clearTimeout });
  const change = {
    id: "turn-0", turnIndex: 0, files,
    ...(netCounts(files) ?? { added: 0, removed: 0 }),
  };
  return {
    opened,
    dispatch: (type, event, onBubble) => {
      let stopped = false;
      const keyEvent = { ...event, stopImmediatePropagation() { stopped = true; } };
      listeners.get(`${type}:true`)?.(keyEvent);
      if (!stopped) {
        onBubble?.();
        listeners.get(`${type}:false`)?.(keyEvent);
      }
    },
    render() {
      cursor = 0;
      return exports.ChangedFilesCard({ change, onOpenChanges: (id) => opened.push({ ...id }) }).props.children;
    },
    unmount: () => slots.forEach((slot) => slot.cleanup?.()),
  };
}

function edit(path, toolCallId, added = 1, removed = 1) {
  return { path, added, removed, sections: [{
    kind: "edit", toolCallId, added, removed,
    rows: [
      { kind: "hunk", text: "@@ omitted metadata @@" },
      { kind: "removed", text: "const before = 1;", oldNo: 5, newNo: null },
      { kind: "added", text: "const after = 2;", oldNo: null, newNo: 5 },
    ],
  }] };
}

function write(path, toolCallId) {
  return { path, added: 0, removed: 0, sections: [{ kind: "write", toolCallId, content: "Raw written lines\n" }] };
}

function text(node) {
  if (Array.isArray(node)) return node.map(text).join("");
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (typeof node?.type === "function") return text(node.type(node.props));
  return node?.props ? text(node.props.children) : "";
}

const pointer = {
  pointerType: "mouse",
  currentTarget: { getBoundingClientRect: () => ({ left: 40, width: 640, top: 300, bottom: 360 }) },
};

test("a single edit is one row with measured counts and opens that file in Changes", () => {
  const { opened, render } = mount([edit("src/file.ts", "edit-1", 1234, 0)]);
  const [header, list, fold] = render();
  assert.equal(list, false);
  assert.equal(fold, false);
  assert.equal(header.props["aria-label"], "View changes to src/file.ts in sidebar");
  assert.match(text(header), /Edited file\.ts\+1,234−0Preview in sidebar/);
  header.props.onClick();
  assert.deepEqual(opened, [{ turnId: "turn-0", path: "src/file.ts" }]);
});

test("a fully measured turn totals its files", () => {
  const { render } = mount([edit("first.ts", "one", 3, 1), edit("second.ts", "two", 2, 5)]);
  assert.match(text(render()[0]), /Edited 2 files\+5−6/);
});

test("mixed files keep individual counts without presenting them as the complete total", () => {
  const { opened, render } = mount([
    edit("src/first.ts", "first", 3, 1), write("src/second.ts", "second"), edit("src/third.ts", "third", 2, 2),
    edit("src/fourth.ts", "fourth", 0, 3), write("src/last.ts", "last"),
  ]);
  const [header, list, fold] = render();
  assert.match(text(header), /Edited 5 filesPartial changes/);
  assert.match(text(list.props.children[0]), /\+3−1/);
  assert.equal(list.props.children.length, 4);
  assert.match(text(list.props.children[1]), /Written content/);
  assert.doesNotMatch(text(list.props.children[1]), /\+0|−0/);
  assert.equal(fold.props["aria-expanded"], false);
  assert.equal(fold.props["aria-controls"], list.props.id);
  assert.equal(fold.props["aria-label"], "Show all 5 changed files");
  header.props.onClick();
  list.props.children[1].props.children.props.onClick();
  fold.props.onClick();
  const [, expandedList, collapse] = render();
  assert.equal(expandedList.props.children.length, 5);
  assert.equal(collapse.props["aria-expanded"], true);
  expandedList.props.children[4].props.children.props.onClick();
  assert.deepEqual(opened, ["src/first.ts", "src/second.ts", "src/last.ts"].map(path => ({ turnId: "turn-0", path })));
  collapse.props.onClick();
  assert.equal(render()[1].props.children.length, 4);
});

test("historical nested replacements show edited files without made-up counts", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const rows = [
    { kind: "removed", text: "old snippet", oldNo: null, newNo: null },
    { kind: "added", text: "new snippet", oldNo: null, newNo: null },
  ];
  const { render, opened } = mount([{ path: "src/file.ts", added: 0, removed: 0,
    sections: [{ kind: "replacement", toolCallId: "parent/1", rows }] }]);
  const [header] = render();
  assert.match(text(header), /Edited file\.tsReplacement text/);
  assert.doesNotMatch(text(header), /Written content|\+0|−0/);
  header.props.onPointerEnter(pointer);
  t.mock.timers.tick(500);
  assert.match(text(render()[3]), /− old snippet\+ new snippet/);
  header.props.onClick();
  assert.deepEqual(opened, [{ turnId: "turn-0", path: "src/file.ts" }]);
});

test("a write-only file opens its recorded write without invented diff counts or hover lines", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { opened, render } = mount([write("src/written.ts", "write")]);
  const [header] = render();
  assert.match(text(header), /Wrote written\.tsWritten content/);
  assert.doesNotMatch(text(header), /\+0|−0/);
  header.props.onPointerEnter(pointer);
  t.mock.timers.tick(500);
  assert.equal(render()[3], null);
  header.props.onClick();
  assert.deepEqual(opened, [{ turnId: "turn-0", path: "src/written.ts" }]);
});

test("hover waits 500ms, reads only recorded patch lines, and dismisses on Escape", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const edited = edit("src/changed.ts", "edit");
  edited.partial = true;
  edited.added = edited.removed = 0;
  const { dispatch, render, unmount } = mount([edited]);
  const [header] = render();
  assert.match(text(header), /Partial changes/);
  header.props.onPointerEnter({ ...pointer, pointerType: "touch" });
  t.mock.timers.tick(500);
  assert.equal(render()[3], null);
  header.props.onPointerEnter(pointer);
  t.mock.timers.tick(499);
  header.props.onPointerLeave();
  t.mock.timers.tick(1);
  assert.equal(render()[3], null);
  header.props.onPointerEnter(pointer);
  t.mock.timers.tick(500);
  const preview = render()[3];
  assert.equal(preview.props.className, "turn-tail-diff-preview");
  assert.match(text(preview), /src\/changed\.ts− const before = 1;\+ const after = 2;/);
  assert.doesNotMatch(text(preview), /omitted metadata|Raw written lines/);
  let aborts = 0;
  const abort = () => { aborts++; };
  dispatch("keydown", { key: "Escape" }, abort);
  assert.equal(render()[3], null);
  assert.equal(aborts, 0, "Escape is consumed before reaching the global shortcut");
  dispatch("keydown", { key: "Escape" }, abort);
  assert.equal(aborts, 1, "Escape still reaches the global shortcut after dismissal");
  unmount();
});
