import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as jsxRuntime from "react/jsx-runtime";
import { createJiti } from "jiti";
import ts from "typescript";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const { MessageView } = await jiti.import("./MessageView.tsx");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");

function renderMessage(message, props = {}) {
  return renderToStaticMarkup(
    React.createElement(I18nProvider, null, React.createElement(MessageView, { ...props, message })),
  );
}

test("compaction history keeps the timestamp and summary inside a collapsed disclosure", () => {
  const html = renderMessage({
    role: "custom", customType: "compaction", display: true, timestamp: 1700000000000, content: "Saved context",
  });
  assert.match(html, /<details class="compaction-divider"><summary>[^<]+<svg[^>]+aria-hidden="true"/);
  assert.match(html, /<\/summary>.*compaction-caption.*<span>[^<]+<\/span><span>[^<]+<\/span>.*Saved context/s);
});

test("does not render system instructions as user or assistant chat bubbles", () => {
  assert.equal(renderMessage({
    role: "system",
    content: "Internal instructions",
    sections: { rules: "Project rules" },
    toolsAdded: [{ name: "read", description: "Read files", parameters: { type: "object" } }],
  }), "");
});

for (const blockContent of [false, true]) {
  test(`renders expanded skill commands without their body (${blockContent ? "blocks" : "string"})`, () => {
    const text = '<skill name="frontend-design" location="/private/skills/frontend-design/SKILL.md">\nPrivate skill instructions\n</skill>\n\n设计首页';
    const message = {
      role: "user",
      content: blockContent ? [
        { type: "text", text },
        { type: "image", source: { type: "url", url: "https://example.com/input.png" } },
      ] : text,
    };
    const original = structuredClone(message);
    const html = renderMessage(message);

    assert.match(html, /\/skill:frontend-design 设计首页/);
    assert.doesNotMatch(html, /Private skill instructions|\/private\/skills|&lt;skill/);
    if (blockContent) assert.match(html, /<img/);
    assert.deepEqual(message, original);
  });
}

for (const blockContent of [false, true]) {
  test(`hides skill bodies inserted in the middle of historical messages (${blockContent ? "blocks" : "string"})`, () => {
    const text = '前文 <skill name="design" location="/private/design/SKILL.md">\nPrivate design instructions\n</skill> 中间 <skill name="review" location="/private/review/SKILL.md">\nPrivate review instructions\n</skill> 后文';
    const message = { role: "user", content: blockContent ? [{ type: "text", text }] : text };
    const original = structuredClone(message);
    const html = renderMessage(message);
    assert.match(html, /前文 \/skill:design 中间 \/skill:review 后文/);
    assert.doesNotMatch(html, /Private (design|review) instructions|\/private\/|&lt;skill/);
    assert.deepEqual(message, original);
  });
}

test("shows assistant image blocks alongside commentary and answers", () => {
  const html = renderMessage({
    role: "assistant",
    content: [
      { type: "text", text: "Here is a preview.", textSignature: '{"v":1,"phase":"commentary"}' },
      { type: "image", source: { type: "url", url: "https://example.com/preview.png" } },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } },
      { type: "text", text: "Done." },
    ],
  });
  assert.match(html, /Here is a preview\.[\s\S]*<img[^>]*src="https:\/\/example\.com\/preview\.png"[\s\S]*<img[^>]*src="data:image\/png;base64,AA=="[\s\S]*Done\./);
});

const editMessage = {
  role: "assistant", model: "test", provider: "test",
  content: [
    { type: "toolCall", toolCallId: "edit-1", toolName: "edit", input: { path: "demo.ts", edits: [{ oldText: "old", newText: "new" }] } },
    { type: "toolCall", toolCallId: "read-1", toolName: "read", input: { path: "demo.ts" } },
    { type: "text", text: "Finished." },
  ],
};

test("places the completed turn cards after assistant prose and before the reply actions", () => {
  const html = renderMessage({ ...editMessage, content: [{ type: "text", text: "Finished." }] }, {
    turnTail: React.createElement("div", { "data-qa-tail": "" }, "Turn files"),
  });
  assert.match(html, /Finished\.[\s\S]*data-qa-tail=""[\s\S]*Turn files[\s\S]*>Copy<\/button>/);
});

test("tool rows do not expose a separate Changes jump", () => {
  const html = renderMessage(editMessage);
  assert.doesNotMatch(html, /tool-changes-link/);
  assert.match(html, />edit<\/span>/);
});

