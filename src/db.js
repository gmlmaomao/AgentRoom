import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS agents(
  name TEXT PRIMARY KEY,
  display TEXT NOT NULL,
  kind TEXT NOT NULL,
  driver TEXT NOT NULL,
  config TEXT NOT NULL DEFAULT '{}',
  color TEXT,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER
);
CREATE TABLE IF NOT EXISTS rooms(
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  cwd TEXT NOT NULL,
  paused INTEGER NOT NULL DEFAULT 0,
  pause_reason TEXT,
  hop_limit INTEGER NOT NULL DEFAULT 20,
  hops INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS members(
  room_id TEXT NOT NULL,
  agent TEXT NOT NULL,
  session_ref TEXT,
  last_seen_id INTEGER NOT NULL DEFAULT 0,
  joined_at INTEGER NOT NULL,
  PRIMARY KEY(room_id, agent)
);
CREATE TABLE IF NOT EXISTS messages(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id TEXT NOT NULL,
  sender TEXT NOT NULL,
  text TEXT NOT NULL,
  targets TEXT NOT NULL DEFAULT '[]',
  kind TEXT NOT NULL DEFAULT 'chat',
  turn_id INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_room ON messages(room_id, id);
CREATE TABLE IF NOT EXISTS turns(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id TEXT NOT NULL,
  agent TEXT NOT NULL,
  status TEXT NOT NULL,
  trigger_ids TEXT NOT NULL DEFAULT '[]',
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  error TEXT,
  cost_usd REAL,
  steps INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_turns_room ON turns(room_id, id);
CREATE TABLE IF NOT EXISTS activity(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  turn_id INTEGER NOT NULL,
  room_id TEXT NOT NULL,
  agent TEXT NOT NULL,
  kind TEXT NOT NULL,
  label TEXT NOT NULL,
  detail TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_activity_turn ON activity(turn_id, id);
CREATE TABLE IF NOT EXISTS tasks(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id TEXT NOT NULL,
  title TEXT NOT NULL,
  detail TEXT,
  status TEXT NOT NULL DEFAULT 'todo',
  assignee TEXT,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tasks_room ON tasks(room_id, id);
CREATE TABLE IF NOT EXISTS meta(
  key TEXT PRIMARY KEY,
  value TEXT
);
`;

/** Thin wrapper over node:sqlite with a prepared-statement cache. */
export class Store {
  constructor(file) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    if (file !== ':memory:') this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec(SCHEMA);
    this.migrate();
    this.stmts = new Map();
  }

  /** Columns added after the first release; CREATE TABLE IF NOT EXISTS skips them. */
  migrate() {
    const has = (table, col) => this.db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col);
    // Running total the CLI last reported for the member's current session.
    if (!has('members', 'session_cost')) this.db.exec('ALTER TABLE members ADD COLUMN session_cost REAL NOT NULL DEFAULT 0');
  }

  q(sql) {
    let s = this.stmts.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.stmts.set(sql, s);
    }
    return s;
  }

  all(sql, ...params) { return this.q(sql).all(...params).map((r) => ({ ...r })); }

  get(sql, ...params) {
    const r = this.q(sql).get(...params);
    return r ? { ...r } : null;
  }

  run(sql, ...params) {
    const r = this.q(sql).run(...params);
    return { id: Number(r.lastInsertRowid), changes: Number(r.changes) };
  }

  close() {
    this.stmts.clear();
    this.db.close();
  }
}

export function parseJson(text, fallback) {
  try { return JSON.parse(text); } catch { return fallback; }
}
