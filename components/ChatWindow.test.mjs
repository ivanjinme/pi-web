import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import * as jsxRuntime from "react/jsx-runtime";
import { createJiti } from "jiti";
import ts from "typescript";
import * as lazyLoad from "../lib/chat-lazy-load.ts";
import * as messageDisplay from "../lib/message-display.ts";

const turnChanges = createJiti(import.meta.url)("../lib/turn-changes.ts");
const chatProcess = createJiti(import.meta.url)("../lib/chat-process.ts");
const source = await readFile(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: {
  target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
} }).outputText;
const MessageView = () => null;
const DeliveryCards = () => null;
const ChangedFilesCard = () => null;
const ChatProcessGroup = () => null;
const ChatTurnStatus = () => null;
const ChatRunningTail = () => null;
const ChatTurnProblem = () => null;
const nodes = (tree) => Array.isArray(tree) ? tree.flatMap(nodes)
  : tree?.props ? [tree, ...nodes(tree.props.children), ...nodes(tree.props.turnTail)] : [];
const findButton = (tree, label) => tree.find(({ type, props }) => type === "button" && props.children === label);
const getMessages = (tree) => tree.filter(({ type }) => type === MessageView).map(({ props }) => props.message);

// 首条消息会改变空态布局；编辑器不能因此卸载，否则异步提交无法恢复输入。
test("empty and active conversations share one unconditional composer mount", () => {
  const ast = ts.createSourceFile("ChatWindow.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const mounts = [];
  const visit = (node) => {
    if (ts.isJsxExpression(node) && node.expression?.getText(ast) === "chatInputElement") mounts.push(node);
    ts.forEachChild(node, visit);
  };
  visit(ast);
  assert.equal(mounts.length, 1);
  for (let parent = mounts[0].parent; parent; parent = parent.parent) {
    assert.ok(!ts.isConditionalExpression(parent), "composer must not live in a layout ternary");
    assert.ok(!(ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken),
      "composer must not be conditionally mounted");
  }
});

function mountChat(messages) {
  const scroll = { scrollHeight: 2000, scrollTop: 500, clientHeight: 800 };
  const sessionState = {
    messages, entryIds: messages.map((_, i) => `entry-${i}`), streamState: {},
    notices: [], extensionWidgets: [], modelThinkingLevels: {}, scrollContainerRef: { current: scroll },
    sessionIdRef: { current: "history" }, lastUserMsgRef: {}, handleFork() {},
  };
  const messageElements = [];
  const effects = [];
  let conversationHidden;
  const refs = [];
  let refCursor = 0;
  let stateCursor = 0;
  const states = [];
  let observerCallback;
  let observed;
  const trackElements = (factory) => (type, props, key) => {
    const element = factory(type, props, key);
    if (type === MessageView) messageElements.push(element);
    return element;
  };
  const modules = {
    react: {
      Fragment: jsxRuntime.Fragment,
      useMemo: (fn) => fn(),
      useCallback: (fn) => fn,
      useState(initial) {
        const index = stateCursor++;
        if (!(index in states)) states[index] = typeof initial === "function" ? initial() : initial;
        return [states[index], (update) => { states[index] = update(states[index]); }];
      },
      useRef: (initial) => refs[refCursor++] ??= { current: initial },
      useEffect: (effect) => effects.push(effect),
    },
    "react/jsx-runtime": { ...jsxRuntime, jsx: trackElements(jsxRuntime.jsx), jsxs: trackElements(jsxRuntime.jsxs) },
    "@/hooks/useKeyboardShortcuts": { registerAbortHandler() {} },
    "@/hooks/useAgentSession": { useAgentSession: (options) => {
      conversationHidden = options.conversationHidden;
      return sessionState;
    } },
    "@/hooks/useI18n": { useI18n: () => ({ t: (key, params) => params ? `${key}:${Object.values(params).join("|")}` : key }) },
    "@/hooks/useDragDrop": { useDragDrop: () => ({}) },
    "@/hooks/useIsMobile": { useIsMobile: () => false },
    "@/lib/turn-changes": turnChanges,
    "@/lib/chat-process": chatProcess,
    "@/lib/message-display": messageDisplay,
    "@/lib/chat-lazy-load": lazyLoad,
    "./ChatMinimap": { ChatMinimap: function ChatMinimap() {}, useMessageRefs: () => ({ current: [] }) },
    "./ChatInput": { ChatInput: () => null },
    "./ExtensionStatusBar": { ExtensionStatusBar: () => null },
    "./MessageView": { MessageView },
    "./DeliveryCards": { DeliveryCards },
    "./ChangedFilesCard": { ChangedFilesCard },
    "./ChatProcessGroup": { ChatProcessGroup },
    "./ChatTurnStatus": { ChatTurnStatus, ChatRunningTail, ChatTurnProblem },
  };
  const exports = {};
  runInNewContext(compiled, {
    exports, require: (id) => modules[id] ?? {},
    IntersectionObserver: class {
      constructor(callback, options) {
        observerCallback = callback;
        assert.equal(options.root, scroll);
      }
      observe(target) { observed = target; }
      disconnect() {}
    },
  });
  const sentinel = {};
  let sentinelRef;
  function render(showTrajectory = false, overrides = {}) {
    refCursor = 0;
    stateCursor = 0;
    messageElements.length = 0;
    const tree = nodes(exports.ChatWindow({ session: { id: "history", cwd: "/project" }, showTrajectory, ...overrides }));
    const loadEarlier = tree.find(({ props }) => typeof props.children === "string" && props.children.startsWith("chat.loadEarlier:"));
    sentinelRef = loadEarlier?.props.ref ?? sentinelRef;
    if (sentinelRef) sentinelRef.current = loadEarlier ? sentinel : null;
    for (const effect of effects.splice(0)) effect();
    return { tree, loadEarlier };
  }
  return {
    render, sessionState, messageElements, scroll, sentinel,
    loadEarlier: () => observerCallback([{ isIntersecting: true }]),
    getObserved: () => observed,
    isConversationHidden: () => conversationHidden,
  };
}

const assistant = (content, props) => ({ role: "assistant", content, ...props });
const text = (value) => ({ type: "text", text: value });
const commentary = { ...text("I’ll check."), textSignature: '{"v":1,"phase":"commentary"}' };
const thinking = { type: "thinking", thinking: "Raw reasoning" };
const tool = { type: "toolCall", toolCallId: "write-1", toolName: "write", input: { path: "notes.txt", content: "notes" } };
const result = { role: "toolResult", toolCallId: "write-1", content: [text("Raw tool output")] };
const image = { type: "image", source: { type: "url", url: "https://example.com/image.png" } };

test("creates only the current page of projected history and reveals older rows on scroll", () => {
  const messages = Array.from({ length: 30 }, (_, i) => [
    { role: "user", content: `question ${i}`, timestamp: i * 2 },
    assistant([tool, text(`answer ${i}`)], { timestamp: i * 2 + 1 }),
  ]).flat();
  const chat = mountChat(messages);
  const initial = chat.render();
  assert.equal(initial.loadEarlier.props.children, "chat.loadEarlier:10", "each turn contributes two displayed rows");
  assert.equal(chat.getObserved(), chat.sentinel);
  assert.equal(chat.messageElements.length, 50);
  assert.equal(chat.messageElements.some(({ props }) => props.entryId === "entry-9"), false);
  assert.equal(chat.messageElements.find(({ props }) => props.entryId === "entry-59").props.onFork, chat.sessionState.handleFork);

  chat.loadEarlier();
  chat.scroll.scrollHeight = 2700;
  const revealed = chat.render();
  assert.equal(revealed.loadEarlier, undefined);
  assert.equal(chat.scroll.scrollTop, 1200);
  assert.equal(revealed.tree.find(({ props }) => props.entryId === "entry-0").props.message.content, "question 0");
  assert.deepEqual(revealed.tree.find(({ props }) => props.entryId === "entry-1").props.message.content, [text("answer 0")]);
});

test("settled Chat keeps prose, images, user actions and notices without raw process or empty bubbles", () => {
  const user = { role: "user", content: "Write a file" };
  const steer = { role: "user", content: "Use notes.txt" };
  const command = { role: "bashExecution", command: "ls", output: "Failed", exitCode: 1 };
  const error = assistant([], { stopReason: "error", errorMessage: "Provider error" });
  const compaction = { role: "custom", customType: "compaction", display: true, content: "Context summary" };
  const hidden = { role: "custom", customType: "internal", display: false, content: "Internal extension message" };
  const messages = [user, assistant([thinking, commentary, tool, image], { timestamp: 10 }), { ...result, timestamp: 20 },
    ...[error, assistant([thinking, tool]), command, compaction, hidden, steer, assistant([text("Done")])].map((message) => ({ ...message, timestamp: 21 }))];
  const original = structuredClone(messages);
  const { render, sessionState } = mountChat(messages);
  // Keep a notice attached to the hidden toolResult's place in the timeline.
  const notice = { id: "warning", type: "warning", createdAt: 20, message: "Extension notice" };
  sessionState.notices = [notice];
  sessionState.handleEditFromHere = () => {};
  let opened;
  let workspaceTurns;
  const { tree } = render(false, {
    onTurnChangesChange: (turns) => { workspaceTurns = turns; },
    onOpenChanges: (id) => { opened = id; },
  });
  const shown = getMessages(tree);
  assert.deepEqual(shown, [user, assistant([commentary, image], { timestamp: 10 }), ...messages.slice(5, 7), ...messages.slice(8)]);
  assert.equal(tree.find(({ type }) => type === ChatTurnProblem).props.terminal, false);
  assert.deepEqual(messages, original, "projection must not mutate raw trajectory input");
  assert.equal(tree.some(({ type }) => type?.name === "ProcessDetailsGroup"), false);
  const noticeShelf = tree.find(({ props }) => props.notices?.includes(notice));
  assert.ok(noticeShelf, "notice anchored to hidden process is still rendered");
  assert.equal(tree.find(({ props }) => props.message === user).props.onEditFromHere, sessionState.handleEditFromHere);
  const changesCard = tree.find(({ type }) => type === ChangedFilesCard);
  const target = { turnId: changesCard.props.change.id, path: changesCard.props.change.files[0].path };
  changesCard.props.onOpenChanges(target);
  assert.deepEqual(opened, target);
  assert.equal(workspaceTurns[0].files[0].path, "notes.txt");
  const minimap = tree.find(({ type }) => type?.name === "ChatMinimap");
  assert.deepEqual([...minimap.props.messages], shown.filter(({ role }) => role === "user" || role === "assistant"));
  assert.ok(!tree.some(({ type, props }) => type === ChatProcessGroup && props.live));
});

test("a tool-only turn keeps the Changes action without an assistant bubble", () => {
  const user = { role: "user", content: "Write notes.txt" };
  const { render } = mountChat([user, assistant([tool]), result]);
  let opened;
  const { tree } = render(false, { onOpenChanges: (id) => { opened = id; } });
  assert.deepEqual(getMessages(tree), [user]);
  const changesCard = tree.find(({ type }) => type === ChangedFilesCard);
  const target = { turnId: changesCard.props.change.id, path: changesCard.props.change.files[0].path };
  changesCard.props.onOpenChanges(target);
  assert.deepEqual(opened, target);
  assert.equal(tree.some(({ props }) => props?.className === "tool-changes-link"), false);
});

test("a tool run becomes one classified process group before the reply it precedes", () => {
  const user = { role: "user", content: "Inspect and answer" };
  const thinking = { type: "thinking", thinking: "Check the file" };
  const read = { type: "toolCall", toolCallId: "read-1", toolName: "read", input: { path: "/project/src/app.ts" } };
  const done = assistant([{ type: "text", text: "Done" }], { stopReason: "stop", timestamp: 2000 });
  const { render } = mountChat([user, assistant([thinking, read], { timestamp: 1000 }), result, done]);
  const closed = render().tree;
  assert.equal(closed.some(({ type }) => type === ChatProcessGroup), false);
  const header = closed.find(({ type }) => type === ChatTurnStatus);
  assert.equal(header.props.open, false);
  header.props.onToggle();
  const tree = render().tree;
  const groups = tree.filter(({ type }) => type === ChatProcessGroup);
  assert.deepEqual([...new Set(groups.map(({ props }) => props.id))], ["history:undefined:turn-0:analysis:1"]);
  assert.equal(JSON.stringify(groups[0].props.steps.map(({ category, detail }) => [category, detail])),
    JSON.stringify([["analysis", undefined], ["read", "app.ts"]]));
  const answerAt = tree.findIndex(({ type, props }) => type === MessageView && props.message === done);
  const groupAt = tree.findIndex(({ type }) => type === ChatProcessGroup);
  assert.ok(groupAt >= 0 && answerAt > groupAt, "the group precedes the answer in transcript order");
  assert.equal(tree.filter(({ props }) => props.message === done)[0].props.turnTail === undefined, true);
});

test("a successful turn folds intermediate prose and earlier failures without losing either record", () => {
  const user = { role: "user", content: "Continue", timestamp: 1000 };
  const preamble = assistant([text("I’ll check the transcript."), tool], { stopReason: "toolUse" });
  const disconnected = assistant([], { stopReason: "error", errorMessage: "terminated: read ECONNRESET" });
  const answer = assistant([thinking, text("Done.")], { stopReason: "stop", timestamp: 126000 });
  const messages = [user, preamble, result, disconnected, answer];
  const { render } = mountChat(messages);
  const onOpenChanges = () => {};
  const draw = (trajectory) => render(trajectory, { onOpenChanges }).tree;
  const primary = (tree) => tree.filter(({ type }) => [MessageView, ChatTurnStatus, ChangedFilesCard].includes(type))
    .map(({ type, props }) => props.message?.content?.at(-1)?.text ?? (type === MessageView ? props.message.content : type.name));
  let tree = draw();
  assert.deepEqual(primary(tree), ["Continue", "ChatTurnStatus", "Done.", "ChangedFilesCard"]);
  assert.ok(!tree.some(({ type }) => type === ChatProcessGroup || type === ChatTurnProblem));
  const header = tree.find(({ type }) => type === ChatTurnStatus);
  assert.equal(header.props.elapsedMs, 125000);
  assert.equal(header.props.open, false);
  header.props.onToggle();
  tree = draw();
  assert.equal(getMessages(tree)[1].content[0].text, "I’ll check the transcript.");
  assert.equal(tree.find(({ type }) => type === ChatTurnProblem).props.message, disconnected.errorMessage);
  const revealedGroup = tree.find(({ type }) => type === ChatProcessGroup);
  assert.ok(revealedGroup);
  revealedGroup.props.onExpandedChange(true);
  tree.find(({ type }) => type === ChatTurnStatus).props.onToggle();
  tree = draw();
  assert.equal(tree.find(({ type }) => type === ChatTurnStatus).props.open, false);
  tree.find(({ type }) => type === ChatTurnStatus).props.onToggle();
  assert.equal(draw().find(({ type }) => type === ChatProcessGroup).props.expanded, false);
  assert.equal(draw(true).find(({ type }) => type?.name === "TrajectoryTranscript").props.messages, messages);
});

test("terminal failure and stop stay open, but an in-flight failed attempt is not a terminal alert", () => {
  const user = { role: "user", content: "Continue", timestamp: 1000 };
  const error = assistant([], { stopReason: "error", errorMessage: "Model unavailable" });
  const { render, sessionState } = mountChat([user, assistant([tool], { stopReason: "toolUse" }), error]);
  sessionState.agentRunning = true;
  sessionState.retryInfo = { attempt: 1, maxAttempts: 3 };
  let tree = render().tree;
  assert.ok(tree.some(({ type }) => type === ChatRunningTail));
  assert.ok(!tree.some(({ type }) => type === ChatTurnProblem || type === ChatTurnStatus));
  sessionState.agentRunning = false;
  sessionState.retryInfo = null;
  tree = render().tree;
  assert.equal(tree.find(({ type }) => type === ChatTurnStatus).props.outcome, "failed");
  assert.equal(tree.find(({ type }) => type === ChatTurnStatus).props.onToggle, undefined);
  assert.equal(tree.find(({ type }) => type === ChatTurnProblem).props.terminal, true);
  assert.ok(tree.some(({ type }) => type === ChatProcessGroup));
  sessionState.messages = [...sessionState.messages.slice(0, -1), assistant([thinking], { stopReason: "aborted" })];
  tree = render().tree;
  assert.equal(tree.find(({ type }) => type === ChatTurnStatus).props.outcome, "stopped");
  assert.equal(tree.find(({ type }) => type === ChatTurnStatus).props.onToggle, undefined);
  assert.ok(tree.some(({ type }) => type === ChatProcessGroup));
});

test("the fork action anchors to the failed turn's terminal entry rather than its earlier narration", () => {
  const user = { role: "user", content: "Update notes" };
  const narration = assistant([commentary, tool], { stopReason: "toolUse" });
  const error = assistant([], { stopReason: "error", errorMessage: "Provider error" });
  const { render } = mountChat([user, narration, result, error, user, assistant([text("Done")], { stopReason: "stop" })]);
  const action = render().tree.find(({ type, props }) => type === MessageView && props.entryId === "entry-1");
  assert.equal(action.props.forkEntryId, "entry-3");
  assert.ok(action.props.onFork);
});

test("a cancelled retry shows Stopped and keeps the previous error as attempt history", () => {
  const user = { role: "user", content: "Continue" };
  const error = assistant([], { stopReason: "error", errorMessage: "Model unavailable", turnWasStopped: true });
  const { render } = mountChat([user, error]);
  const { tree } = render();
  assert.equal(tree.find(({ type }) => type === ChatTurnStatus).props.outcome, "stopped");
  const attempt = tree.find(({ type }) => type === ChatTurnProblem);
  assert.equal(attempt.props.terminal, false);
  assert.equal(attempt.props.message, error.errorMessage);
});

test("turn cards precede trailing compactions but not mid-turn compactions", () => {
  const user = { role: "user", content: "Write notes" };
  const mid = { role: "custom", customType: "compaction", display: true, content: "mid" };
  const done = assistant([text("Done")], { stopReason: "stop" });
  const after = { ...mid, content: "after" };
  const again = { ...mid, content: "again" };
  for (const reply of [done, null]) {
    const messages = [user, mid, assistant([tool]), result, ...(reply ? [reply] : [])];
    const delivery = { id: "notes", afterMessageIndex: messages.length - 1, files: [] };
    const { render, sessionState } = mountChat([...messages, after, again]);
    sessionState.deliveries = [delivery];
    const { tree } = render(false, { onOpenFile() {}, onOpenChanges() {} });
    assert.deepEqual(tree.filter(({ type }) => [MessageView, ChangedFilesCard, DeliveryCards].includes(type))
      .map(({ props }) => props.message ?? props.delivery ?? "changes"),
    [user, mid, ...(reply ? [reply] : []), "changes", delivery, after, again]);
  }
});

test("settled deliveries render at their own turn tail, even when only a hidden tool result anchors the card", () => {
  const firstUser = { role: "user", content: "First report" };
  const followUp = { role: "user", content: "Follow-up report" };
  const failed = assistant([], { stopReason: "error", errorMessage: "Provider error" });
  const { render, sessionState } = mountChat([firstUser, assistant([tool]), result, followUp, failed]);
  const first = { id: "first", afterMessageIndex: 2, status: "completed", files: [{ path: "/project/report.pdf" }] };
  const second = { id: "second", afterMessageIndex: 4, status: "failed", files: [{ path: "/project/appendix.pdf" }] };
  const onOpenFile = () => {};

  assert.equal(render(false, { onOpenFile }).tree.some(({ type }) => type === DeliveryCards), false);
  sessionState.deliveries = [first, second];
  const onOpenChanges = () => {};
  sessionState.agentRunning = true;
  const running = render(false, { onOpenFile, onOpenChanges }).tree;
  assert.equal(running.filter(({ type }) => type === DeliveryCards).length, 1, "active turn waits for settlement");
  sessionState.agentRunning = false;
  const { tree } = render(false, { onOpenFile, onOpenChanges });
  assert.deepEqual(tree.filter(({ type }) => type === ChangedFilesCard || type === DeliveryCards)
    .map(({ type }) => type), [ChangedFilesCard, DeliveryCards, DeliveryCards]);
  const terminal = tree.find(({ type }) => type === ChatTurnProblem);
  assert.equal(terminal.props.terminal, true);
  assert.equal(terminal.props.message, failed.errorMessage);
  assert.deepEqual(tree.filter(({ type }) => type === MessageView || type === DeliveryCards || type === ChatTurnProblem)
    .map(({ props }) => props.message ?? props.delivery),
  [firstUser, first, followUp, failed.errorMessage, second]);
  assert.ok(tree.filter(({ type }) => type === DeliveryCards).every(({ props }) => props.sessionId === "history" && props.onOpenFile === onOpenFile));
  sessionState.bashRunning = true;
  const shell = render(false, { onOpenFile, onOpenChanges }).tree;
  assert.deepEqual(shell.filter(({ type }) => type === ChangedFilesCard || type === DeliveryCards).map(({ type }) => type),
    [ChangedFilesCard, DeliveryCards, DeliveryCards], "a separate shell command does not hide settled cards");
  sessionState.bashRunning = false;
  const trajectory = render(true, { onOpenFile }).tree;
  const hiddenChat = trajectory.find(({ props }) => props.className?.includes("chat-conversation-region"));
  assert.equal(hiddenChat.props.style.display, "none");
  assert.equal(trajectory.find(({ type }) => type?.name === "TrajectoryTranscript").props.messages, sessionState.messages);
});

test("Codex speaks before its phase arrives and keeps the preamble visible while tools run", () => {
  const user = { role: "user", content: "Update the demo", timestamp: 1000 };
  const api = "openai-codex-responses";
  const { render, sessionState } = mountChat([user]);
  sessionState.agentRunning = true;
  const opening = { ...commentary, text: "主人 Orz... 我先看看。" };
  sessionState.streamState = { isStreaming: true, streamingMessage: assistant([text("主人 Orz...")], { api }) };
  const draft = render().tree;
  assert.equal(getMessages(draft)[1].content[0].text, "主人 Orz...");
  assert.equal(draft.find(({ type }) => type === ChatRunningTail).props.startedAt, 1000);

  sessionState.streamState.streamingMessage = assistant([thinking, opening], { api });
  const running = render().tree;
  assert.deepEqual(getMessages(running)[1].content, [opening]);
  assert.equal(running.find(({ type }) => type === ChatProcessGroup).props.live.detail, undefined);
  const toolUse = assistant([opening, tool], { api, timestamp: 3000, stopReason: "toolUse" });
  sessionState.messages = [user, toolUse];
  sessionState.streamState = {};
  sessionState.agentPhase = { kind: "running_tools", tools: [{ id: "write-1", name: "write" }] };
  const tools = render().tree;
  const groups = tools.filter(({ type }) => type === ChatProcessGroup);
  assert.equal(groups.length, 1, "the narrated call is not duplicated as a settled group");
  assert.equal(groups[0].props.live.category, "write");
  assert.deepEqual(getMessages(tools)[1].content, [opening]);

  const answer = assistant([text("Demo updated.")], { api, timestamp: 8200, stopReason: "stop" });
  sessionState.messages = [user, toolUse, result, answer];
  sessionState.agentRunning = false;
  const settled = render().tree;
  const header = settled.find(({ type }) => type === ChatTurnStatus);
  assert.deepEqual(getMessages(settled), [user, answer]);
  assert.equal(header.props.elapsedMs, 7200);
  assert.equal(settled.some(({ type }) => type === ChatRunningTail), false);
  header.props.onToggle();
  assert.deepEqual(getMessages(render().tree).map(({ content }) => content), [user.content, [opening], answer.content]);
});

test("an opened live tool group stays open when the final reply arrives after narrated work", () => {
  const user = { role: "user", content: "Update the demo" };
  const { render, sessionState } = mountChat([user, assistant([commentary, tool], { stopReason: "toolUse" })]);
  sessionState.agentRunning = true;
  sessionState.agentPhase = { kind: "running_tools", tools: [{ id: "write-1", name: "write" }] };
  const liveGroup = render().tree.find(({ type }) => type === ChatProcessGroup);
  liveGroup.props.onExpandedChange(true);

  sessionState.messages = [...sessionState.messages, result, assistant([text("Done")], { stopReason: "stop" })];
  sessionState.agentRunning = false;
  const group = render().tree.find(({ type }) => type === ChatProcessGroup);
  assert.equal(group.props.id, liveGroup.props.id);
  assert.equal(group.props.expanded, true);
  assert.equal(group.props.live, undefined);
});

test("a mixed assistant message hides only the marked narration when the turn folds", () => {
  const user = { role: "user", content: "Update the demo" };
  const answer = { ...text("Demo updated."), textPhase: "final_answer" };
  const mixed = assistant([commentary, answer], { stopReason: "stop" });
  const { render } = mountChat([user, mixed]);
  const settled = render().tree;
  assert.deepEqual(getMessages(settled)[1].content, [answer]);
  settled.find(({ type }) => type === ChatTurnStatus).props.onToggle();
  assert.deepEqual(getMessages(render().tree)[1].content, [commentary, answer]);

  const narrationOnly = mountChat([user, assistant([commentary], { stopReason: "stop" })]);
  const folded = narrationOnly.render().tree;
  assert.deepEqual(getMessages(folded), [user], "narration alone is not a final reply");
  folded.find(({ type }) => type === ChatTurnStatus).props.onToggle();
  assert.deepEqual(getMessages(narrationOnly.render().tree)[1].content, [commentary]);
});

test("one process summary follows the current activity while the trajectory receives unfiltered history and stream", () => {
  const messages = [{ role: "user", content: "Do this" }, assistant([thinking, tool])];
  const { render, sessionState, isConversationHidden } = mountChat(messages);
  const readStatus = (tree, expected) => {
    const summaries = tree.filter(({ type }) => type === ChatProcessGroup);
    assert.deepEqual(summaries.map(({ props }) => props.live?.category ?? null), expected ? [expected] : summaryCategories(tree));
  };
  const summaryCategories = (tree) => tree.filter(({ props }) => props["data-chat-settled"]).map(() => null);
  sessionState.agentRunning = true;
  sessionState.agentPhase = { kind: "waiting_model" };
  const waiting = render().tree;
  assert.equal(waiting.find(({ type }) => type === ChatProcessGroup).props.live.category, "analysis");

  sessionState.agentPhase = null;
  sessionState.streamState = { isStreaming: true, streamingMessage: assistant([thinking]) };
  const reasoning = render().tree;
  assert.ok(!reasoning.some(({ type, props }) => type === MessageView && props.isStreaming), "no empty bubble for a reasoning-only stream");
  readStatus(reasoning, "analysis");

  sessionState.streamState.streamingMessage = assistant([thinking, text("Live reply"), image]);
  const writing = render().tree;
  assert.deepEqual(writing.find(({ type, props }) => type === MessageView && props.isStreaming).props.message.content, [text("Live reply"), image]);
  readStatus(writing, "analysis");

  sessionState.agentPhase = { kind: "running_tools", tools: [{ id: "slow", name: "read" }, { id: "fast", name: "write" }] };
  sessionState.pendingToolResultIds = new Set(["slow", "fast"]);
  readStatus(render().tree, "write");
  sessionState.agentPhase = { kind: "running_tools", tools: [{ id: "slow", name: "read" }] };
  readStatus(render().tree, "read");

  const findTrajectory = ({ tree }) => tree.find(({ type }) => type?.name === "TrajectoryTranscript");
  sessionState.branchRevision = 0;
  sessionState.activeLeafId = "before-run";
  const trajectory = findTrajectory(render(true));
  assert.equal(isConversationHidden(), true, "defer hook scrolling while Chat is hidden");
  assert.equal(render(true).tree.some(({ type, props }) => type === ChatProcessGroup && props.live), false);
  assert.equal(trajectory.props.messages, messages, "trajectory consumes all session messages, not the chat window");
  assert.equal(trajectory.props.streamState, sessionState.streamState);
  assert.equal(trajectory.props.runningToolCallIds, sessionState.pendingToolResultIds, "trajectory tracks calls until their results arrive");
  sessionState.activeLeafId = "after-run";
  assert.equal(findTrajectory(render(true)).key, trajectory.key, "ordinary settlement must not reset the trajectory");
  sessionState.branchRevision++;
  assert.notEqual(findTrajectory(render(true)).key, trajectory.key, "branch navigation resets trajectory state");
  assert.equal(findTrajectory(render()), undefined);
  assert.equal(isConversationHidden(), false, "resume hook scrolling when Chat returns");

  sessionState.isCompacting = true;
  assert.equal(render().tree.some(({ props }) => props["data-chat-settled"] && props.children === "chat.compacting"), false);
  sessionState.isCompacting = false;
  sessionState.agentRunning = false;
  sessionState.streamState = {};
  sessionState.bashRunning = true;
  sessionState.pendingBash = { command: "ls" };
  const runningBash = render().tree;
  assert.ok(getMessages(runningBash).some(({ role }) => role === "bashExecution"));
  assert.ok(runningBash.some(({ props }) => props.children === "chat.runningCommand"));
  sessionState.bashRunning = false;
  sessionState.pendingBash = null;
  const settled = render().tree;
  assert.ok(settled.some(({ type, props }) => type === ChatProcessGroup && props.live === undefined));
  assert.deepEqual(getMessages(settled), [messages[0]]);

  const draft = {};
  const composerInput = render(false, { draft }).tree.find(({ type }) => type?.name === "ChatInput");
  assert.equal(composerInput.props.draft, draft);
});
