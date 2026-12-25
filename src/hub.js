// The hub: rooms, members, messages, and the rule that decides who a message
// wakes. Everything the web UI and the agents see goes through here.

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { translate } from '../public/i18n.js';
import { baseUrl, detectBins } from './config.js';
import { parseJson } from './db.js';
import { SILENT_RE } from './prompts.js';
import { DRIVERS, runTurn } from './runner.js';

export class HubError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const DRIVER_NAMES = ['claude-cli', 'agy-cli', 'codex-cli', 'attached', 'human'];
// The agents a fresh hub offers, each with the CLI that has to be installed.
const DEFAULT_AGENTS = [
  { name: 'claude', display: 'Claude Code', kind: 'claude', driver: 'claude-cli', bin: 'claude' },
  { name: 'antigravity', display: 'Antigravity', kind: 'antigravity', driver: 'agy-cli', bin: 'agy' },
  { name: 'codex', display: 'Codex', kind: 'codex', driver: 'codex-cli', bin: 'codex' },
];
const DRIVER_BIN = Object.fromEntries(DEFAULT_AGENTS.map((a) => [a.driver, a.bin]));
// What an open session of each CLI is called when it joins by itself. The
// names differ from the hub-run agents above on purpose: @claude is started by
// the hub, @cc is a conversation somebody already has open.
const L = (text) => text; // marks a string that is translated where it is used
const SESSION_KINDS = {
  claude: { base: 'cc', display: L('Claude session') },
  codex: { base: 'cx', display: L('Codex session') },
  antigravity: { base: 'agy', display: L('Antigravity session') },
};
const PRESENT_MS = 30 * 60_000;
const realDir = (dir) => { try { return fs.realpathSync(dir); } catch { return dir; } };
const TASK_STATUS = ['todo', 'doing', 'blocked', 'done'];
const MAX_TEXT = 60_000;
const MAX_BATCH = 40;
const ONLINE_MS = 120_000;
const WAKE_COOLDOWN_MS = 15_000;
const PALETTE = ['#8b5cf6', '#0ea5e9', '#ec4899', '#f59e0b', '#14b8a6', '#ef4444', '#84cc16'];
const KNOWN_COLORS = {
  claude: '#d97757', antigravity: '#4285f4', codex: '#9333ea', user: '#10a37f',
  cc: '#e8956f', agy: '#5b9dff', cx: '#b266ff',
};

const isManaged = (driver) => Object.hasOwn(DRIVERS, driver);
const key = (roomId, agent) => `${roomId}\n${agent}`;

