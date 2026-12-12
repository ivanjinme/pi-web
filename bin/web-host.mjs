import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, realpath, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, isAbsolute, join, relative, sep } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { PROTOCOL_VERSION } from "../lib/agent/protocol/version-value.mjs";

const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".ico": "image/x-icon", ".png": "image/png", ".woff": "font/woff", ".woff2": "font/woff2",
  ".ttf": "font/ttf", ".wasm": "application/wasm",
};

function serviceEntry(root, entry) {
  return pathToFileURL(join(root, "build/web-package/service", entry)).href;
}

export async function runStandalone(root) {
  delete process.env.WECLIO_AGENT_PARENT_STDIN;
  await import(serviceEntry(root, "entry.mjs"));
}

async function staticUiRoot(root) {
  const dir = join(root, "build/desktop-ui");
  const base = await realpath(dir).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    throw new Error("Static Web UI missing. Reinstall Weclio or run npm run build from source.");
  });
  if (!(await stat(join(base, "index.html"))).isFile()) throw new Error("Static Web UI is missing index.html.");
  return base;
}

async function createWebUi(root, serviceOrigin = "", devUi) {
  const base = devUi ? null : await staticUiRoot(root);
  const upstream = serviceOrigin ? ` ${serviceOrigin}` : "";
  const csp = ["default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: http: https:", "font-src 'self' data:", "worker-src 'self' blob:",
    `connect-src 'self'${upstream}`, `media-src 'self' blob:${upstream}`, `frame-src 'self' blob:${upstream}`,
    "object-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'"].join("; ");
  return async (req, res, origin, token) => {
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (!devUi) res.setHeader("Content-Security-Policy", csp);
    const url = new URL(req.url, origin);
    if (url.origin !== origin) { res.writeHead(403).end(); return; }
    if (url.pathname === "/_weclio/connection") {
      res.setHeader("Cache-Control", "no-store");
      if (req.method !== "POST" || req.headers.origin !== origin || req.headers["x-weclio-bootstrap"] !== "1") {
        res.writeHead(403).end(); return;
      }
      if (!token) { res.writeHead(503).end(); return; }
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ baseUrl: serviceOrigin || origin, token }));
      return;
    }
    if (!["GET", "HEAD"].includes(req.method)) { res.writeHead(405, { Allow: "GET, HEAD" }).end(); return; }
    if (devUi) return devUi.serve(req, res);
    let pathname;
    try { pathname = decodeURIComponent(url.pathname); }
    catch { res.writeHead(400).end(); return; }
    const name = pathname === "/" ? "index.html" : pathname.slice(1);
    if (/[\\:\x00-\x1f]/.test(name) || name.split("/").some((part) => !part || part.startsWith(".") || /[ .]$/.test(part))) {
      res.writeHead(404).end(); return;
    }
    try {
      const filename = await realpath(join(base, name));
      const local = relative(base, filename);
      if (!local || isAbsolute(local) || local === ".." || local.startsWith(`..${sep}`)) { res.writeHead(404).end(); return; }
      const info = await stat(filename);
      if (!info.isFile()) { res.writeHead(404).end(); return; }
      const body = req.method === "HEAD" ? undefined : await readFile(filename);
      res.writeHead(200, {
        "Content-Type": MIME[extname(filename)] ?? "application/octet-stream",
        "Content-Length": body?.length ?? info.size,
        "Cache-Control": "no-cache",
      }).end(body);
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error;
      res.writeHead(404).end();
    }
  };
}

async function verifyConnection(baseUrl, tokenFile, origin, signal) {
  const token = (await readFile(tokenFile, "utf8")).trim();
  if (!token) throw new Error("Agent Service credential is empty");
  const res = await fetch(`${baseUrl}/v1/info`, {
    headers: { Authorization: `Bearer ${token}`, Origin: origin }, redirect: "error", signal,
  });
  if (res.status === 403 || (res.ok && res.headers.get("access-control-allow-origin") !== origin)) {
    throw new Error(`Agent Service must allow Web origin ${origin}.`);
  }
  if (!res.ok) throw new Error(`Agent Service readiness rejected: HTTP ${res.status}`);
  const info = await res.json();
  if (info.protocol?.version !== PROTOCOL_VERSION || !Number.isInteger(info.protocol.minClient) ||
      info.protocol.minClient < 1 || info.protocol.minClient > PROTOCOL_VERSION) throw new Error("Agent Service protocol mismatch");
  return token;
}

function ready(url, autoOpen) {
  console.log(`Weclio ready: ${url}`);
  if (!autoOpen) return;
  const windows = process.platform === "win32";
  const command = windows ? "start" : process.platform === "darwin" ? "open" : "xdg-open";
  const opener = spawn(command, [url], { shell: windows, stdio: "ignore", detached: true });
  opener.on("error", (error) => console.warn(`Could not open browser: ${error.message}`));
  opener.unref();
}

async function runAttached(root, hostname, port, autoOpen, { serviceUrl, tokenFile }) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(serviceUrl)) throw new Error("Expected a loopback Agent Service origin: http://127.0.0.1:<port>");
  if (!isAbsolute(tokenFile)) throw new Error("--token-file must be an absolute path.");
  const serve = await createWebUi(root, serviceUrl);
  const abort = new AbortController();
  const requestStop = () => abort.abort();
  const shutdown = once(abort.signal, "abort");
  process.once("SIGINT", requestStop);
  process.once("SIGTERM", requestStop);
  const control = createInterface({ input: process.stdin, terminal: false });
  control.on("line", (line) => { if (line.trim() === "shutdown") requestStop(); });
  if (process.env.WECLIO_WEB_PARENT_STDIN === "1") control.once("close", requestStop);
  let origin, token;
  const server = createServer((req, res) => {
    if (!origin || req.socket.remoteAddress !== "127.0.0.1" || `http://${req.headers.host}` !== origin) {
      res.writeHead(403).end(); return;
    }
    void serve(req, res, origin, token).catch((error) => {
      console.error(`[weclio-ui] ${error.message}`);
      if (res.headersSent) res.destroy();
      else res.writeHead(500).end();
    });
  });
  try {
    server.listen(port, "127.0.0.1");
    await once(server, "listening");
    origin = `http://${hostname}:${server.address().port}`;
    token = await verifyConnection(serviceUrl, tokenFile, origin, AbortSignal.any([abort.signal, AbortSignal.timeout(10_000)]));
    abort.signal.throwIfAborted();
    ready(origin, autoOpen);
    await shutdown;
  } catch (error) {
    if (!abort.signal.aborted) throw error;
  } finally {
    server.close();
    server.closeAllConnections();
    control.close();
    process.stdin.pause();
    process.off("SIGINT", requestStop);
    process.off("SIGTERM", requestStop);
  }
}

export async function runWeb(root, { hostname, port, openBrowser: autoOpen, attach, appVersion, devUi }) {
  if (!["127.0.0.1", "localhost"].includes(hostname)) throw new Error("Managed Web requires loopback (-H 127.0.0.1 or localhost).");
  if (!/^\d+$/.test(port) || Number(port) > 65535) throw new Error(`Invalid Web port: ${port}`);
  if (attach) return runAttached(root, hostname, Number(port), autoOpen, attach);
  const serve = await createWebUi(root, "", devUi);
  const { main } = await import(serviceEntry(root, "lib/agent/service/entry.js"));
  await main({ web: { hostname, port: Number(port), serve, mount: devUi?.mount }, appVersion, onReady: (url) => ready(url, autoOpen) });
}
