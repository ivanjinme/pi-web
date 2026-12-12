import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import launch from "../bin/weclio-web.js";

process.env.WECLIO_AGENT_STATE_DIR ??= fileURLToPath(new URL("../build/dev-service-state", import.meta.url));
if (process.env.WECLIO_DEV_AGENT_DIR) process.env.PI_CODING_AGENT_DIR = process.env.WECLIO_DEV_AGENT_DIR;
process.env.PORT = process.env.WECLIO_DEV_UI_PORT ?? process.env.PORT ?? "8888";
process.env.WECLIO_NO_OPEN ??= "1";

async function startVite(server) {
  const { createServer, normalizePath } = await import("vite");
  const root = fileURLToPath(new URL("../", import.meta.url));
  const profile = process.env.PI_CODING_AGENT_DIR || "~/.pi/agent";
  const privatePaths = [
    resolve(root, "build"),
    resolve(profile.replace(/^~(?=[/\\]|$)/, () => homedir())),
    process.env.WECLIO_AGENT_STATE_DIR,
    process.env.WECLIO_AGENT_TOKEN_FILE,
  ].filter(Boolean).map(path => normalizePath(resolve(path)).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return createServer({
    configFile: fileURLToPath(new URL("../vite.config.ts", import.meta.url)),
    server: {
      middlewareMode: true,
      hmr: { server },
      cors: false,
      // Windows 退出时不让残留监听阻塞进程；macOS 的 FSEvents 需要 persistent。
      watch: process.platform === "win32" ? { persistent: false } : undefined,
      fs: {
        allow: ["desktop", "app", "components", "hooks", "lib", "node_modules"].map(dir => resolve(root, dir)),
        deny: [".env", ".env.*", "*.{crt,pem}", "**/.git/**", ...privatePaths.map(path => `${path}/**`), ...privatePaths],
      },
    },
  });
}

// 端口绑定后才能挂载 HMR；启动流程和提前到达的页面请求共用同一个初始化结果。
let vite;
await launch({
  async mount(server) {
    vite = startVite(server);
    const instance = await vite;
    return () => instance.close();
  },
  async serve(req, res) {
    const instance = await vite;
    instance.middlewares(req, res, (error) => res.writeHead(error ? 500 : 404).end());
  },
});
