
## System Architecture Diagram

```text
Local deployment (current)                    Cloud deployment (planned; logical view)

          Desktop / Web Client                           SaaS Web Client
                   ├────────── remote access (planned) ───────────►┤
                   │                                               │ HTTPS ↓ / SSE ↑
                   │                                               ▼
                   │                          ┌─────────────────────────────────────────┐
                   │                          │ Cloud Service                           │
                   │                          │ Auth / routing / sandbox orchestration  │
                   │                          │ Model proxy / quotas / usage            │
                   │                          └────────────────────┬────────────────────┘
                   │ HTTP ↓ / SSE ↑                                │ HTTP ↓ / SSE ↑
                   ▼                                               ▼
┌─────────────────────────────────────────┐   ┌─────────────────────────────────────────┐
│ Agent Service (HTTP API / SSE)          │   │ Agent Service (HTTP API / SSE)          │
│   Pi Harness (in-process)               │   │   Pi Harness (in-process)               │
└────────┬─────────────────────┬──────────┘   └────────┬─────────────────────┬──────────┘
         │ persist             │ dispatch              │ persist             │ dispatch
         ▼                     ▼                       ▼                     ▼
┌─────────────────┐  ┌────────────────────┐   ┌─────────────────┐  ┌────────────────────┐
│ Session Storage │  │ Execution Env.     │   │ Session Storage │  │ Execution Env.     │
│                 │  │ (Local PC)         │   │                 │  │ (User Sandbox)     │
└────────┬────────┘  └─────────┬──────────┘   └────────┬────────┘  └─────────┬──────────┘
         ▼                     ▼                       ▼                     ▼
   Local session         Local workspace         Persistent session    Persistent workspace
   data                  files                   data                  files
```

## Component Definitions

- **Cloud Service**：负责云端鉴权、请求路由、Sandbox 调度、模型代理与用量管控。
- **Agent Service**：通过 HTTP/SSE 服务客户端，由进程内的 Pi Harness 运行 Agent Loop、调用模型并调度工具。
- **Session Storage**：由 Pi 管理，持久化会话历史与会话树。
- **Execution Environment**：工具运行命令、读写 Workspace 文件的环境，本地为用户操作系统，云端为用户 Sandbox。

## Architecture Principles

### Core

- Desktop 与 Web 都只是 UI：通过 HTTP/SSE 连接 Agent Service，不加载 Pi SDK，不另起运行时，也没有进程内捷径或代理。Desktop 用 `weclio://app` 加载 Vite 静态构建，因此没有 UI 服务进程，页面也不经 loopback HTTP 提供。默认 Web 由同一个标准 Node Service listener 提供 UI 和 `/v1`。生产宿主提供静态资源，`dev:web` 在同一监听器挂载 Vite，挂载成功才报告就绪。显式 attach 仅启动静态 UI，不代理也不占有目标 Service。
- UI 不猜测默认地址，也不自动发现 Service。宿主可以启动自己的 Service，但不会自动发现或接管其他实例。宿主须明确提供地址与凭据，缺失则报错；本地 Desktop 通过受限 IPC 提供。AgentRuntime 由 Agent Service 进程创建并持有，不是 UI 进程或框架热更新里的单例。
- Agent Service 复用 Pi 的 Agent Loop、模型上下文构造、会话持久化与分支能力，不重复实现。
- Agent Service 仅在标准 Node.js 中运行；既可独立运行，也可由宿主启动并管理。

### Cloud (Planned)

- Cloud 是 Core 架构的扩展。Local 与 Cloud 共用同一 Agent Service；Agent Service 不感知多租户，本地部署不依赖 Cloud Service。
- 用户鉴权与租户授权由 Cloud Service 负责，Agent 执行逻辑留在 Agent Service。
- Agent Service（含 Pi Harness）可以与 Sandbox 共置，也可以分开部署。无论如何部署，用户代码都在对应用户的 Sandbox 内执行，不同用户的运行环境与数据相互隔离。
- 会话不绑定 Sandbox 实例。Session 数据与 Workspace 文件分别管理，需要保留的数据不随实例回收而丢失。
- Sandbox 视为非可信环境，平台主密钥及必须保密的核心逻辑不进入 Sandbox。
- 云端模型请求统一经过 Cloud Service。模型供应商 API Key 由 Cloud Service 管理，并在调用模型供应商 API 时注入，永远不进入 Sandbox。AgentRuntime 仅持有受限、可撤销的访问凭证。

## Explicit file delivery

