/**
 * SQLite-backed auth + per-user prefs store.
 *
 * Schema:
 *   users(id, username, password_hash, role, created_at)
 *   user_prefs(user_id, pinned_json, recent_json, sessions_json, updated_at)
 *   call_log(user_id, ts)
 *
 * The DB is initialized lazily on first import and lives at
 * <wrapper>/data/auth.sqlite (rushdino-writable). The whole module is a
 * no-op when AUTH_ENABLED is not set, so the wrapper stays usable in
 * deployments that don't want auth.
 */
import Database from 'better-sqlite3'
import path from 'node:path'
import fs from 'node:fs'

const DB_DIR = path.join(process.cwd(), 'data')
const DB_PATH = process.env.AUTH_DB_PATH || path.join(DB_DIR, 'auth.sqlite')

let _db: Database.Database | null = null

export function getDb(): Database.Database {
  if (_db) return _db
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true })
  const db = new Database(DB_PATH)
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      username      TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role          TEXT NOT NULL DEFAULT 'user',
      created_at    INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS user_prefs (
      user_id       INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      pinned_json   TEXT NOT NULL DEFAULT '[]',
      recent_json   TEXT NOT NULL DEFAULT '[]',
      sessions_json TEXT NOT NULL DEFAULT '{"count":0,"history":[]}',
      updated_at    INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS call_log (
      id       INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      ts       INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_call_log_user_ts ON call_log(user_id, ts);
  `)
  _db = db
  return _db
}

export interface UserRow {
  id: number
  username: string
  password_hash: string
  role: 'user' | 'admin'
  created_at: number
}

export interface PrefsRow {
  user_id: number
  pinned_json: string
  recent_json: string
  sessions_json: string
  updated_at: number
}

// --- Users -------------------------------------------------------------------

export function findUserByUsername(username: string): UserRow | undefined {
  return getDb()
    .prepare<[string], UserRow>(`SELECT * FROM users WHERE username = ? COLLATE NOCASE`)
    .get(username.toLowerCase())
}

export function findUserById(id: number): UserRow | undefined {
  return getDb().prepare<[number], UserRow>(`SELECT * FROM users WHERE id = ?`).get(id)
}

export function createUser(username: string, passwordHash: string, role: 'user' | 'admin' = 'user'): UserRow {
  const now = Date.now()
  const info = getDb()
    .prepare(`INSERT INTO users (username, password_hash, role, created_at) VALUES (?, ?, ?, ?)`)
    .run(username.toLowerCase(), passwordHash, role, now)
  const id = Number(info.lastInsertRowid)
  // Seed empty prefs row.
  getDb()
    .prepare(`INSERT INTO user_prefs (user_id, updated_at) VALUES (?, ?)`)
    .run(id, now)
  return { id, username: username.toLowerCase(), password_hash: passwordHash, role, created_at: now }
}

// --- Prefs -------------------------------------------------------------------

export function getPrefs(userId: number): PrefsRow {
  const row = getDb()
    .prepare<[number], PrefsRow>(`SELECT * FROM user_prefs WHERE user_id = ?`)
    .get(userId)
  if (row) return row
  // Defensive: create row if missing.
  const now = Date.now()
  getDb().prepare(`INSERT INTO user_prefs (user_id, updated_at) VALUES (?, ?)`).run(userId, now)
  return {
    user_id: userId,
    pinned_json: '[]',
    recent_json: '[]',
    sessions_json: '{"count":0,"history":[]}',
    updated_at: now,
  }
}

export function setPrefs(
  userId: number,
  patch: { pinned?: unknown; recent?: unknown; sessions?: unknown },
): void {
  const cur = getPrefs(userId)
  const next = {
    pinned_json: patch.pinned !== undefined ? JSON.stringify(patch.pinned) : cur.pinned_json,
    recent_json: patch.recent !== undefined ? JSON.stringify(patch.recent) : cur.recent_json,
    sessions_json: patch.sessions !== undefined ? JSON.stringify(patch.sessions) : cur.sessions_json,
    updated_at: Date.now(),
  }
  getDb()
    .prepare(
      `UPDATE user_prefs SET pinned_json = ?, recent_json = ?, sessions_json = ?, updated_at = ?
       WHERE user_id = ?`,
    )
    .run(next.pinned_json, next.recent_json, next.sessions_json, next.updated_at, userId)
}

// --- Call log / quota --------------------------------------------------------

const ONE_DAY_MS = 24 * 60 * 60 * 1000

export function recordCall(userId: number): void {
  getDb().prepare(`INSERT INTO call_log (user_id, ts) VALUES (?, ?)`).run(userId, Date.now())
}

export function countCallsLast24h(userId: number): number {
  const cutoff = Date.now() - ONE_DAY_MS
  const row = getDb()
    .prepare<[number, number], { c: number }>(
      `SELECT COUNT(*) as c FROM call_log WHERE user_id = ? AND ts >= ?`,
    )
    .get(userId, cutoff)
  return row?.c ?? 0
}

/** Best-effort housekeeping — call occasionally to delete old call_log rows. */
export function pruneCallLog(): void {
  const cutoff = Date.now() - ONE_DAY_MS * 2
  getDb().prepare(`DELETE FROM call_log WHERE ts < ?`).run(cutoff)
}
