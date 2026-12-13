import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { fileURLToPath } from "node:url";

// 保留 hook 状态和 ref，仅替换 React 调度与网络边界；执行真实的草稿操作链。
function createHookState({ runEffects = false } = {}) {
  const cells = [];
  const effects = [];
  let cursor = 0;
  const sameDeps = (a, b) => a && b && a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
  const memoize = (fn, deps) => {
    const index = cursor++;
    if (!sameDeps(cells[index]?.deps, deps)) cells[index] = { value: fn(), deps };
    return cells[index].value;
  };
  const useState = (initial) => {
    const index = cursor++;
    if (!(index in cells)) cells[index] = typeof initial === "function" ? initial() : initial;
    return [cells[index], (value) => {
      cells[index] = typeof value === "function" ? value(cells[index]) : value;
    }];
  };
  return {
    reset() { cursor = 0; },
    flushEffects() { for (const effect of effects.splice(0)) effect(); },
    cleanup() { for (const cell of cells) cell?.cleanup?.(); },
    react: {
      useState,
      useRef(initial) { return useState(() => ({ current: initial }))[0]; },
      useReducer(reducer, initial) {
        const [value, setValue] = useState(initial);
        return [value, (action) => setValue((state) => reducer(state, action))];
      },
      useCallback(fn, deps) { return memoize(() => fn, deps); },
      useMemo: memoize,
      useEffect(fn, deps) {
        if (!runEffects) return;
        const index = cursor++;
        const previous = cells[index];
        if (sameDeps(previous?.deps, deps)) return;
        const cell = { deps };
        cells[index] = cell;
        effects.push(() => { previous?.cleanup?.(); cell.cleanup = fn(); });
      },
    },
  };
}

test("autocomplete-created drafts preserve thinking through first send and subsequent model changes", async (t) => {
  const hooks = createHookState();
  const commands = [];
  let runtimeThinking = "high";
  let creationCount = 0;
  const apiBase = await createJiti(import.meta.url).import("../lib/api-base.ts");
  apiBase.configureApiBase({ basePath: "/v1" });
  t.after(apiBase.resetApiBase);
  const jiti = createJiti(import.meta.url, {
    alias: { "@": fileURLToPath(new URL("../", import.meta.url)) },
    virtualModules: {
      react: hooks.react,
      "@/lib/api-base": apiBase,
      "@/lib/api-fetch": { apiFetch: (path, init) => globalThis.fetch(apiBase.apiUrl(path), init) },
      "@/lib/event-stream": {
        // 事件流改成 fetch 实现后，用替身把连接交回测试里的 EventSource。
        EVENT_STREAM_CONNECTING: 0,
        EVENT_STREAM_OPEN: 1,
        EVENT_STREAM_CLOSED: 2,
        createEventStream: (url) => new globalThis.EventSource(url),
      },
      "@/lib/agent-client": {
        getDefaultAgentClient: () => ({ routes: { events: (id) => "/v1/sessions/" + id + "/events", runningEvents: () => "/v1/events", commands: (id) => "/v1/sessions/" + id + "/commands", state: (id) => "/v1/sessions/" + id + "/state" } }),
        async sendAgentCommand(_sid, command) {
          commands.push(command);
          // SDK setModel() 会重新应用保存的默认推理档位。
          if (command.type === "set_model") runtimeThinking = "high";
          if (command.type === "set_thinking_level") runtimeThinking = command.level;
          if (command.type === "prompt") assert.equal(runtimeThinking, "medium");
          return command.type === "get_commands" ? { commands: [] } : null;
        },
      },
    },
  });
  const { useAgentSession: runSessionHook } = await jiti.import("./useAgentSession.ts");
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "/v1/sessions");
    const body = JSON.parse(options.body);
    assert.equal(body.thinkingLevel, "medium");
    assert.equal(body.modelId, "first-model");
    assert.equal("toolPreset" in body, false);
    assert.equal("toolNames" in body, false);
    runtimeThinking = body.thinkingLevel;
    creationCount++;
    assert.equal(body.cwd, process.cwd());
    return Response.json({ sessionId: "draft-session", cwd: body.cwd });
  });
  class EventSourceStub {
    static OPEN = 1;
    readyState = 1;
    constructor() {
      queueMicrotask(() => this.onmessage({ data: JSON.stringify({ type: "connected" }) }));
    }
    close() {}
  }
  const previousEventSource = globalThis.EventSource;
  globalThis.EventSource = EventSourceStub;
  t.after(() => {
    if (previousEventSource === undefined) delete globalThis.EventSource;
    else globalThis.EventSource = previousEventSource;
  });
  const renderDraft = () => {
    hooks.reset();
    return runSessionHook({ session: null, newSessionCwd: process.cwd(), isCurrentChat: () => true });
  };

  let draft = renderDraft();
  await draft.handleModelChange("provider", "first-model");
  draft = renderDraft();
  await draft.loadSlashCommands();
  draft = renderDraft();
  assert.equal(await draft.handleSend("Hello"), "accepted");
  assert.equal(runtimeThinking, "medium");
  assert.equal(creationCount, 1);
  assert.deepEqual(commands.map((command) => command.type), ["get_commands", "set_model", "set_thinking_level", "prompt"]);

  // 换模型后仍须重新应用草稿选择，不能被 SDK 的 high 默认值覆盖。
  await draft.handleModelChange("provider", "second-model");
  assert.equal(runtimeThinking, "medium");
  assert.deepEqual(commands.slice(-2).map((command) => command.type), ["set_model", "set_thinking_level"]);
});

