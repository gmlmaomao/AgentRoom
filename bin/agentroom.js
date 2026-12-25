#!/usr/bin/env node
// Entry point. It only checks the Node version and hands over to src/cli.js,
// so an old Node gets a clear message instead of a syntax or import error.
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`AgentRoom 需要 Node.js 22.13 或更高版本（用到内置的 node:sqlite），当前是 ${process.version}。
请升级后重试，例如：nvm install 22 && nvm use 22`);
  process.exit(1);
}
import('../src/cli.js');
