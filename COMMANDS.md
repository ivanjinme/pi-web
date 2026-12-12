# Commands

## Development

```bash
npm run dev          # Desktop, loads weclio://app (alias: dev:desktop)
npm run dev:web      # Vite HMR + Agent Service on :8888; restart for Service changes
```

## Local production Web

```bash
npm run build:web-service   # Prepare the standard-Node Service artifact
npm run build               # Build the shared static UI
npm start                   # Serve UI and Agent API from one loopback address
```

The packaged `npx @weclio/web` starts a single process serving UI and Agent API. `npx @weclio/web service` starts only the Service, with no UI or browser credential bootstrap.

```bash
npx @weclio/web --service-url http://127.0.0.1:<port> --token-file <absolute-token-file>
```

Attaches the UI to an already running Service instead of starting one. The Service must allow the UI origin
(`http://127.0.0.1:8888` by default); attach never starts, stops or takes over that Service.
Only one Weclio Service may write a given Pi profile at a time.

## Release gate (Windows)

```bash
npm run build:web-service && npm run build     # in isolated staging
npm pack                                       # tarball is the distribution unit
npm install --prefix <empty-dir> <tarball> --ignore-scripts --omit=dev
node <empty-dir>/node_modules/@weclio/web/bin/weclio-web.js --no-open -p 8891
```

Acceptance means: UI loads, connection bootstrap works, authenticated HTTP and SSE succeed,
and the owned Service exits cleanly. Do not accept a source-tree run as proof.

## Checks

```bash
node --test electron/*.test.mjs
node_modules/.bin/tsc --noEmit
npm run lint
```