test("all send paths carry skill parts without treating tagged input as a shell command", async (t) => {
  const hooks = createHookState();
  const commands = [];
  const jiti = createJiti(import.meta.url, {
    moduleCache: false,
    alias: { "@": fileURLToPath(new URL("../", import.meta.url)) },
    virtualModules: {
      react: hooks.react,
      "@/lib/event-stream": {
        // 事件流改成 fetch 实现后，用替身把连接交回测试里的 EventSource。
        EVENT_STREAM_CONNECTING: 0,
        EVENT_STREAM_OPEN: 1,
        EVENT_STREAM_CLOSED: 2,
        createEventStream: (url) => new globalThis.EventSource(url),
      },
      "@/lib/agent-client": {
        getDefaultAgentClient: () => ({ routes: { events: (id) => "/v1/sessions/" + id + "/events", runningEvents: () => "/v1/events", commands: (id) => "/v1/sessions/" + id + "/commands", state: (id) => "/v1/sessions/" + id + "/state" } }),
        async sendAgentCommand(_sid, command) { commands.push(command); return null; },
      },
    },
  });
  const { useAgentSession } = await jiti.import("./useAgentSession.ts");
  const previousEventSource = globalThis.EventSource;
  globalThis.EventSource = class {
    static OPEN = 1;
    readyState = 1;
    constructor() {
      queueMicrotask(() => this.onmessage({ data: JSON.stringify({ type: "connected" }) }));
    }
    close() {}
  };
  t.after(() => {
    if (previousEventSource === undefined) delete globalThis.EventSource;
    else globalThis.EventSource = previousEventSource;
  });
  const hook = useAgentSession({ session: { id: "skill-session", cwd: process.cwd() }, isCurrentChat: () => true });
  const parts = [{ type: "text", text: "! note " }, { type: "skill", name: "design" }];
  const message = "! note /skill:design";
  await hook.handleSteer(message, undefined, parts);
  await hook.handleFollowUp(message, undefined, parts);
  await hook.handlePromptWithStreamingBehavior(message, "followUp", undefined, parts);
  assert.equal(await hook.handleSend(message, undefined, parts), "accepted");
  assert.deepEqual(commands.map((command) => command.type), ["steer", "follow_up", "prompt", "prompt"]);
  for (const command of commands) {
    assert.deepEqual(command.parts, parts);
    assert.equal(command.message, message);
  }
});

