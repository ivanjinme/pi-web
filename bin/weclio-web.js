#!/usr/bin/env node
"use strict";

/* eslint-disable @typescript-eslint/no-require-imports */
const path = require("node:path");
const { getUnsupportedNodeVersionMessage, isNodeVersionSupported } = require("./node-version");
const { version } = require("../package.json");
const { parseLaunchOptions } = require("./weclio-web-options");

async function main(devUi) {
  if (!isNodeVersionSupported(process.versions.node)) throw new Error(getUnsupportedNodeVersionMessage(process.versions.node));
  const root = path.join(__dirname, "..");
  const args = process.argv.slice(2);
  const { runWeb, runStandalone } = await import("./web-host.mjs");
  if (!devUi && args[0] === "service") {
    if (args.length !== 1) throw new Error("Configure standalone Agent Service with WECLIO_AGENT_* environment variables.");
    await runStandalone(root);
  } else {
    const options = parseLaunchOptions(args);
    if (devUi && options.attach) throw new Error("dev:web 自带 Service；attach 模式请用 npx @weclio/web。");
    await runWeb(root, { ...options, appVersion: version, devUi });
  }
}

function launch(devUi) {
  return main(devUi).catch((error) => {
    console.error(`[weclio-web] ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = launch;
if (require.main === module) launch();