const code = '\n// @options: {"timeout_ms": 500}\nconst a = await tools.read({ path: "a.txt" });\nreturn a.length;';
const codeBlock = { type: "toolCall", toolCallId: "code-1", toolName: "codemode", input: { code } };
const codeResult = {
  role: "toolResult", toolCallId: "code-1", toolName: "codemode", isError: false,
  content: [{ type: "text", text: "Script completed\nWall time 0.2 seconds\nOutput:\n" }, { type: "text", text: "42" }],
  details: { calls: [
    { id: "code-1/1", name: "read", args: '{"path":"a.txt"}', status: "ok", durationMs: 12 },
    { id: "code-1/2", name: "read", args: '{"path":"missing.txt"}', status: "error", durationMs: 5, error: "File not found" },
  ] },
};

function renderCodeMessage(result) {
  return renderMessage({ role: "assistant", model: "test", provider: "test", content: [codeBlock] }, {
    toolResults: new Map(result ? [[codeBlock.toolCallId, result]] : []),
  });
}

test("collapsed Code Mode shows a script preview, count and precise final duration", () => {
  const html = renderCodeMessage(codeResult);
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, /const a = await tools\.read.*2 calls.*0\.2s/);
  assert.doesNotMatch(html, /@options|return a\.length|File not found|Script completed/);
  const pending = renderCodeMessage();
  assert.match(pending, /const a = await tools\.read/);
  assert.doesNotMatch(pending, /2 calls|0\.2s|File not found/);
});

async function mountToggle(file, name, modules = {}) {
  const source = await readFile(new URL(file, import.meta.url), "utf8");
  const compiled = ts.transpileModule(`${source}\nexport { ${name} as UnderTest };`, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
  const exports = {};
  let state = false;
  const deps = {
    react: { ...React, useState: () => [state, (update) => { state = update(state); }] },
    "react/jsx-runtime": jsxRuntime,
    "@/hooks/useI18n": { useI18n: () => ({ t: (key, params) => params?.count ?? key }) },
    ...modules,
  };
  runInNewContext(compiled, { exports, require: (id) => deps[id] ?? {} });
  return exports.UnderTest;
}

test("expanded Code Mode puts the script, child results and output in one card", async () => {
  const { CodemodeCallList } = await jiti.import("./CodemodeCallList.tsx");
  const render = await mountToggle("./MessageView.tsx", "ToolCallBlock", { "./CodemodeCallList": { CodemodeCallList } });
  const props = { block: codeBlock, result: codeResult };
  const header = render(props).props.children[0];
  (Array.isArray(header.props.children) ? header.props.children[0] : header.props.children).props.onClick();
  const expanded = render(props);
  const html = renderToStaticMarkup(React.createElement(I18nProvider, null, expanded));
  assert.match(html, /aria-expanded="true"/);
  assert.match(html, /<pre[^>]*>[\s\S]*return a\.length;<\/pre>[\s\S]*Tool calls[\s\S]*File not found[\s\S]*>42<\/pre>/);
  assert.match(html, /aria-label="Succeeded"[\s\S]*12ms[\s\S]*aria-label="Failed"/);
  assert.match(expanded.props.style.border, /rgba\(34,197,94/);
  assert.doesNotMatch(html, /Wall time|Script completed|&quot;code&quot;/);

  const failed = render({ ...props, result: { ...codeResult, isError: true, details: { calls: [] }, content: [{ type: "text", text: "Invalid script options" }] } });
  assert.match(failed.props.style.border, /rgba\(248,113,113/);
  const failedHtml = renderToStaticMarkup(failed);
  assert.match(failedHtml, /Invalid script options/);
  assert.doesNotMatch(failedHtml, /Tool calls|File not found/);
});

test("Code Mode shows only the latest 20 child calls until earlier calls are revealed", async () => {
  const render = await mountToggle("./CodemodeCallList.tsx", "CodemodeCallList");
  const calls = Array.from({ length: 22 }, (_, index) => ({ ...codeResult.details.calls[0], id: String(index), name: `child-${index}` }));
  const first = render({ calls });
  assert.equal(first.props.children[2].props.children.length, 20);
  assert.doesNotMatch(renderToStaticMarkup(first), />child-0<|>child-1</);
  first.props.children[1].props.onClick();
  const expanded = render({ calls });
  assert.equal(expanded.props.children[2].props.children.length, 22);
  assert.match(renderToStaticMarkup(expanded), />child-0<.*>child-21</);
});

const largeText = `<strong>${"x".repeat(100_000)}</strong>`;

for (const [name, message] of [
  ["user", { role: "user", content: largeText }],
  ["assistant", { role: "assistant", content: [{ type: "text", text: largeText }] }],
]) {
  test(`renders oversized ${name} messages on demand as plain text`, () => {
    const html = renderMessage(message);

    assert.match(html, /Message exceeds 100,000 characters/);
    assert.doesNotMatch(html, /<strong>/);
  });
}