async function mountExistingSession(t, { apiFetch, sendAgentCommand, streamFailure, runEffects = true, virtualModules = {} }) {
  const hooks = createHookState({ runEffects });
  const streams = [];
  const jiti = createJiti(import.meta.url, {
    moduleCache: false,
    alias: { "@": fileURLToPath(new URL("../", import.meta.url)) },
    virtualModules: {
      react: hooks.react,
      "@/lib/api-base": { apiUrl: (path) => path },
      "@/lib/api-fetch": { apiFetch },
      "@/lib/event-stream": {
        EVENT_STREAM_OPEN: 1,
        EVENT_STREAM_CLOSED: 2,
        createEventStream(url) {
          const stream = {
            readyState: 1,
            close() { this.readyState = 2; },
            emit(event) { this.onmessage({ data: JSON.stringify(event) }); },
          };
          streams.push(stream);
          queueMicrotask(() => {
            const status = streamFailure?.(url);
            if (status) {
              stream.readyState = 2;
              stream.onerror({ status });
            } else {
              stream.emit({ type: "connected", isStreaming: false });
            }
          });
          return stream;
        },
      },
      "@/lib/agent-client": {
        getDefaultAgentClient: () => ({ routes: { events: (id) => `/sessions/${id}/events` } }),
        sendAgentCommand,
      },
      ...virtualModules,
    },
  });
  const { useAgentSession: runSessionHook } = await jiti.import("./useAgentSession.ts");
  const session = { id: "existing-session", cwd: process.cwd() };
  const render = (options) => {
    hooks.reset();
    const result = runSessionHook({ session, newSessionCwd: null, isCurrentChat: () => true, ...options });
    hooks.flushEffects();
    return result;
  };
  t.after(() => hooks.cleanup());
  return { render, streams, cleanup: hooks.cleanup };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

function stubRecoveryEvents(t) {
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  globalThis.window = new EventTarget();
  globalThis.document = new EventTarget();
  t.after(() => {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  });
}

for (const confirmation of ["event", "state recovery"]) {
  test(`a draft promotes once after Pi saves it (${confirmation})`, async (t) => {
    const promoted = [];
    const onSessionCreated = (info) => promoted.push(info);
    const opts = { session: null, onSessionCreated };
    let sessionFile = "";
    const { render, streams } = await mountExistingSession(t, {
      async apiFetch(url, init) {
        if (url === "/agent/new") {
          assert.equal(JSON.parse(init.body).cwd, undefined);
          return Response.json({ sessionId: "draft", cwd: "/service-default" });
        }
        if (url === "/agent/draft") return Response.json({ running: true, state: { isStreaming: true, sessionFile } });
        assert.match(url, /^\/models/);
        return Response.json({ models: [] });
      },
      async sendAgentCommand() { return null; },
    });
    stubRecoveryEvents(t);
    assert.equal(await render(opts).handleSend("first prompt"), "accepted");
    render(opts);
    const stream = streams[0];
    stream.emit({ type: "message_end", message: { role: "user", content: "first prompt", timestamp: 1 } });
    assert.deepEqual(promoted, [], "neither accepting the command nor message_end proves it was saved");
    sessionFile = "/sessions/draft.jsonl";
    if (confirmation === "state recovery") {
      window.dispatchEvent(new Event("online"));
      await settle();
    } else {
      stream.emit({ type: "session_saved" });
    }
    stream.emit({ type: "session_saved" });
    assert.deepEqual(promoted, [{ id: "draft", cwd: "/service-default" }]);
    assert.equal(render(opts).agentRunning, true);
  });
}

test("chat stats read the saved title instead of the navigation payload", async (t) => {
  const session = { id: "existing-session", cwd: process.cwd(), name: "Stale sidebar title" };
  const { render, streams } = await mountExistingSession(t, {
    async apiFetch(url) {
      if (url.endsWith("/state")) return Response.json({ running: true, state: { isStreaming: true } });
      if (url.startsWith("/sessions/existing-session?")) {
        return Response.json({
          filePath: "/sessions/existing.jsonl",
          info: { name: "Saved title" },
          context: { messages: [{ role: "user", content: "hello" }], entryIds: [] },
        });
      }
      return Response.json({ models: [] });
    },
    async sendAgentCommand() { return null; },
  });
  stubRecoveryEvents(t);
  render({ session });
  await settle();
  assert.equal(render({ session }).sessionStats.sessionName, "Saved title");
  streams[0].emit({ type: "session_info_changed", name: "Rename from Pi" });
  assert.equal(render({ session }).sessionStats.sessionName, "Rename from Pi");
});

for (const path of ["prompt", "bash"]) {
  test(`an expired \`${path}\` draft is forgotten so the next send starts a fresh session`, async (t) => {
    const { AgentProtocolError } = await createJiti(import.meta.url).import("../lib/agent/protocol/validate.ts");
    const opts = { session: null };
    const created = t.mock.fn();
    let commands = 0;
    const { render, streams } = await mountExistingSession(t, {
      runEffects: false,
      async apiFetch(url) {
        if (url === "/agent/new") {
          created();
          return Response.json({ sessionId: `draft-${created.mock.callCount()}`, cwd: process.cwd() });
        }
        assert.match(url, /^\/sessions\/draft-\d\?/);
        return new Response(null, { status: 404 });
      },
      async sendAgentCommand() {
        commands += 1;
        if (commands === 1) throw new AgentProtocolError("session_not_found", "Session not found");
        return path === "bash" ? { output: "retried", exitCode: 0 } : null;
      },
    });
    const first = await render(opts).handleSend(path === "bash" ? "!!printf retried" : "first prompt");
    assert.equal(first, "rejected");
    assert.match(render(opts).notices.at(-1)?.message, /draft expired/);
    assert.equal(render(opts).messages.length, 0);

    const prompt = path === "bash" ? "!!printf retried" : "first prompt";
    assert.equal(await render(opts).handleSend(prompt), "accepted");
    assert.equal(created.mock.callCount(), 2, "the expired runtime must not be reused");
    // prompt 会先连事件流；纯 shell 草稿不发事件流。
    assert.equal(streams.length, path === "prompt" ? 2 : 0);
    assert.equal(render(opts).messages.length, 1);
  });
}

for (const status of [404, 403]) {
  test(`a draft event stream HTTP ${status} ${status === 404 ? "clears" : "keeps"} the old session ID`, async (t) => {
    const created = t.mock.fn();
    const sendAgentCommand = t.mock.fn(async (_id, command) =>
      command.type === "bash" ? { output: "local", exitCode: 0 } : null);
    let streamStatus = status;
    const { render, streams } = await mountExistingSession(t, {
      runEffects: false,
      async apiFetch(url) {
        assert.equal(url, "/agent/new");
        created();
        return Response.json({ sessionId: `draft-${created.mock.callCount()}`, cwd: process.cwd() });
      },
      streamFailure(url) {
        if (streamStatus === undefined) return;
        assert.equal(url, "/sessions/draft-1/events");
        const result = streamStatus;
        streamStatus = undefined;
        return result;
      },
      sendAgentCommand,
    });
    const opts = { session: null };
    assert.equal(await render(opts).handleSend("!!printf local"), "accepted");
    assert.equal(await render(opts).handleSend("hello"), "rejected");
    assert.equal(sendAgentCommand.mock.callCount(), 1, "failed SSE never posts the prompt");
    assert.equal(streams[0].readyState, 2);
    assert.match(render(opts).notices.at(-1)?.message, status === 404 ? /draft expired/ : /Failed to connect/);
    assert.deepEqual(render(opts).messages.map(({ role, output }) => [role, output]), [["bashExecution", "local"]]);

    assert.equal(await render(opts).handleSend("hello"), "accepted");
    const nextId = status === 404 ? 2 : 1;
    assert.equal(created.mock.callCount(), nextId);
    assert.deepEqual(sendAgentCommand.mock.calls.map(({ arguments: [id, command] }) => [id, command.type]), [
      ["draft-1", "bash"], [`draft-${nextId}`, "prompt"],
    ]);
  });
}

for (const input of ["hello", "!!printf stale"]) {
  test(`switching chats while creating a draft never dispatches ${input}`, async (t) => {
    const creation = Promise.withResolvers();
    const apiFetch = t.mock.fn(() => creation.promise);
    const sendAgentCommand = t.mock.fn();
    const { render, streams } = await mountExistingSession(t, { runEffects: false, apiFetch, sendAgentCommand });
    let current = true;
    const send = render({ session: null, isCurrentChat: () => current }).handleSend(input);
    await settle();
    assert.equal(apiFetch.mock.callCount(), 1);
    assert.equal(apiFetch.mock.calls[0].arguments[0], "/agent/new");
    current = false;
    creation.resolve(Response.json({ sessionId: "discarded", cwd: "/service-default" }));
    assert.equal(await send, "rejected");
    assert.equal(sendAgentCommand.mock.callCount(), 0);
    assert.equal(streams.length, 0);
  });
}

test("switching chats during event stream setup never posts the old prompt", async (t) => {
  const sendAgentCommand = t.mock.fn();
  let current = true;
  const { render, streams } = await mountExistingSession(t, {
    runEffects: false,
    apiFetch: async () => Response.json({ sessionId: "draft", cwd: "/default" }),
    streamFailure() { current = false; },
    sendAgentCommand,
  });
  const accepted = await render({ session: null, isCurrentChat: () => current }).handleSend("old prompt");
  assert.equal(accepted, "rejected");
  assert.equal(streams.length, 1);
  assert.equal(sendAgentCommand.mock.callCount(), 0);
});

for (const outcome of ["nonzero", "disconnected"]) {
  test(`Bash hands off at dispatch and is never replayed after a ${outcome} result`, async (t) => {
    const response = Promise.withResolvers();
    const sendAgentCommand = t.mock.fn(() => response.promise);
    t.mock.method(console, "error", () => {});
    const { render } = await mountExistingSession(t, {
      runEffects: false,
      apiFetch: async () => Response.json({ sessionId: "draft", cwd: "/default" }),
      sendAgentCommand,
    });
    const opts = { session: null };
    const take = t.mock.fn(() => true);
    const sending = render(opts).handleSend("!npm test", undefined, undefined, take);
    await settle();
    assert.equal(take.mock.callCount(), 1);
    assert.equal(render(opts).bashRunning, true);
    assert.equal(sendAgentCommand.mock.callCount(), 1);
    if (outcome === "nonzero") {
      response.resolve({ output: "failed test", exitCode: 1 });
      assert.equal(await sending, "accepted");
      assert.equal(render(opts).messages[0].exitCode, 1);
    } else {
      response.reject(new Error("connection lost"));
      assert.equal(await sending, "unknown");
      assert.match(render(opts).notices.at(-1).message, /outcome is unknown/);
    }
    assert.equal(sendAgentCommand.mock.callCount(), 1);
  });
}

test("a shell-only draft renders its result without history reads or URL promotion", async (t) => {
  const onSessionCreated = t.mock.fn();
  const opts = { session: null, onSessionCreated };
  const created = t.mock.fn();
  const { render } = await mountExistingSession(t, {
    runEffects: false,
    async apiFetch(url) {
      assert.equal(url, "/agent/new");
      created();
      return Response.json({ sessionId: "draft", cwd: process.cwd() });
    },
    async sendAgentCommand(id, command) {
      assert.equal(id, "draft");
      assert.deepEqual(command, { type: "bash", command: "printf local", excludeFromContext: true });
      return { output: "local", exitCode: 0 };
    },
  });
  assert.equal(await render(opts).handleSend("!!printf local"), "accepted");
  const [shell] = render(opts).messages;
  assert.equal(shell.role, "bashExecution");
  assert.equal(shell.output, "local");
  assert.equal(shell.excludeFromContext, true);
  assert.equal(created.mock.callCount(), 1);
  assert.equal(onSessionCreated.mock.callCount(), 0);
});

test("a successful extension command without a transcript removes only its unconfirmed bubble", async (t) => {
  const opts = { session: null };
  const { render, streams } = await mountExistingSession(t, {
    runEffects: false,
    async apiFetch(url) {
      if (url === "/agent/new") return Response.json({ sessionId: "draft", cwd: "/default" });
      assert.match(url, /^\/sessions\/draft\?/);
      return new Response(null, { status: 404 });
    },
    async sendAgentCommand(_id, command) {
      return command.type === "bash" ? { output: "local", exitCode: 0 } : null;
    },
  });
  assert.equal(await render(opts).handleSend("!!printf local"), "accepted");
  assert.equal(await render(opts).handleSend("/extension-command"), "accepted");
  streams[0].emit({ type: "prompt_done" });
  await settle();
  assert.deepEqual(render(opts).messages.map(({ role, output }) => [role, output]), [["bashExecution", "local"]]);
  assert.equal(render(opts).agentRunning, false);
});

test("failed preflight does not promote a draft and a retry reuses it", async (t) => {
  const onSessionCreated = t.mock.fn();
  const opts = { session: null, onSessionCreated };
  const created = t.mock.fn();
  const preflight = Promise.withResolvers();
  let reject = true;
  const { render } = await mountExistingSession(t, {
    runEffects: false,
    async apiFetch(url) {
      if (url === "/agent/new") {
        created();
        return Response.json({ sessionId: "draft", cwd: process.cwd() });
      }
      assert.match(url, /^\/sessions\/draft\?/);
      return new Response(null, { status: 404 });
    },
    async sendAgentCommand() { return reject ? preflight.promise : null; },
  });
  const take = t.mock.fn(() => true);
  const sending = render(opts).handleSend("needs credentials", undefined, undefined, take);
  await settle();
  assert.equal(take.mock.callCount(), 1);
  preflight.reject(Object.assign(new Error("Missing API key"), { code: "invalid_argument" }));
  assert.equal(await sending, "rejected");
  reject = false;
  assert.deepEqual(render(opts).messages, []);
  assert.equal(render(opts).notices.at(-1)?.message, "Missing API key");
  assert.equal(onSessionCreated.mock.callCount(), 0);
  assert.equal(await render(opts).handleSend("retry"), "accepted");
  assert.equal(created.mock.callCount(), 1);
});

test("sending from Trajectory defers the scroll until Chat has layout and only scrolls once", async (t) => {
  const historyMessage = { role: "user", content: "history", timestamp: 1 };
  const { render } = await mountExistingSession(t, {
    async apiFetch(url) {
      if (url.startsWith("/sessions/existing-session?")) {
        return Response.json({ leafId: null, context: { messages: [historyMessage], entryIds: [] } });
      }
      return Response.json(url.endsWith("/state") ? { state: {} } : { models: [] });
    },
    async sendAgentCommand() { return null; },
  });
  stubRecoveryEvents(t);
  let hasLayout = true;
  const scrollTo = t.mock.fn();
  const scrollIntoView = t.mock.fn();
  let hook = render();
  hook.scrollContainerRef.current = {
    getClientRects: () => hasLayout ? [{}] : [],
    getBoundingClientRect: () => ({ top: 20 }),
    scrollTop: 40,
    scrollTo,
  };
  hook.lastUserMsgRef.current = { getBoundingClientRect: () => ({ top: 100 }) };
  hook.messagesEndRef.current = { scrollIntoView };
  await settle();
  render();
  assert.deepEqual(scrollIntoView.mock.calls.map(({ arguments: args }) => args), [[{ behavior: "instant" }]]);

  hook = render({ conversationHidden: true });
  assert.equal(await hook.handleSend("sent from Trajectory"), "accepted");
  hook = render({ conversationHidden: true });
  assert.equal(hook.pendingScrollToUserRef.current, true);
  assert.equal(scrollTo.mock.callCount(), 0);

  hasLayout = false;
  hook = render({ conversationHidden: false });
  assert.equal(hook.pendingScrollToUserRef.current, true);
  assert.equal(scrollTo.mock.callCount(), 0);

  render({ conversationHidden: true });
  hasLayout = true;
  hook = render({ conversationHidden: false });
  assert.equal(hook.pendingScrollToUserRef.current, false);
  assert.deepEqual(scrollTo.mock.calls.map(({ arguments: args }) => args), [[{ top: 104, behavior: "smooth" }]]);
  render({ conversationHidden: true });
  render({ conversationHidden: false });
  assert.equal(scrollTo.mock.callCount(), 1);
  assert.equal(scrollIntoView.mock.callCount(), 1);
});

test("parallel tool calls stay running in Trajectory until their result messages arrive", async (t) => {
  const { buildTrajectory } = await createJiti(import.meta.url).import("../lib/trajectory.ts");
  const history = [{ role: "assistant", content: [{ type: "toolCall", toolCallId: "historical", toolName: "read", input: {} }] }];
  const { render, streams } = await mountExistingSession(t, {
    async apiFetch(url) {
      if (url.startsWith("/sessions/existing-session?")) {
        return Response.json({ leafId: "historical", context: { messages: history, entryIds: ["historical"] } });
      }
      return Response.json(url === "/models" ? { models: {} } : { state: {} });
    },
    async sendAgentCommand() { return null; },
  });
  stubRecoveryEvents(t);
  render();
  await settle();
  assert.equal(await render().handleSend("run both tools"), "accepted");
  const emit = (type, payload) => streams[0].emit({ type, ...payload });
  const call = (id) => ({ type: "toolCall", id, name: "read", arguments: {} });
  const execution = (id) => ({ toolCallId: id, toolName: "read" });
  const result = (id) => ({ role: "toolResult", ...execution(id), content: [{ type: "text", text: id }], isError: false });
  const statuses = ({ messages, entryIds, streamState, pendingToolResultIds }) => buildTrajectory({
    messages, entryIds, streamState, runningToolCallIds: pendingToolResultIds,
  }).flatMap((turn) => turn.rows.flatMap((row) => row.children?.map((child) => child.status) ?? []));

  emit("agent_start");
  emit("message_end", { message: { role: "assistant", content: [call("slow"), call("fast")] } });
  emit("tool_execution_start", execution("slow"));
  emit("tool_execution_start", execution("fast"));
  emit("tool_execution_end", execution("fast"));
  let hook = render();
  assert.deepEqual(hook.agentPhase, { kind: "running_tools", tools: [{ id: "slow", name: "read" }] });
  assert.deepEqual(statuses(hook), ["missing", "running", "running"]);

  emit("tool_execution_end", execution("slow"));
  emit("message_start", { message: result("slow") });
  assert.deepEqual(statuses(render()), ["missing", "running", "running"]);
  emit("message_end", { message: result("slow") });
  hook = render();
  assert.deepEqual(hook.agentPhase, { kind: "waiting_model" });
  assert.deepEqual(statuses(hook), ["missing", "success", "running"]);
  assert.deepEqual([...hook.pendingToolResultIds], ["fast"]);
  emit("message_start", { message: result("fast") });
  emit("message_end", { message: result("fast") });
  assert.deepEqual(statuses(render()), ["missing", "success", "success"]);

  emit("message_end", { message: { role: "assistant", content: [call("unsettled")] } });
  emit("tool_execution_end", execution("unsettled")); // 已接入的流可能漏掉 start。
  assert.deepEqual(statuses(render()), ["missing", "success", "success", "running"]);
  emit("agent_end");
  assert.equal(render().agentRunning, true, "an attempt can end before Pi decides whether to retry");
  emit("agent_settled");
  emit("tool_execution_end", execution("unsettled")); // 已结束的运行不接受积压事件。
  await settle();
  assert.equal(render().agentRunning, false);
  assert.deepEqual(statuses(render()), ["missing"]);
});

test("local /compact silently refreshes history and usage once even with SSE", async (t) => {
  const transcript = Promise.withResolvers();
  let refreshing = false;
  let reads = 0;
  const { render, streams } = await mountExistingSession(t, {
    async apiFetch(url) {
      if (url.endsWith("/state")) return Response.json({
        running: !refreshing, state: { isStreaming: !refreshing, contextUsage: { percent: refreshing ? 30 : 85 } },
      });
      if (url === "/models") return Response.json({ models: [] });
      if (refreshing) {
        reads++;
        return transcript.promise;
      }
      return Response.json({ context: { messages: [] } });
    },
    async sendAgentCommand(_sid, command) {
      if (command.type !== "compact") return null;
      streams[0].emit({ type: "compaction_start" });
      streams[0].emit({ type: "compaction_end", reason: "manual" });
      return { tokensBefore: 850, estimatedTokensAfter: 300 };
    },
  });
  stubRecoveryEvents(t);
  render();
  await settle();
  streams[0].emit({ type: "prompt_done" });
  await settle();
  assert.equal(render().loading, false);
  refreshing = true;
  const pending = render().handleBuiltinSlashCommand("/compact", () => true);
  await settle();
  assert.equal(render().loading, false);
  assert.equal(render().isCompacting, true);
  assert.equal(reads, 1);
  const summary = { role: "custom", customType: "compaction", display: true, content: "summary" };
  transcript.resolve(Response.json({ context: { messages: [summary] } }));
  await pending;
  const hook = render();
  assert.deepEqual(hook.messages, [summary]);
  assert.equal(hook.contextUsage.percent, 30);
  assert.equal(hook.isCompacting, false);
  assert.equal(hook.compactResult.tokensBefore, 850);
  assert.deepEqual(hook.notices, []);
});

for (const completion of ["SSE", "polling"]) {
  test(`mounted manual compaction recovers via ${completion} without a prompt run`, async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    let isCompacting = true;
    const requests = [];
    const legacyTree = [{ entry: { id: "leaf", type: "message", message: { role: "assistant", content: [{ type: "text", text: "legacy" }] } }, children: [] }];
    const transcript = Promise.withResolvers();
    const liveState = Promise.withResolvers();
    const { render, streams } = await mountExistingSession(t, {
      async apiFetch(url) {
        const path = url.split("?")[0];
        requests.push(path);
        if (path.endsWith("/state") && !isCompacting) return liveState.promise;
        if (path.endsWith("/state") || path === "/agent/existing-session") {
          return Response.json({ running: true, state: { isCompacting, isStreaming: false, isPromptRunning: false, contextUsage: { percent: isCompacting ? 85 : 30 } } });
        }
        if (path === "/sessions/existing-session") {
          assert.equal(new URLSearchParams(url.split("?")[1]).get("tree"), "preview");
          if (!isCompacting) return transcript.promise;
          return Response.json({ tree: legacyTree, leafId: "leaf", context: { messages: [], entryIds: [] } });
        }
        assert.equal(path, "/models");
        return Response.json({ models: [] });
      },
      async sendAgentCommand() { return null; },
    });
    stubRecoveryEvents(t);
    render();
    await settle();
    let hook = render();
    assert.deepEqual(hook.data.tree, legacyTree);
    assert.equal(hook.isCompacting, true);
    assert.equal(hook.agentRunning, false);
    assert.equal(streams.length, 1);
    assert.equal(await hook.handleSend("blocked"), "rejected");

    if (completion === "polling") {
      const stream = streams[0];
      stream.close();
      stream.onerror();
      t.mock.timers.tick(15_000);
      await settle();
      assert.equal(render().isCompacting, true);
    }
    isCompacting = false;
    if (completion === "SSE") streams[0].emit({ type: "compaction_end", reason: "manual" });
    else t.mock.timers.tick(15_000);
    await settle();
    hook = render();
    assert.equal(hook.isCompacting, true);
    assert.equal(await hook.handleSend("blocked during transcript reload"), "rejected");
    window.dispatchEvent(new Event("online"));
    if (completion === "SSE") streams[0].emit({ type: "compaction_end", reason: "manual" });
    await settle();
    assert.equal(requests.filter((path) => path === "/sessions/existing-session").length, 2);

    const compactedMessage = { role: "user", content: "persisted", timestamp: 1 };
    transcript.resolve(Response.json({ leafId: null, context: { messages: [compactedMessage], entryIds: [] } }));
    await settle();
    hook = render();
    assert.deepEqual(hook.messages, [compactedMessage]);
    assert.equal(await hook.handleSend("blocked during state reload"), "rejected");
    liveState.resolve(Response.json({ running: true, state: { isCompacting: false, contextUsage: { percent: 30 } } }));
    await settle();
    hook = render();
    assert.equal(hook.isCompacting, false);
    assert.equal(hook.contextUsage.percent, 30);
    assert.equal(await hook.handleSend("usable again"), "accepted");
    assert.deepEqual(render().messages.map(({ content }) => content), ["persisted", "usable again"]);
    assert.equal(requests.filter((path) => path === "/agent/existing-session").length, completion === "polling" ? 2 : 0);
  });
}

