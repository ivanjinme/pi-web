import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { on, once } from "node:events";
import { createServer, request } from "node:http";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const hostModule = new URL("./web-host.mjs", import.meta.url).href;
const sourceEntry = new URL("../lib/agent/service/entry.ts", import.meta.url).href;
const jiti = pathToFileURL(createRequire(import.meta.url).resolve("jiti")).href;

async function fixture(t, subdir = "") {
  const temp = await mkdtemp(join(tmpdir(), "weclio-web-host-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, subdir);
  async function file(name, text) {
    const path = join(root, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
  }
  await file("build/desktop-ui/index.html", "fixture UI");
  await file("build/desktop-ui/assets/main.js", "console.log('fixture')");
  await file("build/web-package/service/package.json", '{"type":"module"}');
  await file("build/web-package/service/lib/agent/service/entry.js", `
    import { createJiti } from ${JSON.stringify(jiti)};
    export const { main } = await createJiti(import.meta.url).import(${JSON.stringify(sourceEntry)});
  `);
  await file("build/web-package/service/entry.mjs", 'import { main } from "./lib/agent/service/entry.js"; await main();');
  const state = join(root, "state");
  return { root, state, file, env: { ...process.env, HOME: root, USERPROFILE: root, WECLIO_AGENT_STATE_DIR: state,
    WECLIO_AGENT_TOKEN_FILE: "", WECLIO_AGENT_HOST: "127.0.0.1", WECLIO_AGENT_PORT: "0",
    WECLIO_AGENT_WORKSPACE: join(root, "workspace"), WECLIO_AGENT_ALLOWED_ORIGINS: "", PI_OFFLINE: "1",
    PI_CODING_AGENT_DIR: join(root, "profile") } };
}

async function launch(t, expression, env, prefix, cwd) {
  const script = `import {runWeb, runStandalone} from ${JSON.stringify(hostModule)}; await ${expression};`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { env, cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const exit = once(child, "exit");
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exit;
  });
  const lines = createInterface({ input: child.stdout });
  const origin = await (async () => {
    for await (const line of lines) if (line.startsWith(prefix)) return line.slice(prefix.length);
    throw Error(stderr || "No readiness line");
  })();
  child.stdout.resume();
  return { child, origin, async stop() {
    child.stdin.end("shutdown\n");
    assert.deepEqual(await exit, [0, null], stderr);
  } };
}

const bootstrap = (base, origin = base) => fetch(`${base}/_weclio/connection`, {
  method: "POST", headers: { Origin: origin, "X-Weclio-Bootstrap": "1" },
});
const localOpts = { hostname: "127.0.0.1", port: "0", openBrowser: false };
const web = (root, options = localOpts) => `runWeb(${JSON.stringify(root)}, ${JSON.stringify(options)})`;

for (const hostname of ["127.0.0.1", "localhost"]) {
  test(`managed Web serves same-origin UI and Service in the CLI process (${hostname})`, { timeout: 20_000 }, async (t) => {
    const { root, state, env } = await fixture(t);
    const { origin, child, stop } = await launch(t, web(root, { ...localOpts, hostname }), env, "Weclio ready: ");
    assert.equal(new URL(origin).hostname, hostname);
    assert.equal(JSON.parse(await readFile(join(state, "service.json"))).pid, child.pid);
    const response = await fetch(origin);
    assert.equal(await response.text(), "fixture UI");
    assert.equal(response.headers.get("x-frame-options"), "DENY");
    assert.match(response.headers.get("content-security-policy"), /connect-src 'self'/);
    const js = await fetch(`${origin}/assets/main.js`, { method: "HEAD" });
    assert.match(js.headers.get("content-type"), /javascript/);
    assert.equal(await js.text(), "");
    assert.equal((await fetch(`${origin}/assets/absent.js`)).status, 404);
    assert.equal((await fetch(`${origin}/v1/info`)).status, 401);
    assert.equal((await fetch(`${origin}/_weclio/connection`)).status, 403);
    assert.equal((await bootstrap(origin, "http://other.invalid")).status, 403);
    const wrongHost = await new Promise((resolve, reject) => {
      request(`${origin}/_weclio/connection`, { method: "POST", headers: { Host: "other.invalid", Origin: origin,
        "X-Weclio-Bootstrap": "1" } }, (res) => { res.resume(); resolve(res.statusCode); }).on("error", reject).end();
    });
    assert.equal(wrongHost, 403);
    const allowed = await bootstrap(origin);
    assert.equal(allowed.status, 200);
    assert.equal(allowed.headers.get("cache-control"), "no-store");
    const { baseUrl, token } = await allowed.json();
    assert.equal(baseUrl, origin);
    const headers = { Authorization: `Bearer ${token}` };
    assert.equal((await fetch(`${origin}/v1/info`, { headers })).status, 200);
    const events = await fetch(`${origin}/v1/events`, { headers });
    assert.match(events.headers.get("content-type"), /^text\/event-stream/);
    await events.body.cancel();
    await stop();
    await assert.rejects(fetch(`${origin}/healthz`));
    const restarted = await launch(t, web(root, { ...localOpts, hostname, port: new URL(origin).port }), env, "Weclio ready: ");
    assert.equal(restarted.origin, origin);
    await restarted.stop();
  });
}

test("dev:web waits for Vite, releases a failed launch and serves source under a build parent", { timeout: 45_000 }, async (t) => {
  const { root, file, env } = await fixture(t, "build/project");
  for (const name of ["electron/dev-web.mjs", "bin/weclio-web.js", "bin/web-host.mjs", "bin/node-version.js",
    "bin/weclio-web-options.js", "lib/agent/protocol/version-value.mjs", "package.json"]) {
    await file(name, await readFile(new URL(`../${name}`, import.meta.url)));
  }
  await mkdir(join(root, "node_modules"));
  await symlink(fileURLToPath(new URL("../node_modules/vite", import.meta.url)), join(root, "node_modules/vite"), "junction");
  await rm(join(root, "build/desktop-ui"), { recursive: true });
  const entry = `import(${JSON.stringify(pathToFileURL(join(root, "electron/dev-web.mjs")).href)})`;
  const devEnv = { ...env, WECLIO_DEV_UI_PORT: "0", WECLIO_HOST: "127.0.0.1", WECLIO_NO_OPEN: "1",
    WECLIO_DEV_AGENT_DIR: env.PI_CODING_AGENT_DIR };
  await file("vite.config.ts", 'throw new Error("broken dev config");');
  await assert.rejects(launch(t, entry, devEnv, "Weclio ready: ", root), /broken dev config/);

  await file("vite.config.ts", 'export default { root: __dirname + "/desktop", optimizeDeps: { noDiscovery: true } };');
  await file("desktop/index.html", '<script type="module" src="/main.js"></script>');
  await file("desktop/main.js", 'console.log("dev source"); import.meta.hot.accept();');
  await file("profile/private.txt", "private");
  await file("state/private.txt", "private");
  const ui = await launch(t, entry, devEnv, "Weclio ready: ", root);
  assert.match(await (await fetch(ui.origin)).text(), /@vite\/client/);
  assert.match(await (await fetch(ui.origin + "/main.js")).text(), /dev source/);
  for (const path of ["build/web-package/service/package.json", "profile/private.txt", "state/private.txt"]) {
    const url = "/@fs/" + join(root, path).replaceAll("\\", "/").replace(/^\//, "");
    const response = await fetch(ui.origin + url);
    assert.equal(response.status, 403, path);
  }
  const client = await (await fetch(ui.origin + "/@vite/client")).text();
  const key = client.match(/wsToken\s*=\s*"([^"]+)"/)?.[1];
  assert.ok(key);
  const socket = new WebSocket(ui.origin.replace(/^http:/, "ws:") + "/?token=" + key, "vite-hmr");
  t.after(() => socket.close());
  const signal = AbortSignal.timeout(10_000);
  await once(socket, "open", { signal });
  const messages = on(socket, "message", { signal });
  await file("desktop/main.js", 'console.log("updated"); import.meta.hot.accept();');
  for await (const [{ data }] of messages) {
    const event = JSON.parse(data);
    if (event.type === "update" && event.updates.some(update => update.path === "/main.js")) break;
  }
  const { token } = await (await bootstrap(ui.origin)).json();
  assert.equal((await fetch(ui.origin + "/v1/info", { headers: { Authorization: `Bearer ${token}` } })).status, 200);
  await ui.stop();
});

test("explicit attach serves static UI and leaves a headless Service running", { timeout: 20_000 }, async (t) => {
  const { root, state, env } = await fixture(t);
  const portProbe = createServer().listen(0, "127.0.0.1");
  await once(portProbe, "listening");
  const port = String(portProbe.address().port);
  await new Promise((resolve) => portProbe.close(resolve));
  const service = await launch(t, `runStandalone(${JSON.stringify(root)})`, {
    ...env, WECLIO_AGENT_ALLOWED_ORIGINS: `http://127.0.0.1:${port}`,
  }, "WECLIO_AGENT_READY ");
  const baseUrl = JSON.parse(service.origin).url;
  assert.equal((await fetch(baseUrl)).status, 404);
  assert.equal((await bootstrap(baseUrl)).status, 404);
  const tokenFile = join(state, "service-token");
  const token = (await readFile(tokenFile, "utf8")).trim();
  const attached = await launch(t, web(root, { ...localOpts, port, attach: { serviceUrl: baseUrl, tokenFile } }), env, "Weclio ready: ");
  assert.equal(await (await fetch(attached.origin)).text(), "fixture UI");
  assert.deepEqual(await (await bootstrap(attached.origin)).json(), { baseUrl, token });
  await attached.stop();
  assert.equal((await fetch(`${baseUrl}/v1/info`, { headers: { Authorization: `Bearer ${token}` } })).status, 200);
  await service.stop();
});