- `present_files` is a directly callable Pi tool. It acknowledges existing regular files within the session workspace; it does not copy files, snapshot their contents, or grant read access. The ordinary file endpoints authorize each later open.
- At `agent_settled`, Weclio adds a model-invisible Pi custom entry referencing successful `present_files` result IDs on the current branch. It groups declarations by the last admitted user message at the time of the declaration. Steering starts a new segment; a later failure or stop does not change earlier segments. When the run settles, Chat reloads `SessionContext.deliveries` with its `messages`; the delivery positions refer to that snapshot, not raw event offsets.
- Branches inherit settlement records in the copied history. Chat's Fork action targets the turn's last assistant entry even if the button appears on earlier prose. The fork includes its settlement record when no further messages intervene. A process crash before a settlement record is saved leaves those acknowledgments unpublished; a later run does not promote them. Committed records survive reopening, and file contents remain live.

## File change cards

- Chat and Changes share `deriveTurnChanges`. The service captures a bounded text baseline when a native edit/write first touches a workspace file and tracks only successful direct or nested operations. On the next admitted user message or `agent_settled`, it reads each touched file once and saves its actual net change in a branch-local `weclio.files.settled.v1` entry. Retries share the baseline; Shell or manual changes to touched files contribute to their final state, but unrelated files are not scanned. Only the settlement is persisted, not baselines or intermediate snapshots. A missing snapshot or over-budget diff degrades to a recorded excerpt or a path with no counts. Older sessions use their saved records and are never reconstructed from the current workspace. Preview targets the turn and file, and raw operations remain in Trajectory.
## Chat process summary

- Chat shows user-facing assistant prose as it streams, including marked progress updates. A successful turn folds prior prose, marked progress, recovered model attempts, and process groups under the completion header; the final reply, user inputs, extension notices and turn-tail cards remain visible. Failed and stopped turns stay open. Untyped assistant prose is not reclassified as commentary. A failed assistant message is terminal only if it ends its input segment and no run is active; earlier failed attempts keep their original position in the expanded process. If the user stops during retry backoff, settlement records the stop even without a delivery; Chat shows a stopped turn and keeps the original failure as attempt history.
- `lib/chat-process.ts` derives categorized activity from recorded assistant messages. Process rows can include status, file basenames, and short tool descriptions; raw reasoning, arguments, outputs, and nested calls stay in Trajectory. The running indicator and elapsed time occupy a separate turn-tail row.

## Current Code Entrypoints

| Concern | Start here |
| --- | --- |
| Agent Service HTTP / SSE | `lib/agent/service/host.ts` |
| Runtime lifecycle, commands, fork, compaction | `lib/rpc-manager.ts` |
| Persisted-session history and lineage | `lib/session-reader.ts` |
| Browser run state, reconnect, branch navigation | `hooks/useAgentSession.ts` |
| Streaming assembly / tool-call adaptation | `lib/streaming-message.ts`, `lib/normalize.ts` |
| Chat process grouping and activity summary | `lib/chat-process.ts`, `components/ChatProcessGroup.tsx` |
| Trajectory view | `components/trajectory/TrajectoryView.tsx`, `lib/trajectory.ts` |
| Tool selection / new-session shell fallback | `lib/rpc-manager.ts` |
| Project identity (session cwd) | `lib/session-reader.ts`, `components/SessionSidebar.tsx` |
| Project trust | `lib/project-trust.ts`, `lib/rpc-manager.ts` |
| File/resource authorization | `lib/agent/files-service.ts`, `lib/file-access.ts`, `lib/path-security.ts` |
| Browser resources / tickets | `lib/resource-client.ts`, `hooks/useResourceUrl.ts`, `lib/agent/resource-ticket.ts` |
| Referenced external files | `lib/session-file-references.ts` |
| Default workspace | `lib/default-workspace.ts` |
| Shared file drafts | `components/AppShell.tsx`, `lib/draft-store.ts`, `lib/file-draft.ts` |
| Desktop owned Service / identity | `electron/main.mjs`, `electron/local-service.mjs` |
| System Node / bundled search tools | `electron/system-node.mjs`, `electron/runtime.mjs`, `electron/toolsets.mjs` |
| Production artifact closure | `electron/service-build.mjs`, `electron/build.mjs`, `electron/builder.json` |
| Static Desktop UI protocol | `electron/protocol.mjs`, `desktop/main.tsx`, `desktop/index.html` |
| Desktop Service connection bridge | `electron/preload.cjs`, `electron/main.mjs` (`agent-service:config`) |
| Desktop dev supervisor (Service + Electron) | `electron/dev-service-ui.mjs`, `electron/dev.mjs` |
| Service ownership (one writer per profile) | `lib/agent/service/ownership.ts`, `lib/agent/service/entry.ts` |
| Update admission (owned Service gate) | `lib/agent/service/maintenance-control.ts`, `electron/service-control.mjs` |
| Desktop updates / releases | `electron/updates.mjs`, `electron/update-install.mjs`, `docs/desktop-distribution-plan.md` |
| Production Web host (managed / attach) | `bin/web-host.mjs`, `bin/weclio-web.js` |
| Browser connection bootstrap | `lib/local-web-connection.ts` |
| Shared static UI build | `vite.config.ts`, `desktop/main.tsx` |
