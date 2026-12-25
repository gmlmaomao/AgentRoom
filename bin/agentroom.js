#!/usr/bin/env node
// Entry point. It only checks the Node version and hands over to src/cli.js,
// so an old Node gets a clear message instead of a syntax or import error.
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`AgentRoom needs Node.js 22.13 or later (it uses the built-in node:sqlite); this is ${process.version}.
Upgrade and try again, for example: nvm install 22 && nvm use 22`);
  process.exit(1);
}
import('../src/cli.js');