function mapAgent(r) {
  return r && {
    name: r.name, display: r.display, kind: r.kind, driver: r.driver,
    config: parseJson(r.config, {}), color: r.color, createdAt: r.created_at, lastSeenAt: r.last_seen_at,
  };
}
function mapRoom(r) {
  return r && {
    id: r.id, name: r.name, cwd: r.cwd, paused: !!r.paused, pauseReason: r.pause_reason,
    hopLimit: r.hop_limit, hops: r.hops, createdAt: r.created_at,
  };
}
function mapMessage(r) {
  return r && {
    id: r.id, roomId: r.room_id, sender: r.sender, text: r.text, targets: parseJson(r.targets, []),
    kind: r.kind, turnId: r.turn_id, createdAt: r.created_at,
  };
}
function mapTurn(r) {
  return r && {
    id: r.id, roomId: r.room_id, agent: r.agent, status: r.status, triggerIds: parseJson(r.trigger_ids, []),
    startedAt: r.started_at, endedAt: r.ended_at, error: r.error, costUsd: r.cost_usd, steps: r.steps,
  };
}
function mapActivity(r) {
  return r && {
    id: r.id, turnId: r.turn_id, roomId: r.room_id, agent: r.agent, kind: r.kind, label: r.label,
    detail: r.detail, createdAt: r.created_at,
  };
}
function mapTask(r) {
  return r && {
    id: r.id, roomId: r.room_id, title: r.title, detail: r.detail, status: r.status, assignee: r.assignee,
    createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

function cleanConfig(input = {}) {
  const out = {};
  for (const k of ['bin', 'model', 'permissionMode', 'effort', 'wakeCommand']) {
    if (typeof input[k] === 'string' && input[k].trim()) out[k] = input[k].trim();
  }
  if (Array.isArray(input.extraArgs)) {
    const args = input.extraArgs.map(String).filter(Boolean);
    if (args.length) out.extraArgs = args;
  }
  if (input.env && typeof input.env === 'object') {
    const env = {};
    for (const [k, v] of Object.entries(input.env)) {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) env[k] = String(v);
    }
    if (Object.keys(env).length) out.env = env;
  }
  return out;
}

export class Hub extends EventEmitter {
  constructor(store, config) {
    super();
    this.setMaxListeners(0);
    this.store = store;
    this.config = config;
    this.bins = detectBins(config);
    this.waiters = new Set();      // open room_wait calls: {agent, roomId|null, resolve}
    this.channels = new Map();     // agent -> Set of push functions (live channel bridges)
    this.running = new Map();      // key(room, agent) -> {turnId, ctl}
    this.lastWake = new Map();     // key(room, agent) -> time the wake command last ran
    this.lastTouch = new Map();
    this.dirtyRooms = new Set();
    // One language for everything the hub says: the page, its own messages
    // and the command line. English unless someone switched it.
    this.lang = (this.meta('lang') || config.lang) === 'zh' ? 'zh' : 'en';
    this.recover();
    this.seed();
  }

  publish(type, data) { this.emit('event', { type, ...data }); }

  /** `text` in the hub's language; {name} placeholders are filled from `params`. */
  t(text, params) { return translate(this.lang, text, params); }

  setLang(lang) {
    if (lang !== 'en' && lang !== 'zh') throw new HubError(400, this.t('Unknown language: {lang}. Use en or zh.', { lang }));
    this.lang = lang;
    this.setMeta('lang', lang);
    this.publish('settings', { lang });
    return { lang };
  }

  /** Turns that were running when the hub last stopped can never finish. */
  recover() {
    const stale = this.store.all("SELECT id, room_id, agent FROM turns WHERE status='running'");
    for (const t of stale) {
      this.store.run("UPDATE turns SET status='error', error=?, ended_at=? WHERE id=?",
        this.t('The hub restarted while this turn was running, so it was interrupted'), Date.now(), t.id);
    }
  }

  /**
   * Offer the human and one agent per installed CLI. Each is offered once, so
   * a CLI installed later shows up on the next start, and an agent the user
   * deleted does not come back.
   */
  seed() {
    const offered = (name) => this.store.get('SELECT 1 AS x FROM meta WHERE key=?', `seeded:${name}`);
    const mark = (name) => this.store.run("INSERT OR IGNORE INTO meta(key,value) VALUES(?, '1')", `seeded:${name}`);
    if (!offered('user')) {
      // A database from before the meta table already has its human.
      if (!this.humanName()) this.saveAgent({ name: 'user', display: this.t('Me'), kind: 'human', driver: 'human' });
      mark('user');
    }
    for (const { bin, ...agent } of DEFAULT_AGENTS) {
      if (offered(agent.name) || !this.bins[bin]) continue;
      if (!this.getAgent(agent.name)) this.saveAgent(agent);
      mark(agent.name);
    }
  }

  // ------------------------------------------------------------------ agents

  listAgents() { return this.store.all('SELECT * FROM agents ORDER BY rowid').map(mapAgent); }

  getAgent(name) { return mapAgent(this.store.get('SELECT * FROM agents WHERE name=?', String(name || ''))); }

  humanName() {
    return this.store.get("SELECT name FROM agents WHERE driver='human' ORDER BY rowid LIMIT 1")?.name || null;
  }

  saveAgent(input) {
    const name = String(input.name || '').trim().toLowerCase();
    if (!NAME_RE.test(name)) throw new HubError(400, this.t('A name may use lowercase letters, digits, - and _ only, 32 characters at most'));
    if (name === 'all' || name === 'system') throw new HubError(400, this.t('"{name}" is a reserved name', { name }));
    const old = this.getAgent(name);
    const driver = input.driver ?? old?.driver ?? 'attached';
    if (!DRIVER_NAMES.includes(driver)) throw new HubError(400, this.t('Unknown connection type: {driver}', { driver }));
    const kind = input.kind ?? old?.kind ?? (driver === 'human' ? 'human' : 'custom');
    const display = String(input.display ?? old?.display ?? name).trim().slice(0, 40) || name;
    const config = input.config ? cleanConfig(input.config) : (old?.config ?? {});
    const color = (/^#[0-9a-f]{6}$/i.test(input.color || '') && input.color) || old?.color || KNOWN_COLORS[name]
      || PALETTE[this.store.get('SELECT COUNT(*) AS c FROM agents').c % PALETTE.length];
    if (old) {
      this.store.run('UPDATE agents SET display=?, kind=?, driver=?, config=?, color=? WHERE name=?',
        display, kind, driver, JSON.stringify(config), color, name);
    } else {
      this.store.run('INSERT INTO agents(name,display,kind,driver,config,color,created_at) VALUES(?,?,?,?,?,?,?)',
        name, display, kind, driver, JSON.stringify(config), color, Date.now());
    }
    const agent = this.getAgent(name);
    this.publish('agents', { agents: this.listAgents() });
    for (const r of this.roomsOf(name)) this.touchRoom(r.id);
    return agent;
  }

  deleteAgent(name) {
    const agent = this.getAgent(name);
    if (!agent) throw new HubError(404, this.t('No such member'));
    for (const r of this.roomsOf(name)) this.removeMember(r.id, name);
    this.store.run('DELETE FROM agents WHERE name=?', name);
    this.publish('agents', { agents: this.listAgents() });
  }

  /** Record that an agent's own session just talked to the hub. */
  touchAgent(name) {
    const now = Date.now();
    if (now - (this.lastTouch.get(name) || 0) < 5000) return;
    this.lastTouch.set(name, now);
    this.store.run('UPDATE agents SET last_seen_at=? WHERE name=?', now, name);
    for (const r of this.roomsOf(name)) this.touchRoom(r.id);
  }

  /** Resolve an MCP caller, registering unknown names as attached agents. */
  ensureAgent(name) {
    name = String(name || '').trim().toLowerCase();
    return this.getAgent(name) || this.saveAgent({ name, driver: 'attached' });
  }

  // ------------------------------------------------------------------- rooms

  listRooms() {
    return this.store.all('SELECT * FROM rooms ORDER BY created_at').map((r) => ({
      ...mapRoom(r),
      members: this.store.all('SELECT agent FROM members WHERE room_id=? ORDER BY rowid', r.id).map((m) => m.agent),
      running: [...this.running.keys()].filter((k) => k.startsWith(`${r.id}\n`)).map((k) => k.split('\n')[1]),
      lastMessageAt: this.store.get('SELECT MAX(created_at) AS t FROM messages WHERE room_id=?', r.id)?.t || r.created_at,
    }));
  }

  getRoom(id) { return mapRoom(this.store.get('SELECT * FROM rooms WHERE id=?', String(id || ''))); }

  /** Find a room by id or (case-insensitive) name. */
  findRoom(ref) {
    if (!ref) return null;
    return this.getRoom(ref)
      || mapRoom(this.store.get('SELECT * FROM rooms WHERE lower(name)=lower(?) ORDER BY created_at LIMIT 1', String(ref)));
  }

  roomsOf(agent) {
    return this.store.all(
      'SELECT r.* FROM rooms r JOIN members m ON m.room_id=r.id WHERE m.agent=? ORDER BY r.created_at', agent,
    ).map(mapRoom);
  }

  resolveCwd(cwd) {
    let dir = String(cwd || '').trim();
    if (!dir) throw new HubError(400, this.t('Enter a project directory'));
    if (dir === '~' || dir.startsWith('~/')) dir = path.join(os.homedir(), dir.slice(1));
    if (!path.isAbsolute(dir)) throw new HubError(400, this.t('The project directory must be an absolute path'));
    dir = path.resolve(dir);
    let stat = null;
    try { stat = fs.statSync(dir); } catch { /* reported below */ }
    if (!stat?.isDirectory()) throw new HubError(400, this.t('No such directory: {dir}', { dir }));
    return dir;
  }

  createRoom({ name, cwd, members }) {
    name = String(name || '').trim().slice(0, 60);
    if (!name) throw new HubError(400, this.t('Enter a room name'));
    const dir = this.resolveCwd(cwd);
    const id = `r-${crypto.randomBytes(4).toString('hex')}`;
    this.store.run('INSERT INTO rooms(id,name,cwd,created_at) VALUES(?,?,?,?)', id, name, dir, Date.now());
    const list = Array.isArray(members) && members.length ? members : this.listAgents().map((a) => a.name);
    const human = this.humanName();
    for (const m of new Set([human, ...list].filter(Boolean))) this.addMember(id, m, { quiet: true });
    this.publish('rooms', { rooms: this.listRooms() });
    return this.getRoom(id);
  }

  updateRoom(id, patch) {
    const room = this.getRoom(id);
    if (!room) throw new HubError(404, this.t('No such room'));
    if (patch.name !== undefined) {
      const name = String(patch.name).trim().slice(0, 60);
      if (!name) throw new HubError(400, this.t('Enter a room name'));
      this.store.run('UPDATE rooms SET name=? WHERE id=?', name, id);
    }
    if (patch.cwd !== undefined) {
      const dir = this.resolveCwd(patch.cwd);
      if (dir !== room.cwd) {
        // A CLI conversation belongs to the directory it started in.
        this.store.run('UPDATE rooms SET cwd=? WHERE id=?', dir, id);
        this.store.run('UPDATE members SET session_ref=NULL, session_cost=0 WHERE room_id=?', id);
      }
    }
    if (patch.hopLimit !== undefined) {
      const n = Math.max(1, Math.min(500, Number(patch.hopLimit) || 20));
      this.store.run('UPDATE rooms SET hop_limit=? WHERE id=?', n, id);
    }
    if (patch.paused !== undefined) this.setPaused(id, !!patch.paused, patch.paused ? 'manual' : null);
    this.publish('rooms', { rooms: this.listRooms() });
    return this.getRoom(id);
  }

  setPaused(id, paused, reason) {
    this.store.run('UPDATE rooms SET paused=?, pause_reason=?, hops=CASE WHEN ? THEN hops ELSE 0 END WHERE id=?',
      paused ? 1 : 0, paused ? reason : null, paused ? 1 : 0, id);
    this.publish('rooms', { rooms: this.listRooms() });
    if (!paused) for (const m of this.memberNames(id)) this.pump(id, m);
  }

  deleteRoom(id) {
    if (!this.getRoom(id)) throw new HubError(404, this.t('No such room'));
    for (const [k, run] of this.running) if (k.startsWith(`${id}\n`)) run.ctl.cancel();
    for (const w of [...this.waiters]) if (w.roomId === id) w.resolve(null);
    for (const t of ['members', 'messages', 'turns', 'activity', 'tasks']) {
      this.store.run(`DELETE FROM ${t} WHERE room_id=?`, id);
    }
    this.store.run('DELETE FROM rooms WHERE id=?', id);
    this.publish('rooms', { rooms: this.listRooms() });
  }

  // ----------------------------------------------------------------- members

  memberNames(roomId) {
    return this.store.all('SELECT agent FROM members WHERE room_id=? ORDER BY rowid', roomId).map((m) => m.agent);
  }

  member(roomId, agent) {
    const r = this.store.get('SELECT * FROM members WHERE room_id=? AND agent=?', roomId, agent);
    return r && {
      roomId: r.room_id, agent: r.agent, sessionRef: r.session_ref, lastSeenId: r.last_seen_id,
      sessionCost: r.session_cost || 0,
    };
  }

  addMember(roomId, agentName, { quiet = false } = {}) {
    if (!this.getRoom(roomId)) throw new HubError(404, this.t('No such room'));
    const agent = this.getAgent(agentName);
    if (!agent) throw new HubError(404, this.t('No such member: {name}', { name: agentName }));
    if (this.member(roomId, agent.name)) return;
    // Someone who joins later starts from "now"; the history stays readable.
    const last = this.store.get('SELECT MAX(id) AS id FROM messages WHERE room_id=?', roomId)?.id || 0;
    this.store.run('INSERT INTO members(room_id,agent,last_seen_id,joined_at) VALUES(?,?,?,?)',
      roomId, agent.name, last, Date.now());
    if (!quiet) {
      this.touchRoom(roomId);
      this.publish('rooms', { rooms: this.listRooms() });
    }
  }

  removeMember(roomId, agentName) {
    this.running.get(key(roomId, agentName))?.ctl.cancel();
    for (const w of [...this.waiters]) if (w.agent === agentName && w.roomId === roomId) w.resolve(null);
    this.store.run('DELETE FROM members WHERE room_id=? AND agent=?', roomId, agentName);
    this.touchRoom(roomId);
    this.publish('rooms', { rooms: this.listRooms() });
  }

  /** Forget the agent's CLI conversation so its next turn starts clean. */
  resetSession(roomId, agentName) {
    if (!this.member(roomId, agentName)) throw new HubError(404, this.t('That member is not in the room'));
    this.store.run('UPDATE members SET session_ref=NULL, session_cost=0 WHERE room_id=? AND agent=?', roomId, agentName);
    this.touchRoom(roomId);
  }

  memberStatus(roomId, agent) {
    if (agent.driver === 'human') return 'human';
    if (this.running.has(key(roomId, agent.name))) return 'working';
    for (const w of this.waiters) {
      if (w.agent === agent.name && (!w.roomId || w.roomId === roomId)) return 'listening';
    }
    if (this.channels.get(agent.name)?.size) return 'listening';
    if (isManaged(agent.driver)) return 'ready';
    return agent.lastSeenAt && Date.now() - agent.lastSeenAt < ONLINE_MS ? 'online' : 'offline';
  }

  membersDetailed(roomId) {
    const rows = this.store.all(
      `SELECT m.agent, m.session_ref, m.last_seen_id, a.* FROM members m JOIN agents a ON a.name=m.agent
       WHERE m.room_id=? ORDER BY m.rowid`, roomId);
    return rows.map((r) => {
      const agent = mapAgent(r);
      const counts = agent.driver === 'human' ? { c: 0, p: 0 } : this.store.get(
        `SELECT COUNT(*) AS c, COALESCE(SUM(CASE WHEN targets LIKE ? THEN 1 ELSE 0 END), 0) AS p
         FROM messages WHERE room_id=? AND id>? AND sender<>? AND kind='chat'`,
        `%"${agent.name}"%`, roomId, r.last_seen_id, agent.name);
      return {
        agent: agent.name, display: agent.display, kind: agent.kind, driver: agent.driver, color: agent.color,
        status: this.memberStatus(roomId, agent), unread: counts.c, pending: counts.p,
        hasSession: !!r.session_ref, lastSeenAt: agent.lastSeenAt,
        wakeCommand: !!agent.config.wakeCommand,
      };
    });
  }

  /** Coalesce member-list refreshes: many things change them at once. */
  touchRoom(roomId) {
    if (!this.dirtyRooms.size) {
      setImmediate(() => {
        const ids = [...this.dirtyRooms];
        this.dirtyRooms.clear();
        for (const id of ids) {
          if (this.getRoom(id)) this.publish('members', { roomId: id, members: this.membersDetailed(id) });
        }
      });
    }
    this.dirtyRooms.add(roomId);
  }

  // ---------------------------------------------------------------- messages

  /**
   * Who a message wakes. Explicit recipients and @mentions win. Without any,
   * a human speaks to every agent in the room, and an agent speaks to nobody:
   * that asymmetry is what keeps two agents from thanking each other forever.
   */
  computeTargets(roomId, sender, text, to = []) {
    const members = this.membersDetailed(roomId);
    const aliases = new Map([['all', '*'], ['everyone', '*'], ['所有人', '*']]);
    for (const m of members) {
      aliases.set(m.display.toLowerCase(), m.agent);
      aliases.set(m.agent, m.agent);
    }
    const picked = new Set();
    let everyone = false;
    const pick = (who) => { if (who === '*') everyone = true; else picked.add(who); };
    for (const t of Array.isArray(to) ? to : [to]) {
      const n = String(t || '').replace(/^@/, '').trim().toLowerCase();
      if (aliases.has(n)) pick(aliases.get(n));
    }
    // Look for each known name rather than tokenising the text: Chinese is
    // written without spaces, so "@claude请看一下" must still find @claude.
    // The character before "@" rules out e-mail addresses and npm scopes.
    for (const [alias, who] of aliases) {
      const esc = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`(^|[^\\w@/.])@${esc}(?![a-z0-9_-])`, 'i').test(text)) pick(who);
    }
    if (everyone) for (const m of members) picked.add(m.agent);
    if (!picked.size && !everyone && sender?.driver === 'human') {
      for (const m of members) if (m.driver !== 'human') picked.add(m.agent);
    }
    picked.delete(sender?.name);
    return members.map((m) => m.agent).filter((n) => picked.has(n));
  }

  postMessage({ roomId, sender, text, to = [], kind = 'chat', turnId = null }) {
    const room = this.getRoom(roomId);
    if (!room) throw new HubError(404, this.t('No such room'));
    text = String(text ?? '').trim();
    if (!text) throw new HubError(400, this.t('A message cannot be empty'));
    if (text.length > MAX_TEXT) text = `${text.slice(0, MAX_TEXT)}\n${this.t('…(too long; cut off here)')}`;
    const from = kind === 'system' ? null : this.getAgent(sender);
    if (kind !== 'system') {
      if (!from) throw new HubError(404, this.t('No such member: {name}', { name: sender }));
      if (!this.member(roomId, from.name)) this.addMember(roomId, from.name);
    }
    const targets = kind === 'system' ? [] : this.computeTargets(roomId, from, text, to);
    const now = Date.now();
    const { id } = this.store.run(
      'INSERT INTO messages(room_id,sender,text,targets,kind,turn_id,created_at) VALUES(?,?,?,?,?,?,?)',
      roomId, kind === 'system' ? 'system' : from.name, text, JSON.stringify(targets), kind, turnId, now);
    const message = mapMessage(this.store.get('SELECT * FROM messages WHERE id=?', id));

    if (kind === 'chat') {
      if (from.driver === 'human') {
        if (room.hops) this.store.run('UPDATE rooms SET hops=0 WHERE id=?', roomId);
      } else if (targets.some((t) => this.getAgent(t)?.driver !== 'human')) {
        // An agent woke an agent. Count it; too many in a row without the
        // human stepping in means they are looping.
        this.store.run('UPDATE rooms SET hops=hops+1 WHERE id=?', roomId);
        if (room.hops + 1 > room.hopLimit && !room.paused) {
          this.store.run("UPDATE rooms SET paused=1, pause_reason='hop_limit' WHERE id=?", roomId);
        }
      }
    }

    this.publish('message', { roomId, message });
    this.touchRoom(roomId);
    const after = this.getRoom(roomId);
    if (after.paused && !room.paused) {
      this.publish('rooms', { rooms: this.listRooms() });
      this.postMessage({
        roomId, kind: 'system',
        text: this.t('Agents have woken each other {n} times in a row, so waking is paused. Once you are sure they are not looping, press Resume.', { n: room.hopLimit }),
      });
    } else if (after.hops !== room.hops) {
      this.publish('rooms', { rooms: this.listRooms() });
    }
    for (const t of targets) this.pump(roomId, t);
    return message;
  }

  unread(roomId, agent) {
    const m = this.member(roomId, agent);
    if (!m) return [];
    return this.store.all(
      "SELECT * FROM messages WHERE room_id=? AND id>? AND sender<>? AND kind='chat' ORDER BY id",
      roomId, m.lastSeenId, agent).map(mapMessage);
  }

  hasPending(roomId, agent) { return this.unread(roomId, agent).some((m) => m.targets.includes(agent)); }

  /** Hand an agent everything it has not seen. Marks it seen unless peeking. */
  deliver(roomId, agent, { peek = false } = {}) {
    const unread = this.unread(roomId, agent);
    if (!unread.length) return null;
    if (!peek) {
      this.store.run('UPDATE members SET last_seen_id=? WHERE room_id=? AND agent=?', unread.at(-1).id, roomId, agent);
      this.touchRoom(roomId);
    }
    return {
      room: this.getRoom(roomId),
      messages: unread.slice(-MAX_BATCH),
      omitted: Math.max(0, unread.length - MAX_BATCH),
    };
  }

  history(roomId, { limit = 100, before = null } = {}) {
    limit = Math.max(1, Math.min(500, Number(limit) || 100));
    const rows = before
      ? this.store.all('SELECT * FROM messages WHERE room_id=? AND id<? ORDER BY id DESC LIMIT ?', roomId, Number(before), limit)
      : this.store.all('SELECT * FROM messages WHERE room_id=? ORDER BY id DESC LIMIT ?', roomId, limit);
    return rows.reverse().map(mapMessage);
  }

  /**
   * Long-poll used by an agent's own session (room_wait). Resolves with a
   * batch as soon as a message addressed to the agent exists, or null on
   * timeout / disconnect.
   */
  waitFor(agent, roomId, timeoutMs, signal) {
    const rooms = roomId ? [this.getRoom(roomId)] : this.roomsOf(agent);
    for (const r of rooms) {
      if (r && !r.paused && this.hasPending(r.id, agent)) return Promise.resolve(this.deliver(r.id, agent));
    }
    if (signal?.aborted) return Promise.resolve(null);
    return new Promise((resolve) => {
      const waiter = { agent, roomId: roomId || null, resolve: null };
      const settle = (value) => {
        if (!this.waiters.delete(waiter)) return;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        for (const r of rooms) if (r) this.touchRoom(r.id);
        resolve(value);
      };
      const onAbort = () => settle(null);
      const timer = setTimeout(() => settle(null), timeoutMs);
      waiter.resolve = settle;
      signal?.addEventListener('abort', onAbort);
      this.waiters.add(waiter);
      for (const r of rooms) if (r) this.touchRoom(r.id);
    });
  }

  /**
   * A live session of `agent` that takes pushed batches (the Claude Code
   * channel bridge). Returns the function that detaches it.
   */
  attachChannel(agentName, push) {
    const agent = this.ensureAgent(agentName);
    if (!this.channels.has(agent.name)) this.channels.set(agent.name, new Set());
    const set = this.channels.get(agent.name);
    set.add(push);
    const rooms = this.roomsOf(agent.name);
    for (const r of rooms) {
      this.touchRoom(r.id);
      this.pump(r.id, agent.name);
    }
    return () => {
      set.delete(push);
      for (const r of this.roomsOf(agent.name)) this.touchRoom(r.id);
    };
  }

  // ------------------------------------------------------- sessions joining

  meta(key) { return this.store.get('SELECT value FROM meta WHERE key=?', key)?.value ?? null; }

  setMeta(key, value) {
    this.store.run('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, String(value));
  }

  /** Is some session using this name right now, or was one a moment ago? */
  present(name) {
    if ([...this.waiters].some((w) => w.agent === name) || this.channels.get(name)?.size) return true;
    const seen = this.getAgent(name)?.lastSeenAt;
    return !!seen && Date.now() - seen < PRESENT_MS;
  }

  /** The name the session `kind`/`session` already goes by, or null. */
  whoami({ kind, session }) {
    const known = kind && session ? this.meta(`session:${kind}:${session}`) : null;
    if (known && this.getAgent(known)) return known;
    // A CLI that does not tell its sessions apart: they all share the plain name.
    const base = SESSION_KINDS[kind]?.base;
    return !session && base && this.getAgent(base)?.driver === 'attached' ? base : null;
  }

  /**
   * Give an open session its name: the one it asked for, the one it had
   * before, or the next free one for its kind (cc, cc2, ...).
   */
  sessionName({ as, kind, session, display }) {
    const key = kind && session ? `session:${kind}:${session}` : null;
    const spec = SESSION_KINDS[kind];
    let name = as ? String(as).trim().toLowerCase() : this.whoami({ kind, session });
    if (!name) {
      if (!spec) throw new HubError(400, this.t('Cannot tell which agent is running this command. Add --as <name>.'));
      for (let n = 1; !name; n++) {
        const candidate = n === 1 ? spec.base : `${spec.base}${n}`;
        const taken = this.getAgent(candidate);
        if (!taken || (taken.driver === 'attached' && !(session && this.present(candidate)))) name = candidate;
      }
    }
    const agent = this.getAgent(name);
    if (agent?.driver === 'human') throw new HubError(400, this.t('@{name} is the name of the human member. Pick another.', { name }));
    if (!agent) {
      const n = spec && name.startsWith(spec.base) ? name.slice(spec.base.length) : null;
      this.saveAgent({
        name, driver: 'attached', kind: kind || 'custom',
        display: display || (n !== null && /^\d*$/.test(n) ? `${this.t(spec.display)}${n ? ` ${n}` : ''}` : name),
      });
    }
    if (key) this.setMeta(key, name);
    return name;
  }

  /**
   * An open session joins: it gets a name and a room. Without a room name it
   * joins the room of the directory it works in, creating one if need be.
   */
  attach({ as, kind, session, room: ref, cwd, display }) {
    const name = this.sessionName({ as, kind, session, display });
    let room = ref ? this.findRoom(ref) : null;
    let created = false;
    if (!room) {
      const dir = this.resolveCwd(cwd);
      if (!ref) {
        const here = this.listRooms().filter((r) => realDir(r.cwd) === realDir(dir))
          .sort((a, b) => b.lastMessageAt - a.lastMessageAt)[0];
        room = here ? this.getRoom(here.id) : null;
      }
      if (!room) {
        room = this.createRoom({ name: ref || path.basename(dir) || 'room', cwd: dir, members: [name] });
        created = true;
      }
    }
    if (!this.member(room.id, name)) this.addMember(room.id, name);
    this.touchAgent(name);
    return { agent: this.getAgent(name), room, created, members: this.membersDetailed(room.id) };
  }

  // ------------------------------------------------------------------ waking

  /** Make sure `agent` learns about messages addressed to it in `roomId`. */
  pump(roomId, agentName) {
    const room = this.getRoom(roomId);
    if (!room || room.paused) return;
    const agent = this.getAgent(agentName);
    if (!agent || agent.driver === 'human' || !this.member(roomId, agentName)) return;
    if (!this.hasPending(roomId, agentName)) return;

    // 1. The agent's own session is parked in room_wait: answer that call.
    for (const w of this.waiters) {
      if (w.agent === agentName && (!w.roomId || w.roomId === roomId)) {
        w.resolve(this.deliver(roomId, agentName));
        return;
      }
    }
    //    Or it holds a push channel open: send the batch down it.
    const pushes = this.channels.get(agentName);
    if (pushes?.size) {
      const batch = this.deliver(roomId, agentName);
      for (const push of pushes) push(batch);
      return;
    }
    // 2. The hub runs the agent: start a turn, unless one is already going
    //    (the end of that turn pumps again).
    if (isManaged(agent.driver)) {
      if (!this.running.has(key(roomId, agentName))) this.startTurn(room, agent);
      return;
    }
    // 3. An attached session that is not listening: nudge it if we know how.
    if (agent.config.wakeCommand) this.runWakeCommand(room, agent);
  }

  runWakeCommand(room, agent) {
    const k = key(room.id, agent.name);
    const now = Date.now();
    if (now - (this.lastWake.get(k) || 0) < WAKE_COOLDOWN_MS) return;
    this.lastWake.set(k, now);
    const unread = this.unread(room.id, agent.name).filter((m) => m.targets.includes(agent.name));
    const last = unread.at(-1);
    // The message text reaches the command through the environment only, so
    // nothing an agent wrote is ever interpreted by the shell.
    const child = spawn('/bin/sh', ['-c', agent.config.wakeCommand], {
      cwd: fs.existsSync(room.cwd) ? room.cwd : os.homedir(),
      stdio: 'ignore',
      env: {
        ...process.env,
        ...(agent.config.env || {}),
        AGENTROOM_URL: baseUrl(this.config),
        AGENTROOM_ROOM: room.id,
        AGENTROOM_ROOM_NAME: room.name,
        AGENTROOM_AGENT: agent.name,
        AGENTROOM_COUNT: String(unread.length),
        AGENTROOM_FROM: last?.sender || '',
        AGENTROOM_TEXT: (last?.text || '').slice(0, 2000),
      },
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
    child.on('error', () => clearTimeout(timer));
    child.on('close', () => clearTimeout(timer));
  }

  binFor(agent) {
    return agent.config.bin || this.bins[DRIVER_BIN[agent.driver]] || null;
  }

  startTurn(room, agent) {
    const k = key(room.id, agent.name);
    const bin = this.binFor(agent);
    const batch = this.deliver(room.id, agent.name);
    if (!batch) return;
    const member = this.member(room.id, agent.name);
    const now = Date.now();
    const { id: turnId } = this.store.run(
      "INSERT INTO turns(room_id,agent,status,trigger_ids,started_at) VALUES(?,?,'running',?,?)",
      room.id, agent.name, JSON.stringify(batch.messages.filter((m) => m.targets.includes(agent.name)).map((m) => m.id)), now);

    const done = (result) => this.finishTurn(room.id, agent.name, turnId, result);
    if (!bin) {
      this.running.set(k, { turnId, ctl: { cancel() {} } });
      this.publish('turn', { roomId: room.id, turn: this.getTurn(turnId) });
      return done({ error: this.t('The CLI for {name} was not found. Enter the path to its executable in the member settings.', { name: agent.display }) });
    }
    if (!fs.existsSync(room.cwd)) {
      this.running.set(k, { turnId, ctl: { cancel() {} } });
      this.publish('turn', { roomId: room.id, turn: this.getTurn(turnId) });
      return done({ error: this.t('The project directory does not exist: {dir}', { dir: room.cwd }) });
    }

    const run = { turnId, ctl: null };
    this.running.set(k, run);
    this.publish('turn', { roomId: room.id, turn: this.getTurn(turnId) });
    this.touchRoom(room.id);
    run.ctl = runTurn({
      bin, room, agent, member, batch,
      members: this.membersDetailed(room.id),
      mcpUrl: `${baseUrl(this.config)}/mcp?agent=${encodeURIComponent(agent.name)}&room=${encodeURIComponent(room.id)}`,
      timeoutMs: this.config.turnTimeoutMs,
      t: (text, params) => this.t(text, params),
      newSessionId: crypto.randomUUID(),
      onSession: (ref) => {
        // A different session starts its cost counter from zero.
        this.store.run(
          'UPDATE members SET session_cost=CASE WHEN session_ref IS ? THEN session_cost ELSE 0 END, session_ref=? WHERE room_id=? AND agent=?',
          ref, ref, room.id, agent.name);
      },
      onActivity: (a) => {
        const { id } = this.store.run(
          'INSERT INTO activity(turn_id,room_id,agent,kind,label,detail,created_at) VALUES(?,?,?,?,?,?,?)',
          turnId, room.id, agent.name, a.kind, a.label, a.detail, Date.now());
        this.store.run('UPDATE turns SET steps=steps+1 WHERE id=?', turnId);
        this.publish('activity', {
          roomId: room.id,
          activity: mapActivity(this.store.get('SELECT * FROM activity WHERE id=?', id)),
        });
      },
      onDone: done,
    });
  }

  finishTurn(roomId, agentName, turnId, { text, error, costUsd, cancelled }) {
    this.running.delete(key(roomId, agentName));
    const status = cancelled ? 'cancelled' : error ? 'error' : 'done';
    // Claude Code reports the running total of the whole session, so a
    // resumed session's turn costs the difference from the last total.
    let turnCost = costUsd ?? null;
    const m = this.member(roomId, agentName);
    if (m && typeof costUsd === 'number') {
      if (costUsd >= m.sessionCost) turnCost = costUsd - m.sessionCost;
      this.store.run('UPDATE members SET session_cost=? WHERE room_id=? AND agent=?', costUsd, roomId, agentName);
    }
    this.store.run('UPDATE turns SET status=?, error=?, cost_usd=?, ended_at=? WHERE id=?',
      status, error || null, turnCost, Date.now(), turnId);
    this.publish('turn', { roomId, turn: this.getTurn(turnId) });
    this.touchRoom(roomId);
    this.publish('rooms', { rooms: this.listRooms() });
    if (!this.getRoom(roomId) || !this.member(roomId, agentName)) return;
    if (text && !SILENT_RE.test(text)) this.postMessage({ roomId, sender: agentName, text, turnId });
    if (error) {
      this.postMessage({ roomId, kind: 'system', turnId, text: this.t('@{name} did not finish this turn: {error}', { name: agentName, error }) });
    }
    // Messages that arrived while it was working are waiting for it.
    setImmediate(() => this.pump(roomId, agentName));
  }

  getTurn(id) { return mapTurn(this.store.get('SELECT * FROM turns WHERE id=?', Number(id))); }

  turns(roomId, limit = 200) {
    return this.store.all('SELECT * FROM turns WHERE room_id=? ORDER BY id DESC LIMIT ?', roomId, limit).reverse().map(mapTurn);
  }

  turnActivity(turnId) {
    return this.store.all('SELECT * FROM activity WHERE turn_id=? ORDER BY id', Number(turnId)).map(mapActivity);
  }

  cancelTurn(turnId) {
    for (const run of this.running.values()) {
      if (run.turnId === Number(turnId)) {
        run.ctl.cancel();
        return true;
      }
    }
    return false;
  }

  /** Give a failed or cancelled turn's messages back to the agent. */
  retryTurn(turnId) {
    const turn = this.getTurn(turnId);
    if (!turn) throw new HubError(404, this.t('No such turn'));
    if (turn.status === 'running') throw new HubError(409, this.t('That turn is still running'));
    const m = this.member(turn.roomId, turn.agent);
    if (!m) throw new HubError(404, this.t('That member is no longer in the room'));
    if (!turn.triggerIds.length) throw new HubError(400, this.t('This turn has no messages to deliver again'));
    const back = Math.min(...turn.triggerIds) - 1;
    if (back < m.lastSeenId) {
      this.store.run('UPDATE members SET last_seen_id=? WHERE room_id=? AND agent=?', back, turn.roomId, turn.agent);
    }
    this.touchRoom(turn.roomId);
    this.pump(turn.roomId, turn.agent);
  }

  /** Id of the turn the hub is running for `agent` in `roomId`, or null. */
  runningTurn(roomId, agent) { return this.running.get(key(roomId, agent))?.turnId ?? null; }

  /** Rooms in which the hub is running a turn for `agent` right now. */
  runningRooms(agent) {
    return [...this.running.keys()].map((k) => k.split('\n')).filter(([, a]) => a === agent).map(([r]) => r);
  }

  shutdown() {
    for (const run of this.running.values()) run.ctl.cancel();
    for (const w of [...this.waiters]) w.resolve(null);
  }

  // ------------------------------------------------------------------- tasks

  tasks(roomId) { return this.store.all('SELECT * FROM tasks WHERE room_id=? ORDER BY id', roomId).map(mapTask); }

  createTask(roomId, { title, detail, assignee, status, createdBy }) {
    if (!this.getRoom(roomId)) throw new HubError(404, this.t('No such room'));
    title = String(title || '').trim().slice(0, 200);
    if (!title) throw new HubError(400, this.t('Enter a task title'));
    if (status && !TASK_STATUS.includes(status)) throw new HubError(400, this.t('status must be one of: {values}', { values: TASK_STATUS.join(' / ') }));
    const now = Date.now();
    const { id } = this.store.run(
      'INSERT INTO tasks(room_id,title,detail,status,assignee,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
      roomId, title, detail ? String(detail).slice(0, 4000) : null, status || 'todo',
      this.cleanAssignee(roomId, assignee), createdBy || null, now, now);
    return this.emitTask(id);
  }

  updateTask(id, patch) {
    const task = mapTask(this.store.get('SELECT * FROM tasks WHERE id=?', Number(id)));
    if (!task) throw new HubError(404, this.t('No such task'));
    if (patch.status !== undefined && !TASK_STATUS.includes(patch.status)) {
      throw new HubError(400, this.t('status must be one of: {values}', { values: TASK_STATUS.join(' / ') }));
    }
    const title = patch.title !== undefined ? String(patch.title).trim().slice(0, 200) || task.title : task.title;
    const detail = patch.detail !== undefined ? (String(patch.detail || '').slice(0, 4000) || null) : task.detail;
    const assignee = patch.assignee !== undefined ? this.cleanAssignee(task.roomId, patch.assignee) : task.assignee;
    this.store.run('UPDATE tasks SET title=?, detail=?, status=?, assignee=?, updated_at=? WHERE id=?',
      title, detail, patch.status ?? task.status, assignee, Date.now(), task.id);
    return this.emitTask(task.id);
  }

  deleteTask(id) {
    const task = mapTask(this.store.get('SELECT * FROM tasks WHERE id=?', Number(id)));
    if (!task) throw new HubError(404, this.t('No such task'));
    this.store.run('DELETE FROM tasks WHERE id=?', task.id);
    this.publish('tasks', { roomId: task.roomId, tasks: this.tasks(task.roomId) });
  }

  cleanAssignee(roomId, assignee) {
    const n = String(assignee || '').replace(/^@/, '').trim().toLowerCase();
    return n && this.member(roomId, n) ? n : null;
  }

  emitTask(id) {
    const task = mapTask(this.store.get('SELECT * FROM tasks WHERE id=?', id));
    this.publish('tasks', { roomId: task.roomId, tasks: this.tasks(task.roomId) });
    return task;
  }

  // --------------------------------------------------------------- snapshots

  roomSnapshot(id) {
    const room = this.getRoom(id);
    if (!room) throw new HubError(404, this.t('No such room'));
    return {
      room,
      members: this.membersDetailed(id),
      messages: this.history(id, { limit: 300 }),
      turns: this.turns(id),
      tasks: this.tasks(id),
    };
  }

  state() {
    return {
      rooms: this.listRooms(),
      agents: this.listAgents(),
      human: this.humanName(),
      bins: this.bins,
      url: baseUrl(this.config),
      lang: this.lang,
    };
  }
}