for (const supersededBy of ["cleanup", "new prompt"]) {
  test(`late mount state cannot open a stream after ${supersededBy}`, async (t) => {
    const liveState = Promise.withResolvers();
    const commands = [];
    let stateRequested = false;
    const { render, streams, cleanup } = await mountExistingSession(t, {
      async apiFetch(url) {
        if (url.endsWith("/state")) {
          stateRequested = true;
          return liveState.promise;
        }
        if (url.startsWith("/sessions/existing-session?")) {
          return Response.json({ leafId: null, context: { messages: [], entryIds: [] } });
        }
        return Response.json({ models: [] });
      },
      async sendAgentCommand(_sid, command) { commands.push(command.type); return null; },
    });
    stubRecoveryEvents(t);
    render();
    await settle();
    assert.equal(stateRequested, true);

    if (supersededBy === "cleanup") cleanup();
    else assert.equal(await render().handleSend("new prompt"), "accepted");
    liveState.resolve(Response.json({ running: true, state: { isCompacting: true, isStreaming: false, isPromptRunning: false } }));
    await settle();

    if (supersededBy === "cleanup") {
      assert.equal(streams.length, 0);
      assert.deepEqual(commands, []);
    } else {
      assert.equal(streams.length, 1);
      assert.equal(streams[0].readyState, 1);
      assert.deepEqual(commands, ["prompt"]);
      const hook = render();
      assert.equal(hook.isCompacting, false);
      assert.deepEqual(hook.messages.map(({ content }) => content), ["new prompt"]);
    }
  });
}

