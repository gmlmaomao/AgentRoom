// The agentroom command line. Started by bin/agentroom.js.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { baseUrl, cliCommand, loadConfig } from './config.js';
import { translate } from '../public/i18n.js';
import { helpText, joinGuide, joinLine, setupText } from './texts.js';

// How hooks, MCP configs and the background hub start this program: by
// absolute path, since they run without the user's shell PATH.
const BIN = fileURLToPath(new URL('../bin/agentroom.js', import.meta.url));

// node:sqlite still prints an "experimental" warning on Node 22. It says
// nothing the user can act on, so drop that one warning and keep the rest.
const emitWarning = process.emitWarning;
process.emitWarning = function patched(warning, ...rest) {
  if (String(warning?.message ?? warning).includes('SQLite is an experimental feature')) return;
  emitWarning.call(process, warning, ...rest);
};

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    port: { type: 'string' },
    host: { type: 'string' },
    open: { type: 'boolean' },
    as: { type: 'string' },
    room: { type: 'string' },
    to: { type: 'string' },
    peek: { type: 'boolean' },
    lang: { type: 'string' },
    timeout: { type: 'string' },
    cwd: { type: 'string' },
    display: { type: 'string' },
    limit: { type: 'string' },
    json: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
});

const [command = 'open', ...rest] = positionals;
// Output language: --lang, AGENTROOM_LANG, else whatever the hub is set to.
let LANG = 'en';
const T = (text, params) => translate(LANG, text, params);
/** Label / value rows with the values lined up (CJK characters are two columns wide). */
function rows(pairs) {
  const width = (text) => [...String(text)].reduce((n, ch) => n + (ch.charCodeAt(0) > 0x2e7f ? 2 : 1), 0);
  const longest = Math.max(...pairs.map(([label]) => width(label)));
  return pairs.map(([label, value]) => `  ${label}${' '.repeat(longest - width(label) + 2)}${value}`).join('\n');
}

const hubUrl = () => (process.env.AGENTROOM_URL || `http://127.0.0.1:${opt.port || process.env.AGENTROOM_PORT || 4777}`).replace(/\/$/, '');

async function api(path, init) {
  let res;
  try {
    res = await fetch(hubUrl() + path, init);
  } catch {
    throw new Error(T('Cannot reach the hub at {url}. Start it first: agentroom start', { url: hubUrl() }));
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}

function needAs() {
  if (!opt.as) throw new Error(T('Say which agent with --as <name>'));
  return opt.as.toLowerCase();
}

/**
 * Which agent CLI runs this command, and in which of its conversations. Each
 * of them marks the shells it starts; a person's own terminal has no mark.
 */
function detectSelf() {
  const e = process.env;
  if (e.ANTIGRAVITY_AGENT || e.ANTIGRAVITY_CONVERSATION_ID) {
    return { kind: 'antigravity', session: e.ANTIGRAVITY_ROOT_CONVERSATION_ID || e.ANTIGRAVITY_CONVERSATION_ID || null };
  }
  if (e.CODEX_THREAD_ID || e.CODEX_SESSION_ID) return { kind: 'codex', session: e.CODEX_THREAD_ID || e.CODEX_SESSION_ID };
  if (e.CLAUDECODE) return { kind: 'claude', session: e.CLAUDE_CODE_SESSION_ID || null };
  return { kind: null, session: null };
}

/** The room name of the caller: --as, or the name this session joined under. Null for a person. */
async function me() {
  if (opt.as) return opt.as.toLowerCase();
  const self = detectSelf();
  if (!self.kind) return null;
  const q = new URLSearchParams({ kind: self.kind });
  if (self.session) q.set('session', self.session);
  return (await api(`/api/whoami?${q}`)).agent;
}

async function meOrFail() {
  const name = await me();
  if (!name) throw new Error(T('Cannot tell which agent is running this command. Add --as <name>.'));
  return name;
}

/** The directory a session works on: the git checkout it is in, else where it stands. */
function projectDir() {
  const out = spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  return (out.status === 0 && out.stdout.trim()) || process.cwd();
}

/** The room a command is about: --room, the caller's only room, or the one of this directory. */
async function resolveRoomId(member = null) {
  const { rooms } = await api('/api/state');
  if (opt.room) {
    const hit = rooms.find((r) => r.id === opt.room || r.name.toLowerCase() === opt.room.toLowerCase());
    if (!hit) throw new Error(T('No such room: {name}', { name: opt.room }));
    return hit.id;
  }
  const mine = member ? rooms.filter((r) => r.members.includes(member)) : rooms;
  if (mine.length === 1) return mine[0].id;
  const real = (d) => { try { return fs.realpathSync(d); } catch { return d; } };
  const here = mine.filter((r) => real(r.cwd) === real(projectDir()));
  if (here.length === 1) return here[0].id;
  if (!mine.length) {
    throw new Error(member ? T('@{name} is not in any room yet. Run: agentroom join', { name: member })
      : T('There are no rooms yet. Create one in the web page, or run agentroom join inside an agent session.'));
  }
  throw new Error(T('There are several rooms. Pick one with --room: {names}', { names: mine.map((r) => r.name).join(T(', ')) }));
}

function hubConfig() {
  const overrides = {};
  if (opt.port) overrides.port = Number(opt.port);
  if (opt.host) overrides.host = opt.host;
  const config = loadConfig(overrides);
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) throw new Error(T('Not a valid port: {port}', { port: opt.port ?? process.env.AGENTROOM_PORT }));
  return config;
}

