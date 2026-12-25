import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { startHub } from '../src/main.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = path.join(here, 'fake-claude.js');
const FAKE_AGY = path.join(here, 'fake-agy.js');
const FAKE_CODEX = path.join(here, 'fake-codex.js');
const CLI = path.join(here, '..', 'bin', 'agentroom.js');
for (const f of [FAKE_CLAUDE, FAKE_AGY, FAKE_CODEX]) fs.chmodSync(f, 0o755);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

let app;
let tmp;
let log;

async function api(p, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(app.url + p, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

let rpcId = 0;
async function mcp(agent, method, params, room) {
  const q = new URLSearchParams({ agent });
  if (room) q.set('room', room);
  const id = ++rpcId;
  const res = await fetch(`${app.url}/mcp?${q}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  // Like a real MCP client, take either a JSON body or an event stream.
  if (!res.headers.get('content-type').startsWith('text/event-stream')) return (await res.json()).result;
  const frames = (await res.text()).split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
  return frames.find((f) => f.id === id).result;
}
const tool = async (agent, name, args = {}, room) => {
  const r = await mcp(agent, 'tools/call', { name, arguments: args }, room);
  return { text: r.content[0].text, isError: !!r.isError };
};

function readLog() {
  if (!fs.existsSync(log)) return [];
  return fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

/** A fresh room with fake managed agents. `modes` maps agent name -> FAKE_MODE. */
function makeRoom(modes, extra = {}) {
  const { hub } = app;
  const members = ['user'];
  for (const [name, mode] of Object.entries(modes)) {
    const [driver, bin] = mode === 'agy' || mode.startsWith('denied') ? ['agy-cli', FAKE_AGY]
      : mode.startsWith('codex') ? ['codex-cli', FAKE_CODEX] : ['claude-cli', FAKE_CLAUDE];
    hub.saveAgent({ name, display: name, kind: 'custom', driver, config: { bin, env: { FAKE_MODE: mode, FAKE_LOG: log } } });
    members.push(name);
  }
  return hub.createRoom({ name: `room-${Math.random().toString(36).slice(2, 8)}`, cwd: tmp, members, ...extra });
}

const chat = (roomId) => app.hub.history(roomId).filter((m) => m.kind === 'chat');
const idle = (roomId) => until(() => !app.hub.listRooms().find((r) => r.id === roomId).running.length, 'turns to finish');

before(async () => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentroom-test-')));
  log = path.join(tmp, 'fake.log');
  process.env.CLAUDECODE = '1'; // must not leak into the agents the hub starts
  // Most assertions below quote the Chinese texts, so this hub speaks Chinese.
  // The English default has its own tests in "languages".
  app = await startHub({ home: tmp, dbFile: ':memory:', port: 0, lang: 'zh', bins: { claude: FAKE_CLAUDE, agy: FAKE_AGY, codex: FAKE_CODEX } });
});

after(async () => {
  await app.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('who a message wakes', () => {
  test('a human speaks to every agent; an agent speaks to nobody unless it mentions', () => {
    const { hub } = app;
    hub.saveAgent({ name: 'a1', driver: 'attached' });
    hub.saveAgent({ name: 'a2', driver: 'attached' });
    const room = hub.createRoom({ name: 'targets', cwd: tmp, members: ['user', 'a1', 'a2'] });
    assert.deepEqual(hub.postMessage({ roomId: room.id, sender: 'user', text: 'hello' }).targets, ['a1', 'a2']);
    assert.deepEqual(hub.postMessage({ roomId: room.id, sender: 'user', text: '@a2 only you' }).targets, ['a2']);
    assert.deepEqual(hub.postMessage({ roomId: room.id, sender: 'a1', text: 'done, thanks' }).targets, []);
    assert.deepEqual(hub.postMessage({ roomId: room.id, sender: 'a1', text: '@a2请看一下这个文件' }).targets, ['a2']);
    assert.deepEqual(hub.postMessage({ roomId: room.id, sender: 'a1', text: 'question', to: ['user'] }).targets, ['user']);
    assert.deepEqual(hub.postMessage({ roomId: room.id, sender: 'a1', text: '@all sync up' }).targets, ['user', 'a2']);
    assert.deepEqual(hub.postMessage({ roomId: room.id, sender: 'a1', text: 'mail bob@a2.com, use @a2x/pkg' }).targets, []);
    assert.deepEqual(hub.postMessage({ roomId: room.id, sender: 'a1', text: '@a1 note to self' }).targets, []);
  });
});

describe('managed turns', () => {
  test('a message wakes the agent, its reply is posted, and the next turn resumes the session', async () => {
    const room = makeRoom({ m1: 'echo' });
    app.hub.postMessage({ roomId: room.id, sender: 'user', text: 'first task' });
    await until(() => chat(room.id).length === 2, 'the reply');
    const [, reply] = chat(room.id);
    assert.equal(reply.sender, 'm1');
    assert.equal(reply.text, 'echo from m1');
    assert.ok(reply.turnId);

    const turn = app.hub.getTurn(reply.turnId);
    assert.equal(turn.status, 'done');
    assert.equal(turn.costUsd, 0.01);
    const kinds = app.hub.turnActivity(turn.id).map((a) => `${a.kind}:${a.label}`);
    assert.deepEqual(kinds, ['info:会话就绪', 'tool:Bash']);

    const first = readLog().at(-1);
    assert.equal(first.cwd, tmp);
    assert.equal(first.claudecode, null, 'CLAUDECODE leaked into the agent');
    assert.ok(first.args.includes('--session-id'));
    assert.match(first.prompt, /first task/);
    assert.match(first.args[first.args.indexOf('--append-system-prompt') + 1], /Your name in this room is @m1/);
    const session = first.args[first.args.indexOf('--session-id') + 1];
    assert.equal(app.hub.member(room.id, 'm1').sessionRef, session);

    await idle(room.id);
    app.hub.postMessage({ roomId: room.id, sender: 'user', text: 'second task' });
    await until(() => chat(room.id).length === 4, 'the second reply');
    const second = readLog().at(-1);
    assert.equal(second.args[second.args.indexOf('--resume') + 1], session);
    assert.match(second.prompt, /second task/);
    // The CLI reported a session total of 0.04; this turn's share is 0.03.
    assert.ok(Math.abs(app.hub.getTurn(chat(room.id)[3].turnId).costUsd - 0.03) < 1e-9);
    assert.doesNotMatch(second.prompt, /first task/, 'already-seen messages were delivered again');
  });

  test('[silent] posts nothing; a failed turn is reported and can be retried', async () => {
    const quiet = makeRoom({ m2: 'silent' });
    app.hub.postMessage({ roomId: quiet.id, sender: 'user', text: 'anything?' });
    await until(() => app.hub.turns(quiet.id)[0]?.status === 'done', 'the silent turn');
    assert.equal(chat(quiet.id).length, 1);

    const bad = makeRoom({ m3: 'fail' });
    app.hub.postMessage({ roomId: bad.id, sender: 'user', text: 'try' });
    await until(() => app.hub.turns(bad.id)[0]?.status === 'error', 'the failed turn');
    const sys = app.hub.history(bad.id).find((m) => m.kind === 'system');
    assert.match(sys.text, /@m3 这一回合没有完成：boom/);
    assert.equal(app.hub.unread(bad.id, 'm3').length, 0);
    app.hub.retryTurn(app.hub.turns(bad.id)[0].id);
    await until(() => app.hub.turns(bad.id).length === 2 && app.hub.turns(bad.id)[1].status === 'error', 'the retried turn');
  });

  test('a session the CLI has forgotten is replaced by a fresh one', async () => {
    const room = makeRoom({ m4: 'stale' });
    app.store.run('UPDATE members SET session_ref=? WHERE room_id=? AND agent=?', 'gone-session', room.id, 'm4');
    app.hub.postMessage({ roomId: room.id, sender: 'user', text: 'hi' });
    await until(() => chat(room.id).length === 2, 'the reply after a retry');
    const ref = app.hub.member(room.id, 'm4').sessionRef;
    assert.ok(ref && ref !== 'gone-session');
  });

  test('messages that arrive mid-turn start another turn; cancel stops a turn', async () => {
    const room = makeRoom({ m5: 'slow' });
    app.hub.postMessage({ roomId: room.id, sender: 'user', text: 'one' });
    const turn = await until(() => app.hub.turns(room.id)[0], 'the turn');
    app.hub.postMessage({ roomId: room.id, sender: 'user', text: 'two' });
    assert.equal(app.hub.turns(room.id).length, 1, 'a second turn started while the first was running');
    assert.equal(app.hub.membersDetailed(room.id).find((m) => m.agent === 'm5').pending, 1);
    await until(() => app.hub.turnActivity(turn.id).length >= 2, 'the agent to be up');
    app.hub.cancelTurn(turn.id);
    await until(() => app.hub.getTurn(turn.id).status === 'cancelled', 'the cancel');
    const next = await until(() => app.hub.turns(room.id)[1], 'the follow-up turn');
    app.hub.cancelTurn(next.id);
    await idle(room.id);
  });

  test('two agents that keep waking each other are paused at the hop limit', async () => {
    const room = makeRoom({ ping: 'mention:pong', pong: 'mention:ping' });
    app.hub.updateRoom(room.id, { hopLimit: 4 });
    app.hub.postMessage({ roomId: room.id, sender: 'user', text: '@ping start' });
    await until(() => app.hub.getRoom(room.id).paused, 'the pause');
    await idle(room.id);
    assert.equal(app.hub.getRoom(room.id).pauseReason, 'hop_limit');
    const n = chat(room.id).length;
    assert.equal(n, 6, 'user + 5 agent messages: the fifth hop trips the limit of 4');
    await sleep(300);
    assert.equal(chat(room.id).length, n, 'agents kept talking after the pause');
    // Resuming delivers the message that was held back.
    app.hub.updateRoom(room.id, { hopLimit: 500, paused: false });
    await until(() => chat(room.id).length > n, 'the conversation to resume');
    app.hub.setPaused(room.id, true, 'manual');
    await idle(room.id);
  });

  test('the Antigravity driver resumes by conversation id and carries the protocol in the first prompt', async () => {
    const room = makeRoom({ g1: 'agy' });
    app.hub.postMessage({ roomId: room.id, sender: 'user', text: 'hello agy' });
    await until(() => chat(room.id).length === 2, 'the agy reply');
    assert.equal(chat(room.id)[1].text, 'reply from agy');
    assert.equal(app.hub.member(room.id, 'g1').sessionRef, 'conv-new');
    const labels = app.hub.turnActivity(chat(room.id)[1].turnId).map((a) => `${a.kind}:${a.label}:${a.detail}`);
    assert.deepEqual(labels, ['info:会话就绪:accept-edits', 'tool:read_file:/tmp/notes.md', 'text:说明:reply from agy']);
    const first = readLog().at(-1);
    assert.match(first.prompt, /Your name in this room is @g1/);
    assert.equal(first.args.at(-2), '-p');

    await idle(room.id);
    app.hub.postMessage({ roomId: room.id, sender: 'user', text: 'again' });
    await until(() => chat(room.id).length === 4, 'the second agy reply');
    const second = readLog().at(-1);
    assert.equal(second.args[second.args.indexOf('--conversation') + 1], 'conv-new');
    assert.doesNotMatch(second.prompt, /Your name in this room/);
    // Headless agy denies MCP calls unless a rule allows them.
    assert.deepEqual(JSON.parse(second.args[second.args.indexOf('--settings') + 1]), { permissions: { allow: ['mcp(agentroom/*)'] } });
  });

  test('an Antigravity turn that stops at a permission prompt is asked once to carry on without', async () => {
    const once = makeRoom({ g3: 'denied-once' });
    const before = readLog().length;
    app.hub.postMessage({ roomId: once.id, sender: 'user', text: 'review it' });
    await until(() => chat(once.id).length === 2, 'the reply after carrying on');
    assert.equal(chat(once.id)[1].text, 'reply from agy');
    assert.equal(app.hub.turns(once.id).length, 1, 'the follow-up is part of the same turn');
    assert.equal(app.hub.turns(once.id)[0].status, 'done');
    const runs = readLog().slice(before);
    assert.equal(runs.length, 2);
    assert.equal(runs[1].args[runs[1].args.indexOf('--conversation') + 1], 'conv-new');
    assert.match(runs[1].prompt, /\(mcp\) was denied automatically/);
    assert.doesNotMatch(runs[1].prompt, /review it/, 'the messages were delivered twice');
    const notes = app.hub.turnActivity(app.hub.turns(once.id)[0].id).filter((a) => a.label === '有操作被自动拒绝');
    assert.equal(notes.length, 1);

    // It stops again on the follow-up: now the turn fails and says why.
    const room = makeRoom({ g2: 'denied' });
    app.hub.postMessage({ roomId: room.id, sender: 'user', text: 'list rooms' });
    await until(() => app.hub.turns(room.id)[0]?.status === 'error', 'the denied turn');
    const turn = app.hub.turns(room.id)[0];
    assert.match(turn.error, /有操作需要权限（mcp）/);
    const acts = app.hub.turnActivity(turn.id).map((a) => `${a.kind}:${a.label}:${a.detail}`);
    assert.ok(acts.includes('tool:agentroom · room_list:'), acts.join(' | '));
    assert.ok(acts.includes('error:agentroom · room_list 失败:permission check failed for mcp "agentroom/room_list"'), acts.join(' | '));
    assert.match(app.hub.history(room.id).find((m) => m.kind === 'system').text, /@g2 这一回合没有完成/);
  });

  test('the Codex driver passes the room rules and tools per run and resumes by thread id', async () => {
    const room = makeRoom({ c1: 'codex' });
    app.hub.postMessage({ roomId: room.id, sender: 'user', text: 'hello codex' });
    await until(() => chat(room.id).length === 2, 'the codex reply');
    assert.equal(chat(room.id)[1].text, 'reply from codex', 'only the final answer is the reply');
    assert.equal(app.hub.member(room.id, 'c1').sessionRef, 'thread-new');
    const acts = app.hub.turnActivity(chat(room.id)[1].turnId).map((a) => `${a.kind}:${a.label}:${a.detail}`);
    assert.deepEqual(acts, [
      'info:会话就绪:',
      'text:说明:Looking at the notes first.',
      'tool:shell:cat notes.md',
      'error:命令退出码 1:cat: notes.md: No such file or directory',
      'tool:agentroom · task_create:write notes',
      'tool:修改文件:add notes.md',
      'info:用量:输入 32.9k（其中缓存 27.5k） · 输出 53 tokens',
    ]);

    const first = readLog().at(-1);
    const conf = (a, k) => a.filter((x, i) => a[i - 1] === '-c' && x.startsWith(`${k}=`)).map((x) => JSON.parse(x.slice(k.length + 1)))[0];
    assert.deepEqual(first.args.slice(0, 3), ['exec', '--json', '--skip-git-repo-check']);
    assert.equal(first.args.at(-1), '-', 'the prompt goes in on stdin');
    assert.match(first.prompt, /hello codex/);
    assert.doesNotMatch(first.prompt, /Your name in this room/, 'the rules ride in developer_instructions, not the prompt');
    assert.match(conf(first.args, 'developer_instructions'), /Your name in this room is @c1/);
    assert.equal(conf(first.args, 'sandbox_mode'), 'workspace-write');
    assert.equal(conf(first.args, 'mcp_servers.agentroom.url'), `${app.url}/mcp?agent=c1&room=${room.id}`);
    assert.equal(first.cwd, tmp);
    assert.ok(first.path.split(path.delimiter).includes(path.dirname(process.execPath)), 'node is not on the PATH of the CLI');

    await idle(room.id);
    app.hub.saveAgent({ name: 'c1', config: { bin: FAKE_CODEX, model: 'gpt-x', effort: 'low', permissionMode: 'read-only', env: { FAKE_MODE: 'codex', FAKE_LOG: log } } });
    app.hub.postMessage({ roomId: room.id, sender: 'user', text: 'again' });
    await until(() => chat(room.id).length === 4, 'the second codex reply');
    const second = readLog().at(-1);
    assert.deepEqual(second.args.slice(0, 2), ['exec', 'resume']);
    assert.deepEqual(second.args.slice(-2), ['thread-new', '-']);
    assert.equal(second.args[second.args.indexOf('-m') + 1], 'gpt-x');
    assert.equal(conf(second.args, 'model_reasoning_effort'), 'low');
    assert.equal(conf(second.args, 'sandbox_mode'), 'read-only');
  });

  test('Codex: a reply without phases, a failed turn, and a forgotten thread', async () => {
    const plain = makeRoom({ c2: 'codex-nophase' });
    app.hub.postMessage({ roomId: plain.id, sender: 'user', text: 'hi' });
    await until(() => chat(plain.id).length === 2, 'the reply');
    assert.equal(chat(plain.id)[1].text, 'reply from codex', 'the last message is the reply');
    const acts = app.hub.turnActivity(chat(plain.id)[1].turnId).map((a) => `${a.kind}:${a.detail}`);
    assert.ok(acts.includes('text:Looking at the notes first.'), acts.join(' | '));

    const bad = makeRoom({ c3: 'codex-fail' });
    app.hub.postMessage({ roomId: bad.id, sender: 'user', text: 'hi' });
    await until(() => app.hub.turns(bad.id)[0]?.status === 'error', 'the failed turn');
    assert.equal(app.hub.turns(bad.id)[0].error, 'stream disconnected before completion');

    const stale = makeRoom({ c4: 'codex' });
    app.store.run('UPDATE members SET session_ref=? WHERE room_id=? AND agent=?', 'gone-thread', stale.id, 'c4');
    app.hub.postMessage({ roomId: stale.id, sender: 'user', text: 'hi' });
    await until(() => chat(stale.id).length === 2, 'the reply after a fresh start');
    assert.equal(app.hub.member(stale.id, 'c4').sessionRef, 'thread-new');
  });

  test('three different agents hand work around the room', async () => {
    const { hub } = app;
    const env = (mode) => ({ FAKE_MODE: mode, FAKE_LOG: log });
    hub.saveAgent({ name: 't-claude', driver: 'claude-cli', config: { bin: FAKE_CLAUDE, env: env('mention:t-codex') } });
    hub.saveAgent({ name: 't-codex', driver: 'codex-cli', config: { bin: FAKE_CODEX, env: env('codex') } });
    hub.saveAgent({ name: 't-agy', driver: 'agy-cli', config: { bin: FAKE_AGY, env: env('agy') } });
    const room = hub.createRoom({ name: 'trio', cwd: tmp, members: ['user', 't-claude', 't-codex', 't-agy'] });
    hub.postMessage({ roomId: room.id, sender: 'user', text: '@t-claude kick off' });
    await until(() => chat(room.id).length === 3, 'claude and then codex to reply');
    await idle(room.id);
    assert.deepEqual(chat(room.id).map((m) => m.sender), ['user', 't-claude', 't-codex']);
    assert.equal(hub.turns(room.id).length, 2, 'antigravity was not addressed and must stay asleep');
    hub.postMessage({ roomId: room.id, sender: 'user', text: 'everyone: status?' });
    await until(() => chat(room.id).length >= 7, 'all three to answer');
    await idle(room.id);
    assert.deepEqual(chat(room.id).slice(4).map((m) => m.sender).sort().slice(0, 3), ['t-agy', 't-claude', 't-codex']);
    hub.setPaused(room.id, true, 'manual');
  });
});

describe('default agents', () => {
  test('one agent per installed CLI, offered once', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentroom-seed-'));
    try {
      let hub2 = await startHub({ home, port: 0, bins: { claude: FAKE_CLAUDE, agy: null, codex: null } });
      assert.deepEqual(hub2.hub.listAgents().map((a) => a.name), ['user', 'claude']);
      await hub2.close();
      // Codex gets installed later; the user deleted claude in the meantime.
      hub2 = await startHub({ home, port: 0, bins: { claude: FAKE_CLAUDE, agy: null, codex: FAKE_CODEX } });
      hub2.hub.deleteAgent('claude');
      assert.deepEqual(hub2.hub.listAgents().map((a) => `${a.name}:${a.driver}`), ['user:human', 'codex:codex-cli']);
      await hub2.close();
      hub2 = await startHub({ home, port: 0, bins: { claude: FAKE_CLAUDE, agy: null, codex: FAKE_CODEX } });
      assert.deepEqual(hub2.hub.listAgents().map((a) => a.name), ['user', 'codex'], 'a deleted default came back');
      await hub2.close();
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('MCP interface for attached agents', () => {
  test('handshake and tool list', async () => {
    const init = await mcp('att1', 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
    assert.equal(init.protocolVersion, '2025-06-18');
    assert.match(init.instructions, /You are @att1/);
    const { tools } = await mcp('att1', 'tools/list');
    assert.ok(tools.find((t) => t.name === 'room_wait'));
    const res = await fetch(`${app.url}/mcp?agent=att1`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    assert.equal(res.status, 202);
    assert.equal((await fetch(`${app.url}/mcp?agent=att1`)).status, 405);
  });

  test('room_wait wakes the moment a message is addressed to the agent', async () => {
    const { hub } = app;
    const room = hub.createRoom({ name: 'attached', cwd: tmp, members: ['user'] });
    // Naming the room joins it and registers the unknown caller.
    assert.match((await tool('att2', 'room_members', { room: 'attached' })).text, /@att2 \(you\)/);
    assert.equal(hub.getAgent('att2').driver, 'attached');
    await tool('att3', 'room_members', { room: room.id });

    const waiting = tool('att2', 'room_wait', { timeout_seconds: 20 });
    await until(() => hub.membersDetailed(room.id).find((m) => m.agent === 'att2').status === 'listening', 'att2 to listen');
    const t0 = Date.now();
    const sent = await tool('att3', 'room_send', { text: 'context for everyone' });
    assert.match(sent.text, /addressed to nobody/);
    await sleep(100);
    assert.equal(hub.waiters.size, 1, 'an unaddressed agent message must not wake a listener');
    await tool('att3', 'room_send', { text: '@att2 please review src/a.js' });
    const got = await waiting;
    assert.ok(Date.now() - t0 < 3000);
    assert.match(got.text, /context for everyone/);
    assert.match(got.text, /@att3 → @att2 \(addressed to you\):\n@att2 please review/);
    assert.equal((await tool('att2', 'room_read')).text, 'No unread messages.');

    const empty = await tool('att2', 'room_wait', { timeout_seconds: 1 });
    assert.match(empty.text, /No message for you in the last 1 seconds/);
    assert.equal(hub.waiters.size, 0);
  });

  test('room_wait answers as an event stream so a long wait is not cut off', async () => {
    const { hub } = app;
    const room = hub.createRoom({ name: 'stream', cwd: tmp, members: ['user'] });
    await tool('att5', 'room_members', { room: room.id });
    const res = await fetch(`${app.url}/mcp?agent=att5`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'tools/call', params: { name: 'room_wait', arguments: { room: room.id, timeout_seconds: 30 } } }),
    });
    // The headers are back although nothing has been delivered yet.
    assert.equal(res.headers.get('content-type'), 'text/event-stream');
    assert.equal(hub.membersDetailed(room.id).find((m) => m.agent === 'att5').status, 'listening');
    hub.postMessage({ roomId: room.id, sender: 'user', text: 'streamed hello' });
    const body = await res.text();
    const data = JSON.parse(body.split('\n').find((l) => l.startsWith('data: ')).slice(6));
    assert.equal(data.id, 77);
    assert.match(data.result.content[0].text, /streamed hello/);

    // Without "text/event-stream" in Accept the reply is plain JSON and the
    // wait is capped, since nothing can be sent before the answer.
    const plain = await fetch(`${app.url}/mcp?agent=att5`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 78, method: 'tools/call', params: { name: 'room_wait', arguments: { room: room.id, timeout_seconds: 1 } } }),
    });
    assert.match(plain.headers.get('content-type'), /application\/json/);
    assert.equal((await plain.json()).id, 78);
  });

  test('tasks, history, and errors', async () => {
    const room = app.hub.createRoom({ name: 'board', cwd: tmp, members: ['user'] });
    await tool('att4', 'room_send', { text: 'kickoff', room: room.id });
    assert.match((await tool('att4', 'task_create', { title: 'write API', assignee: 'att4' }, room.id)).text, /Created task #\d+ \[todo\] write API — @att4/);
    const id = app.hub.tasks(room.id)[0].id;
    assert.match((await tool('att4', 'task_update', { id, status: 'done' })).text, /\[done\]/);
    assert.match((await tool('att4', 'task_list', {}, room.id)).text, /\[done\] write API/);
    assert.match((await tool('att4', 'room_history', {}, room.id)).text, /kickoff/);
    assert.ok((await tool('att4', 'room_send', { text: 'x', room: 'nope' })).isError);
    assert.ok((await tool('user', 'room_send', { text: 'x', room: room.id })).isError, 'an agent must not speak as the human');
    assert.ok((await tool('att4', 'task_update', { id, status: 'bogus' })).isError);
  });

  test('a hub-run turn is not offered room_wait', async () => {
    const room = makeRoom({ m6: 'slow' });
    assert.ok((await mcp('m6', 'tools/list')).tools.find((t) => t.name === 'room_wait'), 'offered while idle');
    app.hub.postMessage({ roomId: room.id, sender: 'user', text: 'go' });
    const turn = await until(() => app.hub.turns(room.id)[0], 'the turn');
    const { tools } = await mcp('m6', 'tools/list', undefined, room.id);
    assert.ok(!tools.find((t) => t.name === 'room_wait'));
    // An agent configured once, without a room in its URL, is recognised too.
    assert.ok(!(await mcp('m6', 'tools/list')).tools.find((t) => t.name === 'room_wait'));
    assert.match((await mcp('m6', 'initialize', { protocolVersion: '2025-06-18' })).instructions, /The hub started this turn/);
    const sent = await tool('m6', 'room_send', { text: 'interim note' }, room.id);
    assert.ok(!sent.isError);
    assert.equal(chat(room.id).at(-1).turnId, turn.id);
    app.hub.cancelTurn(turn.id);
    await idle(room.id);
  });
});

describe('HTTP surface', () => {
  test('refuses other origins and other hosts', async () => {
    const post = (headers) => api('/api/rooms', { method: 'POST', body: { name: 'x', cwd: tmp }, headers });
    assert.equal((await post({ origin: 'https://evil.example' })).status, 403);
    assert.equal((await post({ origin: app.url })).status, 200);
    const raw = await new Promise((resolve, reject) => {
      // fetch() will not send a forged Host header, so speak HTTP by hand.
      import('node:http').then(({ request }) => {
        const req = request({ host: '127.0.0.1', port: app.config.port, path: '/api/state', headers: { host: 'evil.example' } }, (res) => resolve(res.statusCode));
        req.on('error', reject);
        req.end();
      });
    });
    assert.equal(raw, 403);
  });

  test('REST round trip and the event stream', async () => {
    const res = await fetch(`${app.url}/api/events`);
    const reader = res.body.getReader();
    const seen = [];
    (async () => {
      const dec = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        for (const line of dec.decode(value).split('\n')) if (line.startsWith('data: ')) seen.push(JSON.parse(line.slice(6)));
      }
    })().catch(() => {});

    const room = (await api('/api/rooms', { method: 'POST', body: { name: 'rest', cwd: tmp, members: ['user'] } })).body;
    assert.equal((await api('/api/rooms', { method: 'POST', body: { name: 'bad', cwd: '/no/such/dir' } })).status, 400);
    const msg = (await api(`/api/rooms/${room.id}/messages`, { method: 'POST', body: { text: 'hi there' } })).body;
    assert.equal(msg.sender, 'user');
    const snap = (await api(`/api/rooms/${room.id}`)).body;
    assert.equal(snap.messages.length, 1);
    assert.equal(snap.members[0].status, 'human');
    await until(() => seen.some((e) => e.type === 'message' && e.message.id === msg.id), 'the message event');
    assert.ok(seen.some((e) => e.type === 'rooms'));
    await reader.cancel();
    assert.equal((await api(`/api/rooms/${room.id}`, { method: 'DELETE' })).status, 200);
    assert.equal((await api(`/api/rooms/${room.id}`)).status, 404);
    assert.equal((await api('/../package.json')).status, 404);
  });
});

describe('pieces that run in the agent\'s own session', () => {
  // A shell that no agent CLI started, unless `env` adds one's marks.
  const shellEnv = (extra = {}) => {
    const env = { ...process.env, AGENTROOM_URL: app.url };
    for (const k of Object.keys(env)) if (/^(CLAUDECODE$|CLAUDE_CODE_|CODEX_|ANTIGRAVITY_|AGENTROOM_LANG$)/.test(k)) delete env[k];
    return { ...env, ...extra };
  };
  const run = (args, input = '', { env, cwd } = {}) => new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: shellEnv(env), cwd });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('close', (code) => resolve({ code, out }));
    child.stdin.end(input);
  });

  test('the Stop hook blocks only when something is addressed to the agent', async () => {
    const { hub } = app;
    hub.saveAgent({ name: 'hk', driver: 'attached' });
    const room = hub.createRoom({ name: 'hook', cwd: tmp, members: ['user', 'hk'] });
    const payload = JSON.stringify({ hook_event_name: 'Stop', stop_hook_active: false });
    assert.deepEqual(await run(['hook', 'stop', '--as', 'hk'], payload), { code: 0, out: '' });
    hub.postMessage({ roomId: room.id, sender: 'user', text: 'please also update the README' });
    const blocked = await run(['hook', 'stop', '--as', 'hk'], payload);
    const decision = JSON.parse(blocked.out);
    assert.equal(decision.decision, 'block');
    assert.match(decision.reason, /please also update the README/);
    assert.deepEqual(await run(['hook', 'stop', '--as', 'hk'], payload), { code: 0, out: '' }, 'delivered twice');
  });

  test('join, wait and send: an open session takes part with nothing but shell commands', async () => {
    const { hub } = app;
    const joined = await run(['join', '--as', 'sh1', '--room', 'shell-room', '--cwd', tmp]);
    assert.equal(joined.code, 0);
    assert.match(joined.out, /已创建并加入房间「shell-room」，你在这里的名字是 @sh1。/);
    assert.match(joined.out, /^ {2}\S.* wait --as sh1$/m, 'an unmarked shell has to keep saying who it is');
    const room = hub.findRoom('shell-room');
    assert.equal(room.cwd, tmp);
    assert.equal(hub.getAgent('sh1').driver, 'attached');
    assert.match((await run(['join', '--as', 'sh2', '--room', 'shell-room'])).out, /已加入房间「shell-room」[\s\S]*@sh1/);
    assert.deepEqual(hub.membersDetailed(room.id).map((m) => m.agent), ['user', 'sh1', 'sh2']);
    assert.equal((await run(['join', '--as', 'user', '--room', 'shell-room'])).code, 1, 'an agent took the human\'s name');

    const idle = await run(['wait', '--as', 'sh1', '--room', 'shell-room', '--timeout', '1']);
    assert.match(idle.out, /没有发给你的消息/);

    // The command blocks, the member shows as listening, and a mention ends the wait.
    const waiting = run(['wait', '--as', 'sh1', '--room', 'shell-room']);
    await until(() => hub.membersDetailed(room.id).find((m) => m.agent === 'sh1').status === 'listening', 'the wait to start');
    const sent = await run(['send', '--as', 'sh2', '--room', 'shell-room'], '@sh1 please review\nthe second line');
    assert.match(sent.out, /唤醒：@sh1/);
    const got = await waiting;
    assert.equal(got.code, 0);
    assert.match(got.out, /@sh2 → @sh1 \(addressed to you\):\n@sh1 please review\nthe second line/);
    assert.match(got.out, /再次执行 wait 继续监听/);
    assert.equal(hub.unread(room.id, 'sh1').length, 0);
    await until(() => hub.membersDetailed(room.id).find((m) => m.agent === 'sh1').status !== 'listening', 'the wait to end');

    // A message that arrived while nobody was waiting is handed over at once.
    hub.postMessage({ roomId: room.id, sender: 'user', text: '@sh2 status?' });
    assert.match((await run(['wait', '--as', 'sh2', '--room', 'shell-room'])).out, /@sh2 status\?/);
    assert.match((await run(['history', '--room', 'shell-room'])).out, /#\d+ @sh2 → @sh1:\n@sh1 please review/);
  });

  test('agentroom join with no arguments: named after its CLI, in the room of its directory', async () => {
    const { hub } = app;
    const proj = path.join(tmp, 'solo-proj');
    fs.mkdirSync(proj);
    const claudeA = { env: { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'sess-a' }, cwd: proj };
    const codexB = { env: { CODEX_THREAD_ID: 'thread-b' }, cwd: proj };

    const a = await run(['join'], '', claudeA);
    assert.match(a.out, /已创建并加入房间「solo-proj」，你在这里的名字是 @cc。/);
    assert.match(a.out, /^ {2}\S.* wait$/m, 'a session the hub can recognise needs no --as');
    const b = await run(['join'], '', codexB);
    assert.match(b.out, /已加入房间「solo-proj」，你在这里的名字是 @cx。\n其他成员：@user（人类，项目负责人）、@cc（Claude 会话）/);
    const room = hub.findRoom('solo-proj');
    assert.equal(room.cwd, proj);
    assert.deepEqual(hub.membersDetailed(room.id).map((m) => `${m.agent}:${m.driver}`), ['user:human', 'cc:attached', 'cx:attached']);

    // The same conversation keeps its name; a second Claude conversation gets its own.
    assert.match((await run(['join'], '', claudeA)).out, /已加入房间「solo-proj」，你在这里的名字是 @cc。/);
    const c = await run(['join'], '', { env: { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'sess-c' }, cwd: proj });
    assert.match(c.out, /你在这里的名字是 @cc2。/);
    assert.equal(hub.getAgent('cc2').display, 'Claude 会话 2');
    // Antigravity marks its shells too; subagents share the root conversation.
    const g = await run(['join'], '', { env: { ANTIGRAVITY_AGENT: '1', ANTIGRAVITY_CONVERSATION_ID: 'sub', ANTIGRAVITY_ROOT_CONVERSATION_ID: 'root' }, cwd: proj });
    assert.match(g.out, /你在这里的名字是 @agy。/);

    // wait and send work out who is calling, and in which room, by themselves.
    const waiting = run(['wait'], '', claudeA);
    await until(() => hub.membersDetailed(room.id).find((m) => m.agent === 'cc').status === 'listening', 'cc to listen');
    assert.match((await run(['send', '@cc ping from codex'], '', codexB)).out, /唤醒：@cc/);
    assert.match((await waiting).out, /@cx → @cc \(addressed to you\):\n@cc ping from codex/);

    // A conversation that never joined, and a shell nobody marked.
    assert.equal((await run(['wait'], '', { env: { CODEX_THREAD_ID: 'thread-never' }, cwd: proj })).code, 1);
    assert.equal((await run(['join'], '', { cwd: proj })).code, 1);
    // A named room takes a session elsewhere, whatever its directory.
    assert.match((await run(['join', 'shell-room'], '', codexB)).out, /已加入房间「shell-room」，你在这里的名字是 @cx。/);
  });

  test('the line a person sends to an open session; the web UI serves the same one', async () => {
    const printed = await run(['prompt', '--as', 'sh9', '--room', 'my room']);
    assert.match(printed.out, /^在终端运行 `(agentroom|node ".*bin\/agentroom\.js") join "my room" --as sh9`，然后按它输出的说明做。\n$/);
    assert.match((await run(['prompt'])).out, /^在终端运行 `\S.* join`，/);
    const served = await api('/api/prompt?agent=sh9&room=my%20room');
    assert.equal(served.status, 200);
    assert.equal(served.body.text, printed.out.trim());
  });

  test('the hook stays silent when the hub is down', async () => {
    const child = spawn(process.execPath, [CLI, 'hook', 'stop', '--as', 'hk'], { env: { ...process.env, AGENTROOM_URL: 'http://127.0.0.1:9' } });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stdin.end('{}');
    const code = await new Promise((r) => child.on('close', r));
    assert.deepEqual({ code, out }, { code: 0, out: '' });
  });

  test('the channel bridge proxies tools and pushes messages as channel events', async () => {
    const { hub } = app;
    hub.saveAgent({ name: 'ch', driver: 'attached' });
    const room = hub.createRoom({ name: 'channel', cwd: tmp, members: ['user', 'ch'] });
    const child = spawn(process.execPath, [CLI, 'channel', '--as', 'ch'], { env: { ...process.env, AGENTROOM_URL: app.url } });
    const lines = [];
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        lines.push(JSON.parse(buf.slice(0, i)));
        buf = buf.slice(i + 1);
      }
    });
    const sendLine = (o) => child.stdin.write(`${JSON.stringify(o)}\n`);
    try {
      sendLine({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
      const init = await until(() => lines.find((l) => l.id === 1), 'initialize');
      assert.deepEqual(init.result.capabilities.experimental, { 'claude/channel': {} });
      sendLine({ jsonrpc: '2.0', method: 'notifications/initialized' });
      sendLine({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
      const list = await until(() => lines.find((l) => l.id === 2), 'tools/list');
      assert.ok(list.result.tools.find((t) => t.name === 'room_send'));
      await until(() => hub.membersDetailed(room.id).find((m) => m.agent === 'ch').status === 'listening', 'the bridge to attach');

      hub.postMessage({ roomId: room.id, sender: 'user', text: 'wake up, ch' });
      const pushed = await until(() => lines.find((l) => l.method === 'notifications/claude/channel'), 'the channel event');
      assert.match(pushed.params.content, /wake up, ch/);
      assert.deepEqual(pushed.params.meta, { room: room.id, room_name: 'channel', count: '1', from: 'user' });
      assert.equal(hub.unread(room.id, 'ch').length, 0);

      sendLine({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'room_send', arguments: { text: 'on it' } } });
      await until(() => lines.find((l) => l.id === 3), 'the tool call');
      assert.equal(chat(room.id).at(-1).text, 'on it');
    } finally {
      child.stdin.end();
      await new Promise((r) => child.on('close', r));
    }
    await until(() => hub.membersDetailed(room.id).find((m) => m.agent === 'ch').status !== 'listening', 'the bridge to detach');
  });
});

describe('running the hub in the background', () => {
  test('start, status and stop; a second start finds the first', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentroom-daemon-'));
    // A port the test hub is not on. Ask the OS for a free one, then release it.
    const probe = await startHub({ home: path.join(home, 'probe'), dbFile: ':memory:', port: 0, bins: {} });
    const port = String(new URL(probe.url).port);
    await probe.close();
    const env = { ...process.env, AGENTROOM_HOME: home, AGENTROOM_PORT: port, AGENTROOM_LANG: 'zh' };
    delete env.AGENTROOM_URL;
    const cli = (...args) => new Promise((resolve) => {
      const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { out += d; });
      child.on('close', (code) => resolve({ code, out }));
    });
    try {
      const down = await cli('status');
      assert.equal(down.code, 1);
      assert.match(down.out, /没有在运行/);

      const started = await cli('start');
      assert.equal(started.code, 0, started.out);
      assert.match(started.out, new RegExp(`已在后台启动，在浏览器打开： http://127\\.0\\.0\\.1:${port}`));
      const health = await (await fetch(`http://127.0.0.1:${port}/api/health`)).json();
      assert.equal(fs.realpathSync(health.home), fs.realpathSync(home));
      assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'hub.json'), 'utf8')).pid, health.pid);
      assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 200, 'the web UI is not served');

      const again = await cli('start');
      assert.match(again.out, new RegExp(`已经在运行：http://127\\.0\\.0\\.1:${port}（进程 ${health.pid}）`));
      const second = await cli('serve');
      assert.equal(second.code, 1);
      assert.match(second.out, /已经在运行/);
      assert.match((await cli('status')).out, /正在运行/);

      const stopped = await cli('stop');
      assert.match(stopped.out, new RegExp(`已停止（进程 ${health.pid}）`));
      await assert.rejects(fetch(`http://127.0.0.1:${port}/api/health`));
      assert.ok(!fs.existsSync(path.join(home, 'hub.json')));
      assert.match((await cli('stop')).out, /没有在运行/);
    } finally {
      await cli('stop');
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('languages', () => {
  const read = (rel) => fs.readFileSync(path.join(here, '..', rel), 'utf8');
  const sources = ['src', 'public', 'bin'].flatMap((dir) => fs.readdirSync(path.join(here, '..', dir))
    .filter((f) => /\.(js|html)$/.test(f)).map((f) => `${dir}/${f}`));

  test('English unless switched; the switch reaches the page, the hub and the CLI, and survives a restart', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentroom-lang-'));
    const cli = (args, env = {}) => new Promise((resolve) => {
      const clean = { ...process.env, AGENTROOM_HOME: home, ...env };
      for (const k of Object.keys(clean)) if (/^(CLAUDECODE$|CLAUDE_CODE_|CODEX_|ANTIGRAVITY_)/.test(k) || (k === 'AGENTROOM_LANG' && !('AGENTROOM_LANG' in env))) delete clean[k];
      const child = spawn(process.execPath, [CLI, ...args], { env: clean, cwd: home });
      let out = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { out += d; });
      child.on('close', (code) => resolve({ code, out }));
      child.stdin.end('');
    });
    let hub2 = await startHub({ home, port: 0, bins: {} });
    try {
      const at = { AGENTROOM_URL: hub2.url };
      const get = async (p, init) => { const r = await fetch(hub2.url + p, init); return { status: r.status, body: await r.json() }; };
      const patch = (lang) => get('/api/settings', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ lang }) });

      assert.equal((await get('/api/state')).body.lang, 'en');
      assert.equal(hub2.hub.getAgent('user').display, 'Me');
      assert.equal((await get('/api/rooms', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).body.error, 'Enter a room name');
      assert.match((await cli(['--help'], at)).out, /^AgentRoom — coding agents and you, working in one room/);
      const joined = await cli(['join', 'lang-room', '--as', 'en1'], at);
      assert.match(joined.out, /^Created and joined the room "lang-room"\. Your name here is @en1\.\nOther members: @user \(human, owns the project\)/);
      assert.match(joined.out, /^Now do this:$/m);
      assert.match((await cli(['wait', '--as', 'en1', '--timeout', '1'], at)).out, /^No message for you in this time\./);
      assert.match((await cli(['prompt'], at)).out, /^Run `.* join` in the terminal, then follow the instructions it prints\.\n$/);
      assert.match((await cli(['nonsense'], at)).out, /^Unknown command: nonsense/);
      const sent = await cli(['send', '--as', 'en1', '--room', 'lang-room', 'hello @user'], at);
      assert.match(sent.out, /^Sent #\d+, waking: @user/);

      // The page's button and `agentroom lang` set the same thing.
      const events = [];
      hub2.hub.on('event', (e) => { if (e.type === 'settings') events.push(e.lang); });
      assert.equal((await patch('fr')).status, 400);
      assert.deepEqual((await patch('zh')).body, { lang: 'zh' });
      assert.equal((await get('/api/state')).body.lang, 'zh');
      assert.equal((await get('/api/rooms', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).body.error, '请填写房间名称');
      assert.match((await cli(['wait', '--as', 'en1', '--timeout', '1'], at)).out, /这段时间没有发给你的消息/, 'the CLI did not follow the hub');
      assert.match((await cli(['wait', '--as', 'en1', '--timeout', '1'], { ...at, AGENTROOM_LANG: 'en' })).out, /^No message for you/, 'AGENTROOM_LANG did not win');
      assert.match((await cli(['wait', '--as', 'en1', '--timeout', '1', '--lang', 'en'], at)).out, /^No message for you/, '--lang did not win');
      assert.match((await cli(['lang'], at)).out, /^zh\n$/);
      assert.match((await cli(['lang', 'en'], at)).out, /^Language: English\n$/);
      assert.deepEqual(events, ['zh', 'en']);
      await patch('zh');

      await hub2.close();
      hub2 = await startHub({ home, port: 0, bins: {} });
      assert.equal(hub2.hub.lang, 'zh', 'the choice was not kept');
    } finally {
      await hub2.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test('every string that goes through the dictionary has its Chinese, and nothing in the dictionary is dead', async () => {
    const { ZH, translate } = await import('../public/i18n.js');
    // tr(...) on the page, T(...) in the CLI, t(...) / this.t(...) / st.t(...) in the hub, L(...) for strings used later.
    const call = /(?:\b(?:tr|T|L)|\bt)\(\s*('(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*")/g;
    const used = new Set();
    for (const rel of sources.filter((f) => f.endsWith('.js') && f !== 'public/i18n.js')) {
      for (const m of read(rel).matchAll(call)) used.add(Function(`return ${m[1]}`)());
    }
    assert.ok(used.size > 200, `only ${used.size} strings found; the scan is broken`);
    assert.deepEqual([...used].filter((text) => !Object.hasOwn(ZH, text)), [], 'strings without a Chinese translation');
    assert.deepEqual(Object.keys(ZH).filter((text) => !used.has(text)), [], 'dictionary entries nothing uses');
    // A translation must keep the placeholders of its source.
    const holes = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join();
    assert.deepEqual(Object.entries(ZH).filter(([en, zh]) => holes(en) !== holes(zh)).map(([en]) => en), []);
    assert.equal(translate('en', 'Tasks {n}', { n: 2 }), 'Tasks 2');
    assert.equal(translate('zh', 'Tasks {n}', { n: 2 }), '任务 2');
  });

  test('no Chinese is left in the code outside the dictionary and the per-language texts', () => {
    // Data, not interface text: the @所有人 alias, the two spellings of the names the hub gives out,
    // and the language button, which names Chinese in Chinese.
    const allowed = ["'所有人'", 'DEFAULT_NAMES = ', '请看一下', "'中文'", "'中'", "'切换到中文'"];
    const left = [];
    for (const rel of sources.filter((f) => !['public/i18n.js', 'src/texts.js'].includes(f))) {
      read(rel).split('\n').forEach((line, i) => {
        if (/[\u4e00-\u9fff]/.test(line) && !allowed.some((a) => line.includes(a))) left.push(`${rel}:${i + 1}: ${line.trim().slice(0, 80)}`);
      });
    }
    assert.deepEqual(left, []);
  });
});