test("settlement refreshes persisted deliveries once alongside the messages they anchor", async (t) => {
  const snapshot = Promise.withResolvers();
  const messages = [{ role: "user", content: "Make a report" }, { role: "toolResult", toolCallId: "present", content: [] }];
  const delivery = { id: "turn-tail", afterMessageIndex: 1, status: "completed", files: [{ path: "/workspace/report.pdf" }] };
  let historyReads = 0;
  const { render, streams } = await mountExistingSession(t, {
    runEffects: false,
    async apiFetch(url) {
      if (url === "/sessions/existing-session/state") return Response.json({ running: false });
      assert.match(url, /^\/sessions\/existing-session\?/);
      historyReads++;
      return snapshot.promise;
    },
    async sendAgentCommand() { return null; },
  });
  assert.equal(await render().handleSend("Make a report"), "accepted");
  streams[0].emit({ type: "agent_end" });
  assert.equal(historyReads, 0);
  assert.equal(render().deliveries, undefined);
  streams[0].emit({ type: "agent_settled" });
  streams[0].emit({ type: "prompt_done" });
  assert.equal(historyReads, 1);
  assert.equal(render().isSettlingPrompt, true);
  assert.equal(await render().handleSend("new prompt"), "rejected");
  assert.equal(await render().handleFollowUp("late follow-up"), "rejected");
  snapshot.resolve(Response.json({ leafId: "settled", context: { messages, entryIds: ["user", "present"], deliveries: [delivery] } }));
  await settle();
  assert.deepEqual(render().messages, messages);
  assert.deepEqual(render().deliveries, [delivery]);
  assert.equal(render().agentRunning, false);
});

