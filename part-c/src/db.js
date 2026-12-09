import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ROOT_DIR = path.resolve(__dirname, '../..');

export const DEFAULT_DB_PATH = process.env.DB_PATH
  ? path.resolve(ROOT_DIR, process.env.DB_PATH)
  : path.resolve(__dirname, '../data/dailybrew.sqlite');

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS orders (
  order_id       TEXT PRIMARY KEY,
  customer_phone TEXT NOT NULL,
  customer_name  TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  status         TEXT NOT NULL CHECK (status IN ('packed', 'shipped', 'delivered', 'returned')),
  courier        TEXT NOT NULL DEFAULT '',
  awb            TEXT NOT NULL DEFAULT '',
  pincode        TEXT NOT NULL,
  items          TEXT NOT NULL,
  total          INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tickets (
  ticket_id      TEXT PRIMARY KEY,
  customer_phone TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  channel        TEXT NOT NULL CHECK (channel IN ('whatsapp', 'email', 'chat', 'phone')),
  message        TEXT NOT NULL,
  status         TEXT NOT NULL CHECK (status IN ('open', 'resolved')),
  sent_reply     TEXT,
  replied_at     TEXT
);

CREATE INDEX IF NOT EXISTS idx_orders_phone_created ON orders (customer_phone, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_awb           ON orders (awb);
CREATE INDEX IF NOT EXISTS idx_orders_status_date   ON orders (status, created_at);
CREATE INDEX IF NOT EXISTS idx_tickets_phone_status ON tickets (customer_phone, status);
CREATE INDEX IF NOT EXISTS idx_tickets_status_date  ON tickets (status, created_at DESC);

CREATE TABLE IF NOT EXISTS ticket_replies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id TEXT NOT NULL REFERENCES tickets(ticket_id) ON DELETE CASCADE,
  reply_text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  status_after TEXT NOT NULL CHECK (status_after IN ('open', 'resolved'))
);
CREATE INDEX IF NOT EXISTS idx_ticket_replies_ticket_date ON ticket_replies (ticket_id, created_at DESC);

CREATE TABLE IF NOT EXISTS ai_feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  question TEXT NOT NULL,
  answer TEXT NOT NULL,
  helpful INTEGER NOT NULL CHECK (helpful IN (0, 1)),
  retrieved_ids TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_feedback_created ON ai_feedback (created_at DESC);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'support_agent')),
  created_at TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1))
);
CREATE TABLE IF NOT EXISTS auth_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_expiry ON auth_sessions (expires_at);
`;

export function openDatabase(dbPath = DEFAULT_DB_PATH) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA_SQL);
  return db;
}
