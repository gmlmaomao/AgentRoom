// The agentroom command line. Started by bin/agentroom.js.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { baseUrl, cliCommand, loadConfig } from './config.js';
import { joinGuide, joinLine } from './prompts.js';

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

const HELP = `AgentRoom — 让多个 coding agent 和你在同一个房间里协作

最常用：
  agentroom                       启动 Hub（如果还没启动）并打开网页
  agentroom join [房间名]          在一个已打开的 agent 会话里执行：加入房间并打印用法。
                                  不写房间名就加入当前项目目录对应的房间（没有则创建）。
                                  对那个会话说一句「运行 agentroom join，按它输出的说明做」即可。

agent 在房间里用的命令（身份自动识别，也可以用 --as <名字> 指定）：
  agentroom wait [--timeout <秒>]  等到有消息 @ 它为止，然后打印出来
  agentroom send <消息>            往房间里发一条消息（也可以从标准输入读）
  agentroom history [--limit 30]  查看房间最近的消息
  agentroom inbox [--peek]        不等待，直接取走未读消息

Hub：
  agentroom start | stop | status  在后台启动 / 停止 / 查看 Hub
  agentroom serve [--port 4777]    在前台运行 Hub（Ctrl-C 停止）

其他：
  agentroom prompt [--as <名字>] [--room <房间>]   打印那句发给 agent 会话的话
  agentroom setup [--as <名字>]                   把 Hub 配成 agent 的 MCP 服务的做法
  agentroom hook stop --as <名字>                 Claude Code 的 Stop hook
  agentroom channel --as <名字>                   Claude Code channel 桥接（stdio MCP）

通用选项：--room <房间>  --as <名字>  --port <端口>
环境变量：AGENTROOM_URL（Hub 地址，默认 http://127.0.0.1:4777）、AGENTROOM_HOME（数据目录，默认 ~/.agentroom）、AGENTROOM_PORT`;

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
    timeout: { type: 'string' },
    cwd: { type: 'string' },
    display: { type: 'string' },
    limit: { type: 'string' },
    json: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
});

const [command = 'open', ...rest] = positionals;
const hubUrl = () => (process.env.AGENTROOM_URL || `http://127.0.0.1:${opt.port || process.env.AGENTROOM_PORT || 4777}`).replace(/\/$/, '');

async function api(path, init) {
  let res;
  try {
    res = await fetch(hubUrl() + path, init);
  } catch {
    throw new Error(`连不上 Hub（${hubUrl()}）。先运行：agentroom start`);
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}

function needAs() {
  if (!opt.as) throw new Error('请用 --as <名称> 指明是哪个 agent');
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
  if (!name) throw new Error('认不出是哪个 agent 在执行这条命令，请加上 --as <名字>');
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
    if (!hit) throw new Error(`没有这个房间：${opt.room}`);
    return hit.id;
  }
  const mine = member ? rooms.filter((r) => r.members.includes(member)) : rooms;
  if (mine.length === 1) return mine[0].id;
  const real = (d) => { try { return fs.realpathSync(d); } catch { return d; } };
  const here = mine.filter((r) => real(r.cwd) === real(projectDir()));
  if (here.length === 1) return here[0].id;
  if (!mine.length) throw new Error(member ? `@${member} 还不在任何房间里。先执行：agentroom join` : '还没有房间。在网页里新建一个，或在 agent 会话里执行 agentroom join');
  throw new Error(`有多个房间，请用 --room 指定：${mine.map((r) => r.name).join('、')}`);
}

function hubConfig() {
  const overrides = {};
  if (opt.port) overrides.port = Number(opt.port);
  if (opt.host) overrides.host = opt.host;
  const config = loadConfig(overrides);
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) throw new Error(`端口不合法：${opt.port ?? process.env.AGENTROOM_PORT}`);
  return config;
}