/** The hub answering at `url`, as {version, pid, home, lang}, or null. */
async function health(url) {
  try {
    const res = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1500) });
    const body = await res.json();
    return res.ok && body.agentroom ? body : null;
  } catch {
    return null;
  }
}

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function openBrowser(url) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  try { spawn(cmd, [url], { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); } catch { /* no browser to open */ }
}

function logTail(file, lines = 12) {
  try { return fs.readFileSync(file, 'utf8').trim().split('\n').slice(-lines).join('\n'); } catch { return ''; }
}

/** Start the hub in the background unless one is answering already. */
async function ensureHub() {
  if (process.env.AGENTROOM_URL) return; // a particular hub was asked for; do not start another
  if (await health(baseUrl(hubConfig()))) return;
  await commands.start();
}

const commands = {
  async open() {
    await ensureHub();
    console.log(`AgentRoom: ${hubUrl()}
${T('To let an agent session you already have open join, tell it: "{line}"', { line: joinLine(LANG, { cmd: cliCommand(BIN) }) })}`);
    openBrowser(hubUrl());
  },

  async serve() {
    const { startHub } = await import('./main.js');
    const config = hubConfig();
    let app;
    try {
      app = await startHub({ port: config.port, host: config.host });
    } catch (e) {
      if (e.code === 'EADDRINUSE') {
        const other = await health(baseUrl(config));
        throw new Error(other
          ? T('AgentRoom is already running at {url} (process {pid}). Just open it in a browser; to restart it, run agentroom stop first.', { url: baseUrl(config), pid: other.pid })
          : T('Port {port} is taken by another program. Use another one: agentroom start --port 4778', { port: config.port }));
      }
      throw e;
    }
    const { bins } = app.hub;
    if (!opt.lang && !process.env.AGENTROOM_LANG) LANG = app.hub.lang;
    const missing = T('not found (you can enter its path in the member settings)');
    console.log(T('AgentRoom is up. Open it in a browser: {url}', { url: app.url }));
    console.log(rows([
      [T('Data directory'), app.config.home],
      ['Claude Code', bins.claude || missing],
      ['Antigravity', bins.agy || missing],
      ['Codex', bins.codex || missing],
    ]));
    if (!['127.0.0.1', 'localhost', '::1'].includes(app.config.host)) {
      console.log(T('  Note: the hub listens on {host}, so other machines on the network can reach it, and it has no login.', { host: app.config.host }));
    }
    fs.writeFileSync(app.config.pidFile, JSON.stringify({ pid: process.pid, url: app.url, startedAt: Date.now() }));
    if (opt.open) openBrowser(app.url);
    let closing = false;
    const stop = async () => {
      if (closing) process.exit(1);
      closing = true;
      console.log(`\n${T('Stopping, and ending the agent turns that are still running…')}`);
      await app.close();
      try { fs.rmSync(app.config.pidFile); } catch { /* already gone */ }
      process.exit(0);
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  },

  async start() {
    const config = hubConfig();
    const url = baseUrl(config);
    const running = await health(url);
    if (running) {
      console.log(T('AgentRoom is already running: {url} (process {pid})', { url, pid: running.pid }));
      if (opt.open) openBrowser(url);
      return;
    }
    fs.mkdirSync(config.home, { recursive: true });
    const log = fs.openSync(config.logFile, 'a');
    const child = spawn(process.execPath, [BIN, 'serve', '--port', String(config.port), '--host', config.host], {
      detached: true, stdio: ['ignore', log, log],
    });
    let exited = false;
    child.on('exit', () => { exited = true; });
    child.unref();
    let up = null;
    for (let i = 0; i < 80 && !exited && !up; i++) {
      await sleep(100);
      up = await health(url);
    }
    if (!up) {
      if (!exited) try { process.kill(child.pid, 'SIGTERM'); } catch { /* gone */ }
      throw new Error(`${T('The hub did not start. The last lines of its log ({file}):', { file: config.logFile })}\n${logTail(config.logFile) || T('(empty)')}`);
    }
    if (!opt.lang && !process.env.AGENTROOM_LANG) LANG = up.lang === 'zh' ? 'zh' : 'en';
    console.log(`${T('AgentRoom is running in the background. Open it in a browser: {url}', { url })}
${rows([[T('Process'), up.pid], [T('Log'), config.logFile], [T('To stop it'), 'agentroom stop']])}`);
    if (opt.open) openBrowser(url);
  },

  async stop() {
    const config = hubConfig();
    const url = baseUrl(config);
    const up = await health(url);
    let pid = up?.pid;
    if (!pid) {
      // Not answering; maybe it hangs. Trust the pid file only if that
      // process still looks like a hub.
      let saved = null;
      try { saved = JSON.parse(fs.readFileSync(config.pidFile, 'utf8')); } catch { /* no file */ }
      const cmd = saved?.pid && alive(saved.pid) ? spawnSync('ps', ['-p', String(saved.pid), '-o', 'command=']).stdout?.toString() || '' : '';
      if (cmd.includes('agentroom')) pid = saved.pid;
    }
    if (!pid) {
      try { fs.rmSync(config.pidFile); } catch { /* none */ }
      console.log(T('AgentRoom is not running ({url})', { url }));
      return;
    }
    process.kill(pid, 'SIGTERM');
    for (let i = 0; i < 100 && alive(pid); i++) await sleep(100);
    if (alive(pid)) {
      process.kill(pid, 'SIGKILL');
      console.log(T('The hub (process {pid}) did not exit within 10 seconds and was killed', { pid }));
    } else {
      console.log(T('AgentRoom stopped (process {pid})', { pid }));
    }
    try { fs.rmSync(config.pidFile); } catch { /* removed by the hub itself */ }
  },

  async status() {
    const config = hubConfig();
    const url = baseUrl(config);
    const up = await health(url);
    if (!up) {
      console.log(T('AgentRoom is not running ({url}). Start it with: agentroom', { url }));
      process.exitCode = 1;
      return;
    }
    const { rooms } = await api('/api/state');
    const busy = rooms.flatMap((r) => r.running.map((a) => `${r.name} · @${a}`));
    console.log(`${T('AgentRoom is running: {url}', { url })}
${rows([[T('Process'), up.pid], [T('Data directory'), up.home], [T('Rooms'), rooms.length],
    ...(busy.length ? [[T('Working now'), busy.join(T(', '))]] : [])])}`);
  },

  async setup() {
    const url = hubUrl();
    const who = opt.as?.toLowerCase();
    console.log(setupText(LANG, { url, who, bin: BIN }));
  },

  async join() {
    await ensureHub();
    const self = detectSelf();
    const out = await api('/api/attach', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ as: opt.as, ...self, room: opt.room || rest[0], cwd: opt.cwd || projectDir(), display: opt.display }),
    });
    // Later commands find the same identity by themselves, unless nothing
    // marks this shell as an agent's; then they have to be told.
    const tail = `${self.kind ? '' : ` --as ${out.agent.name}`}${opt.port ? ` --port ${opt.port}` : ''}`;
    console.log(joinGuide(LANG, {
      cmd: cliCommand(BIN), tail, name: out.agent.name, room: out.room, created: out.created, members: out.members,
      url: `${hubUrl()}/#${out.room.id}`,
    }));
  },

  async wait() {
    const as = await meOrFail();
    const q = new URLSearchParams({ agent: as });
    if (opt.room) q.set('room', opt.room);
    const limit = Number(opt.timeout) || 0; // 0: keep waiting until something arrives
    const deadline = limit > 0 ? Date.now() + limit * 1000 : Infinity;
    let failures = 0;
    for (;;) {
      const left = deadline - Date.now();
      if (left <= 0) {
        console.log(T('No message for you in this time. Run the same command again to keep waiting.'));
        return;
      }
      q.set('timeout', String(Math.max(1, Math.min(50, Math.ceil(left / 1000)))));
      let out;
      try {
        const res = await fetch(`${hubUrl()}/api/wait?${q}`);
        out = await res.json();
        if (!res.ok) throw Object.assign(new Error(out.error || `HTTP ${res.status}`), { fatal: true });
        failures = 0;
      } catch (e) {
        // The hub may be restarting; give it a minute before giving up.
        if (e.fatal || ++failures > 20) throw e.fatal ? e : new Error(T('Cannot reach the hub at {url}. Ask the human to run: agentroom start', { url: hubUrl() }));
        await sleep(3000);
        continue;
      }
      if (out.text) {
        console.log(`${out.text}

${T('— These are the new messages in the room. Act on what is addressed to you (@{name}); where a reply is needed, post it to the room with send. Then run wait again to keep listening.', { name: as })}`);
        return;
      }
    }
  },

  async history() {
    const roomId = await resolveRoomId(await me());
    const { messages } = await api(`/api/rooms/${encodeURIComponent(roomId)}/messages?limit=${Number(opt.limit) || 30}`);
    const chat = messages.filter((m) => m.kind === 'chat');
    console.log(chat.map((m) => `#${m.id} @${m.sender}${m.targets.length ? ` → ${m.targets.map((t) => `@${t}`).join(' ')}` : ''}:\n${m.text}`).join('\n\n') || T('No messages in the room yet'));
  },

  async lang() {
    const want = rest[0];
    if (!want) {
      const up = await health(hubUrl());
      console.log(up ? up.lang : T('AgentRoom is not running ({url})', { url: hubUrl() }));
      return;
    }
    const { lang } = await api('/api/settings', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ lang: want }) });
    LANG = lang;
    console.log(T('Language: {lang}', { lang: lang === 'zh' ? '中文' : 'English' }));
  },

  async prompt() {
    console.log(joinLine(LANG, { cmd: cliCommand(BIN), as: opt.as?.toLowerCase(), room: opt.room }));
  },

  async send() {
    let text = rest.join(' ').trim();
    if (!text && !process.stdin.isTTY) {
      for await (const chunk of process.stdin) text += chunk;
      text = text.trim();
    }
    if (!text) throw new Error(T('Give the message text'));
    const sender = await me(); // null: a person typing in their own terminal
    const roomId = await resolveRoomId(sender);
    const body = { text };
    if (sender) body.sender = sender;
    if (opt.to) body.to = opt.to.split(',').map((s) => s.trim()).filter(Boolean);
    const m = await api(`/api/rooms/${encodeURIComponent(roomId)}/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const woke = m.targets.map((name) => `@${name}`).join(' ');
    console.log(opt.json ? JSON.stringify(m)
      : woke ? T('Sent #{id}, waking: {names}', { id: m.id, names: woke }) : T('Sent #{id} (nobody was @mentioned)', { id: m.id }));
  },

  async inbox() {
    const q = new URLSearchParams({ agent: await meOrFail() });
    if (opt.room) q.set('room', opt.room);
    if (opt.peek) q.set('peek', '1');
    const out = await api(`/api/inbox?${q}`);
    if (opt.json) console.log(JSON.stringify(out));
    else console.log(out.batches.map((b) => b.text).join('\n\n---\n\n') || T('No unread messages'));
  },

  async hook() {
    if (rest[0] !== 'stop') throw new Error(T('Only this is supported: agentroom hook stop --as <name>'));
    const { stopHook } = await import('./bridge.js');
    await stopHook({ url: hubUrl(), agent: needAs(), room: opt.room });
  },

  async channel() {
    const { channelBridge } = await import('./bridge.js');
    await channelBridge({ url: hubUrl(), agent: needAs(), room: opt.room });
  },
};

/** --lang, AGENTROOM_LANG, else the language the running hub is set to. */
async function outputLang() {
  const asked = opt.lang || process.env.AGENTROOM_LANG;
  if (asked) return asked === 'zh' ? 'zh' : 'en';
  // Hooks and bridges must start at once and print nothing of their own.
  if (['hook', 'channel', 'serve'].includes(command)) return 'en';
  return (await health(hubUrl()))?.lang === 'zh' ? 'zh' : 'en';
}

LANG = await outputLang();
if (opt.help || command === 'help') {
  console.log(helpText(LANG));
} else if (!commands[command]) {
  console.error(`${T('Unknown command: {command}', { command })}\n\n${helpText(LANG)}`);
  process.exit(2);
} else {
  commands[command]().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