test("the settlement snapshot wins over a slower automatic compaction snapshot", async (t) => {
  const compaction = Promise.withResolvers();
  const messages = [{ role: "user", content: "first prompt" }];
  const deliveries = [{ id: "delivery", afterMessageIndex: 0, status: "completed", files: [{ path: "/work/out.txt" }] }];
  let historyReads = 0;
  const { render, streams } = await mountExistingSession(t, {
    runEffects: false,
    async apiFetch(url) {
      if (url.endsWith("/state")) return Response.json({ running: false });
      if (++historyReads === 1) return compaction.promise;
      return Response.json({ leafId: "settled", context: { messages, entryIds: ["first"], deliveries } });
    },
    async sendAgentCommand() { return null; },
  });
  await render().handleSend("first prompt");
  streams[0].emit({ type: "compaction_end", reason: "auto" });
  streams[0].emit({ type: "agent_settled" });
  await settle();
  assert.deepEqual(render().deliveries, deliveries);
  compaction.resolve(Response.json({ leafId: "older", context: { messages, entryIds: ["first"] } }));
  await settle();
  assert.deepEqual(render().deliveries, deliveries);
});

test("a deferred extension run accepts new events before the previous settlement reload completes", async (t) => {
  const previous = Promise.withResolvers();
  const { render, streams } = await mountExistingSession(t, {
    runEffects: false,
    async apiFetch() { return previous.promise; },
    async sendAgentCommand() { return null; },
  });
  await render().handleSend("first prompt");
  const stream = streams[0];
  stream.emit({ type: "agent_settled" });
  assert.equal(render().isSettlingPrompt, true);
  stream.emit({ type: "agent_start" });
  const deferred = { role: "user", content: "deferred by an extension" };
  stream.emit({ type: "message_end", message: { role: "user", content: "first prompt" } });
  stream.emit({ type: "message_end", message: deferred });
  previous.resolve(Response.json({ leafId: "old", context: { messages: [], entryIds: [] } }));
  await settle();
  assert.equal(render().isSettlingPrompt, false);
  assert.equal(render().agentRunning, true);
  assert.deepEqual(render().messages.at(-1), deferred);
});

