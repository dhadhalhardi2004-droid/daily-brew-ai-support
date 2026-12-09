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
`;

export function openDatabase(dbPath = DEFAULT_DB_PATH) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.exec(SCHEMA_SQL);
  return db;
}
