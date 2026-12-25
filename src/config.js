import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const VERSION = '0.1.0';
export const DEFAULT_PORT = 4777;

/** Build the runtime config from the environment plus explicit overrides. */
export function loadConfig(overrides = {}) {
  const env = process.env;
  const home = overrides.home || env.AGENTROOM_HOME || path.join(os.homedir(), '.agentroom');
  const port = Number(overrides.port ?? env.AGENTROOM_PORT ?? DEFAULT_PORT);
  const host = overrides.host || env.AGENTROOM_HOST || '127.0.0.1';
  return {
    home,
    port,
    host,
    dbFile: overrides.dbFile || path.join(home, 'agentroom.db'),
    // Written by `serve` while it runs, read by `start` / `stop` / `status`.
    pidFile: path.join(home, 'hub.json'),
    logFile: path.join(home, 'hub.log'),
    // Longest a managed turn may run before the hub kills it.
    turnTimeoutMs: Number(overrides.turnTimeoutMs ?? env.AGENTROOM_TURN_TIMEOUT_MS ?? 30 * 60_000),
    // Default / maximum long-poll for room_wait. Claude Code cuts an idle HTTP
    // tool call after 5 minutes, so both stay below that.
    waitDefaultSec: Number(overrides.waitDefaultSec ?? env.AGENTROOM_WAIT_DEFAULT ?? 240),
    waitMaxSec: Number(overrides.waitMaxSec ?? env.AGENTROOM_WAIT_MAX ?? 280),
    // Extra Host header values to accept, for people who put the hub behind a
    // tunnel or bind it to a LAN address on purpose.
    // Language of a hub that has not been switched yet: 'en' or 'zh'.
    lang: overrides.lang || env.AGENTROOM_LANG || 'en',
    allowedHosts: (overrides.allowedHosts || env.AGENTROOM_ALLOWED_HOSTS || '')
      .toString().split(',').map((s) => s.trim()).filter(Boolean),
    bins: overrides.bins || {},
  };
}

export function baseUrl(config) {
  const host = config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host;
  return `http://${host}:${config.port}`;
}

/** Find an executable by name on PATH or in a list of well-known locations. */
export function findBin(names, extraPaths = []) {
  const candidates = [...extraPaths];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const n of names) candidates.push(path.join(dir, n));
  }
  for (const c of candidates) {
    try {
      fs.accessSync(c, fs.constants.X_OK);
      if (fs.statSync(c).isFile()) return c;
    } catch { /* keep looking */ }
  }
  return null;
}

/** How to run this program from a shell: by name if it is installed, else by path. */
export function cliCommand(bin) {
  const found = findBin(['agentroom']);
  try {
    if (found && fs.realpathSync(found) === fs.realpathSync(bin)) return 'agentroom';
  } catch { /* fall through to the long form */ }
  return `node ${JSON.stringify(bin)}`;
}

export function detectBins(config) {
  const h = os.homedir();
  // npm-installed CLIs sit next to the node that runs the hub, which matters
  // when the hub was started with a PATH that lacks it (nvm, launchd).
  const nodeDir = path.dirname(process.execPath);
  // An explicit override wins even when it says "not installed" (null).
  const pick = (key, envName, names, extraPaths) => (Object.hasOwn(config.bins, key)
    ? config.bins[key]
    : process.env[envName] || findBin(names, extraPaths)) || null;
  return {
    claude: pick('claude', 'AGENTROOM_CLAUDE_BIN', ['claude'],
      [path.join(h, '.local/bin/claude'), path.join(h, '.claude/local/claude')]),
    agy: pick('agy', 'AGENTROOM_AGY_BIN', ['agy'],
      [path.join(h, '.local/share/antigravity/bin/agy'), path.join(h, '.local/bin/agy')]),
    codex: pick('codex', 'AGENTROOM_CODEX_BIN', ['codex'],
      [path.join(nodeDir, 'codex'), path.join(h, '.local/bin/codex'), '/opt/homebrew/bin/codex', '/usr/local/bin/codex']),
  };
}