test("initial idle state is observed before loading the persisted delivery tail", async (t) => {
  const liveState = Promise.withResolvers();
  const requests = [];
  const deliveries = [{ id: "delivery", afterMessageIndex: 0, status: "completed", files: [{ path: "/work/out.txt" }] }];
  const { render, streams } = await mountExistingSession(t, {
    async apiFetch(url) {
      if (url.endsWith("/state")) { requests.push("state"); return liveState.promise; }
      if (url.startsWith("/sessions/existing-session?")) {
        requests.push("history");
        return Response.json({ leafId: "settled", context: { messages: [], entryIds: [], deliveries } });
      }
      return Response.json({ models: [] });
    },
    async sendAgentCommand() { return null; },
  });
  render();
  await settle();
  assert.deepEqual(requests, ["state"]);
  liveState.resolve(Response.json({ running: false }));
  await settle();
  assert.deepEqual(requests, ["state", "history"]);
  assert.deepEqual(render().deliveries, deliveries);
  assert.equal(streams.length, 0);
});

test("a compaction event reload cannot overwrite a newer prompt on another stream", async (t) => {
  const transcript = Promise.withResolvers();
  const storedMessage = { role: "user", content: "first prompt", timestamp: 1 };
  let reloadingCompaction = false;
  const { render, streams } = await mountExistingSession(t, {
    runEffects: false,
    async apiFetch(url) {
      if (url === "/sessions/existing-session/state") return Response.json({ running: false });
      assert.match(url, /^\/sessions\/existing-session\?/);
      if (reloadingCompaction) return transcript.promise;
      return Response.json({ leafId: null, context: { messages: [storedMessage], entryIds: [] } });
    },
    async sendAgentCommand() { return null; },
  });
  assert.equal(await render().handleSend("first prompt"), "accepted");
  streams[0].emit({ type: "prompt_done" });
  await settle();
  assert.equal(render().agentRunning, false);

  streams[0].emit({ type: "compaction_start" });
  reloadingCompaction = true;
  streams[0].emit({ type: "compaction_end", reason: "manual" });
  assert.equal(await render().handleSend("next prompt"), "accepted");
  transcript.resolve(Response.json({ leafId: null, context: { messages: [storedMessage], entryIds: [] } }));
  await settle();
  assert.deepEqual(render().messages.map(({ content }) => content), ["first prompt", "next prompt"]);
});

