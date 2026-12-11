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
  customer_email TEXT,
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
  actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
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
  full_name TEXT NOT NULL DEFAULT '',
  google_id TEXT,
  role TEXT NOT NULL CHECK (role IN ('admin', 'support_agent')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  account_status TEXT NOT NULL DEFAULT 'approved' CHECK (account_status IN ('pending_verification','pending_approval','approved','rejected','suspended')),
  email_verified INTEGER NOT NULL DEFAULT 1 CHECK (email_verified IN (0, 1)),
  approved_at TEXT,
  approved_by INTEGER REFERENCES users(id),
  terms_accepted_at TEXT
);
CREATE TABLE IF NOT EXISTS auth_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_expiry ON auth_sessions (expires_at);
CREATE TABLE IF NOT EXISTS email_verification_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  consumed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_email_tokens_user_created ON email_verification_tokens (user_id, created_at DESC);
CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  consumed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_password_reset_user_created ON password_reset_tokens (user_id, created_at DESC);
CREATE TABLE IF NOT EXISTS refresh_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  family_id TEXT NOT NULL,
  parent_hash TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  used_at TEXT,
  revoked_at TEXT,
  replaced_by_hash TEXT
);
CREATE INDEX IF NOT EXISTS idx_refresh_family ON refresh_tokens (family_id, expires_at);
CREATE INDEX IF NOT EXISTS idx_refresh_user ON refresh_tokens (user_id, revoked_at);

CREATE TABLE IF NOT EXISTS google_link_intents (
  intent_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  google_id TEXT NOT NULL,
  provider_email TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (google_id)
);
CREATE INDEX IF NOT EXISTS idx_google_link_user_expiry ON google_link_intents (user_id, expires_at);

CREATE TABLE IF NOT EXISTS oauth_states (
  state_hash TEXT PRIMARY KEY,
  nonce_hash TEXT NOT NULL,
  terms_accepted INTEGER NOT NULL CHECK (terms_accepted IN (0, 1)),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_oauth_states_expiry ON oauth_states (expires_at);
CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  target_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  event_type TEXT NOT NULL,
  ip_address TEXT,
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_target ON audit_logs (target_user_id, created_at DESC);
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);
`;

export function openDatabase(dbPath = DEFAULT_DB_PATH) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA_SQL);
  migrateAuthenticationSchema(db);
  migrateTicketOperationsSchema(db);
  return db;
}

function migrateTicketOperationsSchema(db) {
  const migrationApplied = Boolean(db.prepare('SELECT 1 FROM schema_migrations WHERE version = 3').get());
  const ticketColumns = new Set(db.prepare('PRAGMA table_info(tickets)').all().map((column) => column.name));
  const replyColumns = new Set(db.prepare('PRAGMA table_info(ticket_replies)').all().map((column) => column.name));
  db.transaction(() => {
    const additions = [
      ['customer_email', 'TEXT'],
      ['workflow_status', "TEXT NOT NULL DEFAULT 'open'"],
      ['priority', 'TEXT'],
      ['assigned_user_id', 'INTEGER REFERENCES users(id) ON DELETE SET NULL'],
      ['sla_due_at', 'TEXT'],
      ['updated_at', "TEXT NOT NULL DEFAULT ''"],
    ];
    for (const [name, declaration] of additions) {
      if (!ticketColumns.has(name)) db.exec(`ALTER TABLE tickets ADD COLUMN ${name} ${declaration}`);
    }
    if (!replyColumns.has('ai_assisted')) db.exec('ALTER TABLE ticket_replies ADD COLUMN ai_assisted INTEGER NOT NULL DEFAULT 0');
    if (!replyColumns.has('actor_user_id')) db.exec('ALTER TABLE ticket_replies ADD COLUMN actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL');
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_tickets_workflow_updated ON tickets (workflow_status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_tickets_priority_due ON tickets (priority, sla_due_at);
      CREATE INDEX IF NOT EXISTS idx_tickets_assigned_status ON tickets (assigned_user_id, workflow_status);
      CREATE INDEX IF NOT EXISTS idx_tickets_customer_email ON tickets (customer_email COLLATE NOCASE);
      CREATE TABLE IF NOT EXISTS ticket_activity (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ticket_id TEXT NOT NULL REFERENCES tickets(ticket_id) ON DELETE CASCADE,
        actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        event_type TEXT NOT NULL,
        details_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ticket_activity_ticket_date ON ticket_activity (ticket_id, created_at DESC, id DESC);
      CREATE TABLE IF NOT EXISTS ticket_internal_notes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ticket_id TEXT NOT NULL REFERENCES tickets(ticket_id) ON DELETE CASCADE,
        author_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        note_text TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ticket_notes_ticket_date ON ticket_internal_notes (ticket_id, created_at DESC, id DESC);
    `);
    if (!migrationApplied) {
      db.exec(`UPDATE tickets SET workflow_status = CASE WHEN status = 'resolved' THEN 'resolved' ELSE 'open' END;
        UPDATE tickets SET updated_at = COALESCE(NULLIF(replied_at, ''), created_at);
        INSERT INTO ticket_activity(ticket_id,event_type,details_json,created_at)
          SELECT ticket_id,'ticket_created','{}',created_at FROM tickets;
        INSERT INTO schema_migrations (version, applied_at) VALUES (3, datetime('now'));`);
    }
  })();
}

function migrateAuthenticationSchema(db) {
  const additions = [
    ['full_name', "TEXT NOT NULL DEFAULT ''"],
    ['google_id', 'TEXT'],
    ['updated_at', "TEXT NOT NULL DEFAULT ''"],
    ['account_status', "TEXT NOT NULL DEFAULT 'approved'"],
    ['email_verified', 'INTEGER NOT NULL DEFAULT 1'],
    ['approved_at', 'TEXT'],
    ['approved_by', 'INTEGER REFERENCES users(id)'],
    ['terms_accepted_at', 'TEXT'],
  ];
  db.transaction(() => {
    const existing = new Set(db.prepare('PRAGMA table_info(users)').all().map((column) => column.name));
    for (const [name, declaration] of additions) {
      if (!existing.has(name)) db.exec(`ALTER TABLE users ADD COLUMN ${name} ${declaration}`);
    }
    db.exec(`UPDATE users SET full_name = display_name WHERE full_name = '';
      UPDATE users SET updated_at = created_at WHERE updated_at = '';
      UPDATE users SET approved_at = created_at WHERE account_status = 'approved' AND approved_at IS NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_id ON users (google_id) WHERE google_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_users_status_created ON users (account_status, created_at DESC);`);
    db.prepare('INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (1, ?)').run(new Date().toISOString());
    const publicActivationApplied = db.prepare('SELECT 1 FROM schema_migrations WHERE version = 2').get();
    if (!publicActivationApplied) {
      const stamp = new Date().toISOString();
      db.prepare(`UPDATE users SET account_status = 'approved', active = 1,
        approved_at = COALESCE(approved_at, ?), approved_by = NULL, updated_at = ?
        WHERE account_status = 'pending_approval' AND email_verified = 1 AND active = 1`).run(stamp, stamp);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (2, ?)').run(stamp);
    }
  })();
}