/** The hub answering at `url`, as {version, pid, home}, or null. */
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
    console.log(`AgentRoom： ${hubUrl()}
让一个已打开的 agent 会话加入：对它说「${joinLine({ cmd: cliCommand(BIN) })}」`);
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
          ? `AgentRoom 已经在运行：${baseUrl(config)}（进程 ${other.pid}）。直接在浏览器打开即可；要重启先运行 agentroom stop`
          : `端口 ${config.port} 被别的程序占用了。换一个端口：agentroom start --port 4778`);
      }
      throw e;
    }
    const { bins } = app.hub;
    const missing = '未找到（可在成员设置里手动填写路径）';
    console.log(`AgentRoom 已启动，在浏览器打开： ${app.url}`);
    console.log(`  数据目录     ${app.config.home}`);
    console.log(`  Claude Code  ${bins.claude || missing}`);
    console.log(`  Antigravity  ${bins.agy || missing}`);
    console.log(`  Codex        ${bins.codex || missing}`);
    if (!['127.0.0.1', 'localhost', '::1'].includes(app.config.host)) {
      console.log(`  注意：监听地址是 ${app.config.host}，同一网络里的其他机器也能连上，而 Hub 没有登录验证。`);
    }
    fs.writeFileSync(app.config.pidFile, JSON.stringify({ pid: process.pid, url: app.url, startedAt: Date.now() }));
    if (opt.open) openBrowser(app.url);
    let closing = false;
    const stop = async () => {
      if (closing) process.exit(1);
      closing = true;
      console.log('\n正在停止，结束仍在运行的 agent 回合…');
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
      console.log(`AgentRoom 已经在运行：${url}（进程 ${running.pid}）`);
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
      throw new Error(`Hub 没能启动。日志（${config.logFile}）最后几行：\n${logTail(config.logFile) || '（空）'}`);
    }
    console.log(`AgentRoom 已在后台启动，在浏览器打开： ${url}
  进程号  ${up.pid}
  日志    ${config.logFile}
  停止    agentroom stop`);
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
      console.log(`AgentRoom 没有在运行（${url}）`);
      return;
    }
    process.kill(pid, 'SIGTERM');
    for (let i = 0; i < 100 && alive(pid); i++) await sleep(100);
    if (alive(pid)) {
      process.kill(pid, 'SIGKILL');
      console.log(`Hub（进程 ${pid}）没有在 10 秒内退出，已强制结束`);
    } else {
      console.log(`AgentRoom 已停止（进程 ${pid}）`);
    }
    try { fs.rmSync(config.pidFile); } catch { /* removed by the hub itself */ }
  },

  async status() {
    const config = hubConfig();
    const url = baseUrl(config);
    const up = await health(url);
    if (!up) {
      console.log(`AgentRoom 没有在运行（${url}）。启动：agentroom start --open`);
      process.exitCode = 1;
      return;
    }
    const { rooms } = await api('/api/state');
    const busy = rooms.flatMap((r) => r.running.map((a) => `${r.name} · @${a}`));
    console.log(`AgentRoom 正在运行： ${url}
  进程号    ${up.pid}
  数据目录  ${up.home}
  房间      ${rooms.length} 个${busy.length ? `\n  进行中    ${busy.join('、')}` : ''}`);
  },

  async setup() {
    const url = hubUrl();
    const who = opt.as?.toLowerCase();
    // Hooks and MCP configs run without your shell's PATH tweaks, so spell
    // out how to start this very script.
    const self = `node ${JSON.stringify(BIN)}`;
    console.log(`Hub 地址：${url}

【托管模式】不需要任何配置：在 Web 界面里把 Claude Code / Codex / Antigravity 加进房间，
有消息 @ 它们时 Hub 会自动拉起对应的命令行并续上它在该房间的会话。

【接入已打开的会话】给 agent 配上 AgentRoom 的 MCP 服务。服务名请保持 agentroom；
URL 里的 agent=<名称> 决定它在房间里叫什么：

  Claude Code：
    claude mcp add --transport http agentroom "${url}/mcp?agent=${who || 'claude'}"

  Codex（写入 ~/.codex/config.toml）：
    codex mcp add agentroom --url "${url}/mcp?agent=${who || 'codex'}"

  Antigravity（写入 ~/.gemini/config/mcp_config.json）：
    agy mcp add agentroom "${url}/mcp?agent=${who || 'antigravity'}"

  其他支持 MCP 的 agent：把 HTTP MCP 地址设为 ${url}/mcp?agent=<名称>

接入后让 agent 在空闲时调用 room_wait 工具，它就会在有消息 @ 它时立刻醒来。
托管模式下的 Antigravity 也建议执行上面那条 agy mcp add，这样它在回合中能读历史、更新任务板
（Hub 会按回合放行这些工具的权限，不改动你的 Antigravity 设置）。
托管模式下的 Claude Code 和 Codex 不需要：Hub 每个回合都会把房间工具临时带给它们。

【可选：Claude Code 交互式会话的两种增强】
  1) Stop hook：会话每次要停下时检查房间，有 @ 它的新消息就继续处理。
     在 ~/.claude/settings.json 或项目 .claude/settings.json 里加入：
       {"hooks":{"Stop":[{"hooks":[{"type":"command","command":${JSON.stringify(`${self} hook stop --as ${who || 'claude'}`)},"timeout":10}]}]}}
  2) Channel 推送（Claude Code 的研究预览功能）：空闲的会话也能被消息直接唤醒，不必调用 room_wait。
     在项目 .mcp.json 里用 stdio 方式注册（代替上面的 HTTP 方式）：
       {"mcpServers":{"agentroom":{"command":"node","args":[${JSON.stringify(BIN)},"channel","--as","${who || 'claude'}"]}}}
     然后这样启动：claude --dangerously-load-development-channels server:agentroom`);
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
    console.log(joinGuide({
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
        console.log('这段时间没有发给你的消息。再次执行同一条命令继续等待。');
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
        if (e.fatal || ++failures > 20) throw e.fatal ? e : new Error(`连不上 Hub（${hubUrl()}）。请人类执行：agentroom start`);
        await sleep(3000);
        continue;
      }
      if (out.text) {
        console.log(`${out.text}

—— 以上是房间里的新消息。处理发给你（@${as}）的内容；需要回复就用 send 发回房间。处理完后再次执行 wait 继续监听。`);
        return;
      }
    }
  },

  async history() {
    const roomId = await resolveRoomId(await me());
    const { messages } = await api(`/api/rooms/${encodeURIComponent(roomId)}/messages?limit=${Number(opt.limit) || 30}`);
    const chat = messages.filter((m) => m.kind === 'chat');
    console.log(chat.map((m) => `#${m.id} @${m.sender}${m.targets.length ? ` → ${m.targets.map((t) => `@${t}`).join(' ')}` : ''}:\n${m.text}`).join('\n\n') || '房间里还没有消息');
  },

  async prompt() {
    console.log(joinLine({ cmd: cliCommand(BIN), as: opt.as?.toLowerCase(), room: opt.room }));
  },

  async send() {
    let text = rest.join(' ').trim();
    if (!text && !process.stdin.isTTY) {
      for await (const chunk of process.stdin) text += chunk;
      text = text.trim();
    }
    if (!text) throw new Error('请给出消息内容');
    const sender = await me(); // null: a person typing in their own terminal
    const roomId = await resolveRoomId(sender);
    const body = { text };
    if (sender) body.sender = sender;
    if (opt.to) body.to = opt.to.split(',').map((s) => s.trim()).filter(Boolean);
    const m = await api(`/api/rooms/${encodeURIComponent(roomId)}/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    console.log(opt.json ? JSON.stringify(m) : `已发送 #${m.id}${m.targets.length ? `，唤醒：${m.targets.map((t) => `@${t}`).join(' ')}` : '（未 @ 任何人）'}`);
  },

  async inbox() {
    const q = new URLSearchParams({ agent: await meOrFail() });
    if (opt.room) q.set('room', opt.room);
    if (opt.peek) q.set('peek', '1');
    const out = await api(`/api/inbox?${q}`);
    if (opt.json) console.log(JSON.stringify(out));
    else console.log(out.batches.map((b) => b.text).join('\n\n---\n\n') || '没有未读消息');
  },

  async hook() {
    if (rest[0] !== 'stop') throw new Error('目前只支持：agentroom hook stop --as <名称>');
    const { stopHook } = await import('./bridge.js');
    await stopHook({ url: hubUrl(), agent: needAs(), room: opt.room });
  },

  async channel() {
    const { channelBridge } = await import('./bridge.js');
    await channelBridge({ url: hubUrl(), agent: needAs(), room: opt.room });
  },
};

if (opt.help || command === 'help') {
  console.log(HELP);
} else if (!commands[command]) {
  console.error(`未知命令：${command}\n\n${HELP}`);
  process.exit(2);
} else {
  commands[command]().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