test("edited messages stay prompts after losing their attachments and can be image-only", async (t) => {
  const { parseAgentCommand } = await createJiti(import.meta.url).import("../lib/agent/protocol/validate.ts");
  const image = { data: "AA==", mimeType: "image/png" };
  for (const [message, images] of [["!example", undefined], ["", [image]]]) {
    const commands = [];
    const { render } = await mountExistingSession(t, {
      runEffects: false,
      apiFetch: async () => Response.json({ context: { messages: [], entryIds: [] } }),
      async sendAgentCommand(_sid, command) {
        commands.push(parseAgentCommand(command));
        return command.type === "navigate_before" ? { targetId: "parent" } : null;
      },
    });
    await render().handleEditFromHere("edited-entry", message, images);
    assert.deepEqual(commands, [
      { type: "navigate_before", entryId: "edited-entry" },
      { type: "prompt", message, ...(images ? { images: [{ type: "image", ...image }] } : {}) },
    ]);
  }
});

test("connected prompt rejects roll back the optimistic bubble, unlike transport failures", async (t) => {
  const jiti = createJiti(import.meta.url);
  const { createAgentClient } = await jiti.import("../lib/agent-client.ts");
  const validate = await jiti.import("../lib/agent/protocol/validate.ts");
  let transportFailure = false;
  const client = createAgentClient({
    basePath: "/v1",
    async fetch() {
      if (transportFailure) throw new TypeError("Connection lost");
      return Response.json({ success: false, error: { code: "command_failed", message: "Prompt rejected" } }, { status: 409 });
    },
  });
  t.mock.method(console, "error", () => {});
  const { render, streams } = await mountExistingSession(t, {
    runEffects: false,
    sendAgentCommand: client.sendCommand,
    virtualModules: { "@/lib/agent/protocol/validate": validate },
  });
  assert.equal(await render().handleSend("rejected input"), "rejected");
  assert.equal(streams[0].readyState, 1);
  let hook = render();
  assert.deepEqual(hook.messages, []);
  assert.equal(hook.agentRunning, false);
  assert.equal(hook.pendingScrollToUserRef.current, false);
  assert.deepEqual(hook.notices.map(({ type, message }) => ({ type, message })), [{ type: "error", message: "Prompt rejected" }]);

  transportFailure = true;
  assert.equal(await hook.handleSend("possibly accepted input"), "unknown");
  hook = render();
  assert.deepEqual(hook.messages.map(({ content }) => content), ["possibly accepted input"]);
  assert.equal(hook.pendingScrollToUserRef.current, true);
  assert.equal(hook.notices.at(-1).type, "warning");
  assert.equal(hook.agentRunning, true, "the running outcome is not yet known");
});
