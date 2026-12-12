import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateDatabaseConfig, redactMongoUri } from '../config/database.js';
import { createMongoConnection } from '../mongo/client.js';
import { COLLECTION_INDEXES, ensureCollectionsAndIndexes } from '../mongo/schemas.js';
import { seedCounters, recordMigrationMeta, getMigrationMeta } from '../mongo/counters.js';
import { normalizePhone, classifyTimestamp } from './inventory.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../../..');

export const DEFAULT_LIVE_SQLITE_DB = path.resolve(ROOT_DIR, 'part-c/data/dailybrew.sqlite');
export const DEFAULT_BACKUP_FILE = path.resolve(
  ROOT_DIR,
  'part-c/backups/dailybrew-backup-20261211-182422Z.sqlite'
);
export const DEFAULT_KB_DIR = path.resolve(ROOT_DIR, 'kb');
export const DEFAULT_KB_ARCHIVE_DIR = path.resolve(ROOT_DIR, '.kb-archive');

const REQUIRED_SQLITE_TABLES = [
  'orders',
  'tickets',
  'ticket_replies',
  'ticket_internal_notes',
  'ticket_activity',
  'users',
  'auth_sessions',
  'refresh_tokens',
  'email_verification_tokens',
  'password_reset_tokens',
  'google_link_intents',
  'oauth_states',
  'audit_logs',
  'ai_feedback',
  'schema_migrations',
];

const ORDER_STATUSES = new Set(['packed', 'shipped', 'delivered', 'returned']);
const TICKET_CHANNELS = new Set(['whatsapp', 'email', 'chat', 'phone']);
const TICKET_STATUSES = new Set(['open', 'resolved']);
const WORKFLOW_STATUSES = new Set(['open', 'in_progress', 'pending_customer', 'resolved']);
const TICKET_PRIORITIES = new Set(['low', 'medium', 'high', 'urgent']);
const USER_ROLES = new Set(['admin', 'support_agent']);
const ACCOUNT_STATUSES = new Set(['pending_verification', 'pending_approval', 'approved', 'rejected', 'suspended']);

/**
 * Converts SQLite timestamp strings using verified Phase 2 rules:
 * - iso_local_no_tz (YYYY-MM-DDTHH:mm:ss) -> explicit IST (+05:30)
 * - sqlite_space_datetime (YYYY-MM-DD HH:mm:ss) -> explicit UTC (Z)
 * - iso_utc_z / iso_offset -> direct UTC Date
 */
export function convertSqliteTimestamp(raw, { required = true, field = 'timestamp' } = {}) {
  if (raw === null || raw === undefined || String(raw).trim() === '') {
    if (required) {
      throw new Error(`Missing required timestamp for ${field}`);
    }
    return null;
  }

  const str = String(raw).trim();
  const info = classifyTimestamp(str);
  if (!info.valid) {
    throw new Error(`Unparseable timestamp "${str}" in ${field}`);
  }

  if (info.kind === 'iso_local_no_tz') {
    return new Date(`${str}+05:30`);
  }
  if (info.kind === 'sqlite_space_datetime') {
    return new Date(`${str.replace(' ', 'T')}Z`);
  }
  return new Date(str);
}

function parseJsonField(raw, { expect, field }) {
  let parsed;
  try {
    parsed = JSON.parse(String(raw ?? ''));
  } catch (err) {
    throw new Error(`Malformed JSON in ${field}: ${err.message}`);
  }
  if (expect === 'array' && !Array.isArray(parsed)) {
    throw new Error(`Expected JSON array in ${field}`);
  }
  if (expect === 'object' && (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))) {
    throw new Error(`Expected JSON object in ${field}`);
  }
  return parsed;
}

function readKbFilesFromDir(dirPath, statusLabel, issues) {
  if (!dirPath || !fs.existsSync(dirPath)) return [];
  const files = fs
    .readdirSync(dirPath)
    .filter((f) => /^kb-\d{3,}\.json$/.test(f))
    .sort();

  const docs = [];
  for (const file of files) {
    const fullPath = path.join(dirPath, file);
    const stat = fs.statSync(fullPath);
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(fullPath, 'utf-8'));
    } catch (err) {
      issues.malformedRecords.push({ source: `kb:${file}`, error: `Malformed JSON: ${err.message}` });
      continue;
    }

    if (!parsed?.id || !parsed?.topic || !parsed?.text) {
      issues.malformedRecords.push({ source: `kb:${file}`, error: 'Missing required id, topic, or text' });
      continue;
    }

    const fallbackStamp = new Date(Math.trunc(stat.mtimeMs));
    let createdAt = fallbackStamp;
    let updatedAt = fallbackStamp;
    let archivedAt = statusLabel === 'archived' ? fallbackStamp : null;

    try {
      if (parsed.created_at) createdAt = convertSqliteTimestamp(parsed.created_at, { field: `${file}.created_at` });
      if (parsed.updated_at) updatedAt = convertSqliteTimestamp(parsed.updated_at, { field: `${file}.updated_at` });
      if (statusLabel === 'archived' && parsed.archived_at) {
        archivedAt = convertSqliteTimestamp(parsed.archived_at, { field: `${file}.archived_at` });
      }
    } catch (err) {
      issues.timestampIssues.push({ source: `kb:${file}`, error: err.message });
      continue;
    }

    docs.push({
      _id: String(parsed.id),
      id: String(parsed.id),
      topic: String(parsed.topic).trim().toLowerCase(),
      title:
        typeof parsed.title === 'string' && parsed.title.trim()
          ? parsed.title.trim()
          : String(parsed.text).split(/[.!?]/)[0].slice(0, 96),
      question: typeof parsed.question === 'string' ? parsed.question.trim() : '',
      keywords: Array.isArray(parsed.keywords)
        ? [...new Set(parsed.keywords.map((w) => String(w).trim().toLowerCase()).filter(Boolean))]
        : [],
      text: String(parsed.text),
      status: statusLabel,
      archived_at: archivedAt,
      created_at: createdAt,
      updated_at: updatedAt,
    });
  }
  return docs;
}

function assertNotLiveSqlite(backupPath) {
  const resolvedBackup = path.resolve(backupPath);
  const resolvedLive = path.resolve(DEFAULT_LIVE_SQLITE_DB);
  if (resolvedBackup === resolvedLive) {
    throw new Error(
      `Refusing to read live SQLite database (${resolvedLive}). Specify a verified backup copy instead.`
    );
  }
  if (fs.existsSync(resolvedBackup) && fs.existsSync(resolvedLive)) {
    const bReal = fs.realpathSync(resolvedBackup);
    const lReal = fs.realpathSync(resolvedLive);
    if (bReal === lReal) {
      throw new Error(`Refusing to read live SQLite database (${lReal}).`);
    }
  }
}

function checkUniqueKey(rows, keyFn, label, issues) {
  const seen = new Map();
  for (const row of rows) {
    const key = keyFn(row);
    if (key === null || key === undefined || key === '') continue;
    if (seen.has(key)) {
      issues.duplicateIds.push({ scope: label, key, count: (seen.get(key) || 1) + 1 });
    }
    seen.set(key, (seen.get(key) || 0) + 1);
  }
  return new Set(seen.keys());
}

/**
 * Reads the SQLite backup (read-only) and KB files, transforms all records,
 * and validates IDs, references, JSON fields, and timestamps without writing anything.
 */
export function prepareMigrationPlan({
  backupPath = DEFAULT_BACKUP_FILE,
  kbDir = DEFAULT_KB_DIR,
  kbArchiveDir = DEFAULT_KB_ARCHIVE_DIR,
} = {}) {
  assertNotLiveSqlite(backupPath);
  const resolvedBackup = path.resolve(backupPath);
  if (!fs.existsSync(resolvedBackup)) {
    throw new Error(`Backup SQLite file not found: ${resolvedBackup}`);
  }

  const issues = {
    malformedRecords: [],
    timestampIssues: [],
    duplicateIds: [],
    brokenReferences: [],
  };

  const db = new Database(resolvedBackup, { readonly: true, fileMustExist: true });

  try {
    const integrity = db.pragma('integrity_check', { simple: true });
    if (integrity !== 'ok') {
      throw new Error(`Backup SQLite integrity_check failed: ${integrity}`);
    }

    const existingTables = new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all()
        .map((r) => r.name)
    );
    const missingTables = REQUIRED_SQLITE_TABLES.filter((t) => !existingTables.has(t));
    if (missingTables.length > 0) {
      throw new Error(`Backup SQLite database is missing required tables: ${missingTables.join(', ')}`);
    }

    const sourceCounts = {};
    for (const table of REQUIRED_SQLITE_TABLES) {
      sourceCounts[table] = db.prepare(`SELECT COUNT(*) AS cnt FROM "${table}"`).get().cnt;
    }

    // Helper to safely transform rows and categorize timestamp vs malformed errors
    const transformRows = (tableName, rows, mapper) => {
      const out = [];
      for (const row of rows) {
        try {
          out.push(mapper(row));
        } catch (err) {
          const msg = err.message || String(err);
          if (/timestamp/i.test(msg)) {
            issues.timestampIssues.push({ source: tableName, row, error: msg });
          } else {
            issues.malformedRecords.push({ source: tableName, row, error: msg });
          }
        }
      }
      return out;
    };

    const orders = transformRows('orders', db.prepare('SELECT * FROM orders ORDER BY order_id').all(), (r) => {
      const status = String(r.status || '').trim().toLowerCase();
      if (!ORDER_STATUSES.has(status)) throw new Error(`Invalid order status "${r.status}" on ${r.order_id}`);
      if (!r.order_id || !r.customer_phone || !r.customer_name) throw new Error(`Missing required order fields on ${r.order_id}`);
      return {
        _id: String(r.order_id),
        order_id: String(r.order_id),
        customer_phone: normalizePhone(r.customer_phone),
        customer_name: String(r.customer_name).trim(),
        created_at: convertSqliteTimestamp(r.created_at, { field: `orders(${r.order_id}).created_at` }),
        status,
        courier: String(r.courier ?? ''),
        awb: String(r.awb ?? ''),
        pincode: String(r.pincode ?? ''),
        items: String(r.items ?? ''),
        total: Number(r.total),
      };
    });

    const tickets = transformRows('tickets', db.prepare('SELECT * FROM tickets ORDER BY ticket_id').all(), (r) => {
      const channel = String(r.channel || '').trim().toLowerCase();
      const status = String(r.status || '').trim().toLowerCase();
      const workflowStatus = String(r.workflow_status || (status === 'resolved' ? 'resolved' : 'open')).trim();
      if (!TICKET_CHANNELS.has(channel)) throw new Error(`Invalid ticket channel "${r.channel}" on ${r.ticket_id}`);
      if (!TICKET_STATUSES.has(status)) throw new Error(`Invalid ticket status "${r.status}" on ${r.ticket_id}`);
      if (!WORKFLOW_STATUSES.has(workflowStatus)) throw new Error(`Invalid workflow_status "${workflowStatus}" on ${r.ticket_id}`);
      if (r.priority !== null && r.priority !== undefined && !TICKET_PRIORITIES.has(r.priority)) {
        throw new Error(`Invalid ticket priority "${r.priority}" on ${r.ticket_id}`);
      }
      const createdAt = convertSqliteTimestamp(r.created_at, { field: `tickets(${r.ticket_id}).created_at` });
      return {
        _id: String(r.ticket_id),
        ticket_id: String(r.ticket_id),
        customer_phone: normalizePhone(r.customer_phone),
        customer_email: r.customer_email ? String(r.customer_email).trim().toLowerCase() : null,
        channel,
        message: String(r.message ?? ''),
        status,
        workflow_status: workflowStatus,
        priority: r.priority ?? null,
        assigned_user_id: r.assigned_user_id !== null && r.assigned_user_id !== undefined ? Number(r.assigned_user_id) : null,
        sla_due_at: convertSqliteTimestamp(r.sla_due_at, { required: false, field: `tickets(${r.ticket_id}).sla_due_at` }),
        sent_reply: r.sent_reply ?? null,
        replied_at: convertSqliteTimestamp(r.replied_at, { required: false, field: `tickets(${r.ticket_id}).replied_at` }),
        created_at: createdAt,
        updated_at:
          r.updated_at !== null && r.updated_at !== undefined && String(r.updated_at).trim() !== ''
            ? convertSqliteTimestamp(r.updated_at, { field: `tickets(${r.ticket_id}).updated_at` })
            : createdAt,
      };
    });

    const ticketReplies = transformRows(
      'ticket_replies',
      db.prepare('SELECT * FROM ticket_replies ORDER BY id').all(),
      (r) => {
        if (!TICKET_STATUSES.has(r.status_after)) {
          throw new Error(`Invalid status_after "${r.status_after}" on ticket_replies(${r.id})`);
        }
        return {
          id: Number(r.id),
          ticket_id: String(r.ticket_id),
          actor_user_id: r.actor_user_id !== null && r.actor_user_id !== undefined ? Number(r.actor_user_id) : null,
          reply_text: String(r.reply_text),
          status_after: String(r.status_after),
          ai_assisted: Boolean(r.ai_assisted),
          created_at: convertSqliteTimestamp(r.created_at, { field: `ticket_replies(${r.id}).created_at` }),
        };
      }
    );

    const ticketInternalNotes = transformRows(
      'ticket_internal_notes',
      db.prepare('SELECT * FROM ticket_internal_notes ORDER BY id').all(),
      (r) => ({
        id: Number(r.id),
        ticket_id: String(r.ticket_id),
        author_user_id: r.author_user_id !== null && r.author_user_id !== undefined ? Number(r.author_user_id) : null,
        note_text: String(r.note_text),
        created_at: convertSqliteTimestamp(r.created_at, { field: `ticket_internal_notes(${r.id}).created_at` }),
      })
    );

    const ticketActivity = [];
    for (const r of db.prepare('SELECT * FROM ticket_activity ORDER BY id').all()) {
      let rowFailed = false;
      let createdAt;
      let details;
      try {
        createdAt = convertSqliteTimestamp(r.created_at, { field: `ticket_activity(${r.id}).created_at` });
      } catch (err) {
        issues.timestampIssues.push({ source: 'ticket_activity', row: r, error: err.message });
        rowFailed = true;
      }
      try {
        details = parseJsonField(r.details_json, { expect: 'object', field: `ticket_activity(${r.id}).details_json` });
      } catch (err) {
        issues.malformedRecords.push({ source: 'ticket_activity', row: r, error: err.message });
        rowFailed = true;
      }
      if (!rowFailed) {
        ticketActivity.push({
          id: Number(r.id),
          ticket_id: String(r.ticket_id),
          actor_user_id: r.actor_user_id !== null && r.actor_user_id !== undefined ? Number(r.actor_user_id) : null,
          event_type: String(r.event_type),
          details,
          created_at: createdAt,
        });
      }
    }

    const users = transformRows('users', db.prepare('SELECT * FROM users ORDER BY id').all(), (r) => {
      if (!USER_ROLES.has(r.role)) throw new Error(`Invalid role "${r.role}" on users(${r.id})`);
      if (!ACCOUNT_STATUSES.has(r.account_status)) {
        throw new Error(`Invalid account_status "${r.account_status}" on users(${r.id})`);
      }
      const createdAt = convertSqliteTimestamp(r.created_at, { field: `users(${r.id}).created_at` });
      return {
        id: Number(r.id),
        email: String(r.email).trim().toLowerCase(),
        display_name: String(r.display_name),
        full_name: String(r.full_name || r.display_name),
        password_hash: String(r.password_hash),
        google_id: r.google_id !== null && r.google_id !== undefined && String(r.google_id).trim() !== '' ? String(r.google_id) : null,
        role: String(r.role),
        active: Boolean(r.active),
        account_status: String(r.account_status),
        email_verified: Boolean(r.email_verified),
        approved_by: r.approved_by !== null && r.approved_by !== undefined ? Number(r.approved_by) : null,
        approved_at: convertSqliteTimestamp(r.approved_at, { required: false, field: `users(${r.id}).approved_at` }),
        terms_accepted_at: convertSqliteTimestamp(r.terms_accepted_at, {
          required: false,
          field: `users(${r.id}).terms_accepted_at`,
        }),
        created_at: createdAt,
        updated_at:
          r.updated_at !== null && r.updated_at !== undefined && String(r.updated_at).trim() !== ''
            ? convertSqliteTimestamp(r.updated_at, { field: `users(${r.id}).updated_at` })
            : createdAt,
      };
    });

    const authSessions = transformRows(
      'auth_sessions',
      db.prepare('SELECT * FROM auth_sessions').all(),
      (r) => ({
        _id: String(r.token_hash),
        token_hash: String(r.token_hash),
        user_id: Number(r.user_id),
        expires_at: convertSqliteTimestamp(r.expires_at, { field: `auth_sessions.expires_at` }),
        created_at: convertSqliteTimestamp(r.created_at, { field: `auth_sessions.created_at` }),
      })
    );

    const refreshTokens = transformRows(
      'refresh_tokens',
      db.prepare('SELECT * FROM refresh_tokens').all(),
      (r) => ({
        _id: String(r.token_hash),
        token_hash: String(r.token_hash),
        user_id: Number(r.user_id),
        family_id: String(r.family_id),
        parent_hash: r.parent_hash ?? null,
        replaced_by_hash: r.replaced_by_hash ?? null,
        used_at: convertSqliteTimestamp(r.used_at, { required: false, field: `refresh_tokens.used_at` }),
        revoked_at: convertSqliteTimestamp(r.revoked_at, { required: false, field: `refresh_tokens.revoked_at` }),
        expires_at: convertSqliteTimestamp(r.expires_at, { field: `refresh_tokens.expires_at` }),
        created_at: convertSqliteTimestamp(r.created_at, { field: `refresh_tokens.created_at` }),
      })
    );

    const emailVerificationTokens = transformRows(
      'email_verification_tokens',
      db.prepare('SELECT * FROM email_verification_tokens ORDER BY id').all(),
      (r) => ({
        id: Number(r.id),
        user_id: Number(r.user_id),
        token_hash: String(r.token_hash),
        attempts: Number(r.attempts),
        expires_at: convertSqliteTimestamp(r.expires_at, { field: `email_verification_tokens(${r.id}).expires_at` }),
        created_at: convertSqliteTimestamp(r.created_at, { field: `email_verification_tokens(${r.id}).created_at` }),
        consumed_at: convertSqliteTimestamp(r.consumed_at, {
          required: false,
          field: `email_verification_tokens(${r.id}).consumed_at`,
        }),
      })
    );

    const passwordResetTokens = transformRows(
      'password_reset_tokens',
      db.prepare('SELECT * FROM password_reset_tokens ORDER BY id').all(),
      (r) => ({
        id: Number(r.id),
        user_id: Number(r.user_id),
        token_hash: String(r.token_hash),
        attempts: Number(r.attempts),
        expires_at: convertSqliteTimestamp(r.expires_at, { field: `password_reset_tokens(${r.id}).expires_at` }),
        created_at: convertSqliteTimestamp(r.created_at, { field: `password_reset_tokens(${r.id}).created_at` }),
        consumed_at: convertSqliteTimestamp(r.consumed_at, {
          required: false,
          field: `password_reset_tokens(${r.id}).consumed_at`,
        }),
      })
    );

    const googleLinkIntents = transformRows(
      'google_link_intents',
      db.prepare('SELECT * FROM google_link_intents').all(),
      (r) => ({
        _id: String(r.intent_hash),
        intent_hash: String(r.intent_hash),
        user_id: Number(r.user_id),
        google_id: String(r.google_id),
        provider_email: String(r.provider_email).trim().toLowerCase(),
        attempts: Number(r.attempts),
        expires_at: convertSqliteTimestamp(r.expires_at, { field: `google_link_intents.expires_at` }),
        created_at: convertSqliteTimestamp(r.created_at, { field: `google_link_intents.created_at` }),
      })
    );

    const oauthStates = transformRows(
      'oauth_states',
      db.prepare('SELECT * FROM oauth_states').all(),
      (r) => ({
        _id: String(r.state_hash),
        state_hash: String(r.state_hash),
        nonce_hash: String(r.nonce_hash),
        terms_accepted: Boolean(r.terms_accepted),
        expires_at: convertSqliteTimestamp(r.expires_at, { field: `oauth_states.expires_at` }),
        created_at: convertSqliteTimestamp(r.created_at, { field: `oauth_states.created_at` }),
      })
    );

    const auditLogs = transformRows(
      'audit_logs',
      db.prepare('SELECT * FROM audit_logs ORDER BY id').all(),
      (r) => ({
        id: Number(r.id),
        actor_user_id: r.actor_user_id !== null && r.actor_user_id !== undefined ? Number(r.actor_user_id) : null,
        target_user_id: r.target_user_id !== null && r.target_user_id !== undefined ? Number(r.target_user_id) : null,
        event_type: String(r.event_type),
        ip_address: r.ip_address ?? null,
        details: parseJsonField(r.details_json, { expect: 'object', field: `audit_logs(${r.id}).details_json` }),
        created_at: convertSqliteTimestamp(r.created_at, { field: `audit_logs(${r.id}).created_at` }),
      })
    );

    const aiFeedback = transformRows(
      'ai_feedback',
      db.prepare('SELECT * FROM ai_feedback ORDER BY id').all(),
      (r) => ({
        id: Number(r.id),
        question: String(r.question),
        answer: String(r.answer),
        helpful: Boolean(r.helpful),
        retrieved_ids: parseJsonField(r.retrieved_ids, { expect: 'array', field: `ai_feedback(${r.id}).retrieved_ids` }),
        created_at: convertSqliteTimestamp(r.created_at, { field: `ai_feedback(${r.id}).created_at` }),
      })
    );

    const schemaMigrations = transformRows(
      'schema_migrations',
      db.prepare('SELECT * FROM schema_migrations ORDER BY version').all(),
      (r) => ({
        version: Number(r.version),
        applied_at: convertSqliteTimestamp(r.applied_at, { field: `schema_migrations(${r.version}).applied_at` }),
      })
    );

    const activeKb = readKbFilesFromDir(kbDir, 'active', issues);
    const archivedKb = readKbFilesFromDir(kbArchiveDir, 'archived', issues);
    const knowledgeArticles = [...activeKb, ...archivedKb].sort((a, b) => a.id.localeCompare(b.id));

    // Uniqueness checks across transformed collections
    const orderIds = checkUniqueKey(orders, (d) => d._id, 'orders._id', issues);
    const ticketIds = checkUniqueKey(tickets, (d) => d._id, 'tickets._id', issues);
    checkUniqueKey(ticketReplies, (d) => d.id, 'ticket_replies.id', issues);
    checkUniqueKey(ticketInternalNotes, (d) => d.id, 'ticket_internal_notes.id', issues);
    checkUniqueKey(ticketActivity, (d) => d.id, 'ticket_activity.id', issues);
    const userIds = checkUniqueKey(users, (d) => d.id, 'users.id', issues);
    checkUniqueKey(users, (d) => d.email, 'users.email', issues);
    checkUniqueKey(users, (d) => d.google_id, 'users.google_id', issues);
    checkUniqueKey(authSessions, (d) => d._id, 'auth_sessions._id', issues);
    const refreshHashes = checkUniqueKey(refreshTokens, (d) => d._id, 'refresh_tokens._id', issues);
    checkUniqueKey(emailVerificationTokens, (d) => d.id, 'email_verification_tokens.id', issues);
    checkUniqueKey(passwordResetTokens, (d) => d.id, 'password_reset_tokens.id', issues);
    checkUniqueKey(googleLinkIntents, (d) => d._id, 'google_link_intents._id', issues);
    checkUniqueKey(googleLinkIntents, (d) => d.google_id, 'google_link_intents.google_id', issues);
    checkUniqueKey(oauthStates, (d) => d._id, 'oauth_states._id', issues);
    checkUniqueKey(auditLogs, (d) => d.id, 'audit_logs.id', issues);
    checkUniqueKey(aiFeedback, (d) => d.id, 'ai_feedback.id', issues);
    const kbIds = checkUniqueKey(knowledgeArticles, (d) => d._id, 'knowledge_articles._id', issues);

    // Referential integrity checks
    const checkRef = (rows, refFn, targetSet, relationship, idFn) => {
      for (const row of rows) {
        const refVal = refFn(row);
        if (refVal !== null && refVal !== undefined && !targetSet.has(refVal)) {
          issues.brokenReferences.push({ relationship, rowId: idFn(row), missingRef: refVal });
        }
      }
    };

    checkRef(users, (r) => r.approved_by, userIds, 'users.approved_by -> users.id', (r) => r.id);
    checkRef(tickets, (r) => r.assigned_user_id, userIds, 'tickets.assigned_user_id -> users.id', (r) => r.ticket_id);
    checkRef(ticketReplies, (r) => r.ticket_id, ticketIds, 'ticket_replies.ticket_id -> tickets.ticket_id', (r) => r.id);
    checkRef(ticketReplies, (r) => r.actor_user_id, userIds, 'ticket_replies.actor_user_id -> users.id', (r) => r.id);
    checkRef(ticketInternalNotes, (r) => r.ticket_id, ticketIds, 'ticket_internal_notes.ticket_id -> tickets.ticket_id', (r) => r.id);
    checkRef(ticketInternalNotes, (r) => r.author_user_id, userIds, 'ticket_internal_notes.author_user_id -> users.id', (r) => r.id);
    checkRef(ticketActivity, (r) => r.ticket_id, ticketIds, 'ticket_activity.ticket_id -> tickets.ticket_id', (r) => r.id);
    checkRef(ticketActivity, (r) => r.actor_user_id, userIds, 'ticket_activity.actor_user_id -> users.id', (r) => r.id);
    checkRef(authSessions, (r) => r.user_id, userIds, 'auth_sessions.user_id -> users.id', (r) => r._id.slice(0, 8));
    checkRef(emailVerificationTokens, (r) => r.user_id, userIds, 'email_verification_tokens.user_id -> users.id', (r) => r.id);
    checkRef(passwordResetTokens, (r) => r.user_id, userIds, 'password_reset_tokens.user_id -> users.id', (r) => r.id);
    checkRef(refreshTokens, (r) => r.user_id, userIds, 'refresh_tokens.user_id -> users.id', (r) => r._id.slice(0, 8));
    checkRef(refreshTokens, (r) => r.parent_hash, refreshHashes, 'refresh_tokens.parent_hash -> refresh_tokens._id', (r) => r._id.slice(0, 8));
    checkRef(refreshTokens, (r) => r.replaced_by_hash, refreshHashes, 'refresh_tokens.replaced_by_hash -> refresh_tokens._id', (r) => r._id.slice(0, 8));
    checkRef(googleLinkIntents, (r) => r.user_id, userIds, 'google_link_intents.user_id -> users.id', (r) => r._id.slice(0, 8));
    checkRef(auditLogs, (r) => r.actor_user_id, userIds, 'audit_logs.actor_user_id -> users.id', (r) => r.id);
    checkRef(auditLogs, (r) => r.target_user_id, userIds, 'audit_logs.target_user_id -> users.id', (r) => r.id);

    const maxNumericId = (rows) => rows.reduce((m, r) => (r.id > m ? r.id : m), 0);
    const maxKbNum = knowledgeArticles.reduce((m, a) => {
      const n = Number(a.id.match(/^kb-(\d+)$/)?.[1] || 0);
      return n > m ? n : m;
    }, 0);

    const counterSeeds = {
      users: maxNumericId(users),
      ticket_replies: maxNumericId(ticketReplies),
      ticket_internal_notes: maxNumericId(ticketInternalNotes),
      ticket_activity: maxNumericId(ticketActivity),
      audit_logs: maxNumericId(auditLogs),
      ai_feedback: maxNumericId(aiFeedback),
      email_verification_tokens: maxNumericId(emailVerificationTokens),
      password_reset_tokens: maxNumericId(passwordResetTokens),
      knowledge_articles: maxKbNum,
    };

    const collections = {
      orders,
      tickets,
      ticket_replies: ticketReplies,
      ticket_internal_notes: ticketInternalNotes,
      ticket_activity: ticketActivity,
      users,
      auth_sessions: authSessions,
      refresh_tokens: refreshTokens,
      email_verification_tokens: emailVerificationTokens,
      password_reset_tokens: passwordResetTokens,
      google_link_intents: googleLinkIntents,
      oauth_states: oauthStates,
      audit_logs: auditLogs,
      ai_feedback: aiFeedback,
      knowledge_articles: knowledgeArticles,
    };

    const expectedCounts = Object.fromEntries(
      Object.entries(collections).map(([name, docs]) => [name, docs.length])
    );

    const hasErrors =
      issues.malformedRecords.length > 0 ||
      issues.timestampIssues.length > 0 ||
      issues.duplicateIds.length > 0 ||
      issues.brokenReferences.length > 0;

    return {
      backupPath: resolvedBackup,
      kbDir: path.resolve(kbDir),
      kbArchiveDir: path.resolve(kbArchiveDir),
      integrity,
      sourceCounts,
      expectedCounts,
      kbBreakdown: { active: activeKb.length, archived: archivedKb.length, total: knowledgeArticles.length },
      expectedIdsSummary: {
        ordersSample: [...orderIds].slice(0, 3),
        ticketsSample: [...ticketIds].slice(0, 3),
        usersIds: [...userIds],
        kbIdsRange: kbIds.size ? `${knowledgeArticles[0].id}..${knowledgeArticles[knowledgeArticles.length - 1].id}` : 'none',
      },
      counterSeeds,
      schemaMigrations,
      issues,
      valid: !hasErrors,
      collections,
    };
  } finally {
    db.close();
  }
}

const COLLECTION_MIGRATION_ORDER = [
  { name: 'orders', keyField: '_id' },
  { name: 'users', keyField: 'id' },
  { name: 'tickets', keyField: '_id' },
  { name: 'ticket_replies', keyField: 'id' },
  { name: 'ticket_internal_notes', keyField: 'id' },
  { name: 'ticket_activity', keyField: 'id' },
  { name: 'auth_sessions', keyField: '_id' },
  { name: 'refresh_tokens', keyField: '_id' },
  { name: 'email_verification_tokens', keyField: 'id' },
  { name: 'password_reset_tokens', keyField: 'id' },
  { name: 'google_link_intents', keyField: '_id' },
  { name: 'oauth_states', keyField: '_id' },
  { name: 'audit_logs', keyField: 'id' },
  { name: 'ai_feedback', keyField: 'id' },
  { name: 'knowledge_articles', keyField: '_id' },
];

function canonicalEqual(a, b) {
  const normalizeVal = (v) => {
    if (v instanceof Date) return v.toISOString();
    if (Array.isArray(v)) return v.map(normalizeVal);
    if (v && typeof v === 'object') {
      const out = {};
      for (const k of Object.keys(v).sort()) {
        if (k === '_id' && v._id?.constructor?.name === 'ObjectId') continue;
        out[k] = normalizeVal(v[k]);
      }
      return out;
    }
    return v ?? null;
  };
  return JSON.stringify(normalizeVal(a)) === JSON.stringify(normalizeVal(b));
}

/**
 * Dry-run: reads only backup & KB files, validates all transformations and references,
 * and reports expected counts/IDs without touching MongoDB or SQLite.
 */
export function runMigrationDryRun(options = {}) {
  const plan = prepareMigrationPlan(options);
  return {
    mode: 'dry-run',
    valid: plan.valid,
    backupPath: plan.backupPath,
    integrity: plan.integrity,
    sourceCounts: plan.sourceCounts,
    expectedCounts: plan.expectedCounts,
    kbBreakdown: plan.kbBreakdown,
    expectedIdsSummary: plan.expectedIdsSummary,
    counterSeeds: plan.counterSeeds,
    schemaMigrations: plan.schemaMigrations.map((m) => ({
      version: m.version,
      applied_at: m.applied_at.toISOString(),
    })),
    issues: plan.issues,
  };
}

/**
 * Apply mode: requires explicit target dbName, refuses to overwrite existing records,
 * supports resuming after partial failures via migration_meta checkpoints,
 * uses insert-only operations, seeds counters, and verifies all collection counts.
 */
export async function applyMigration({
  backupPath = DEFAULT_BACKUP_FILE,
  kbDir = DEFAULT_KB_DIR,
  kbArchiveDir = DEFAULT_KB_ARCHIVE_DIR,
  uri = process.env.MONGODB_URI,
  dbName = process.env.MONGODB_DB_NAME,
  env = process.env,
  mongoConnectionFactory = createMongoConnection,
  onBeforeCollection = null,
} = {}) {
  const explicitDbName = typeof dbName === 'string' ? dbName.trim() : '';
  if (!explicitDbName) {
    throw new Error('Explicit target database name is required for --apply (pass --db <name> or set MONGODB_DB_NAME).');
  }

  const config = validateDatabaseConfig({
    ...env,
    DB_BACKEND: 'mongo',
    MONGODB_URI: uri,
    MONGODB_DB_NAME: explicitDbName,
  });

  const plan = prepareMigrationPlan({ backupPath, kbDir, kbArchiveDir });
  if (!plan.valid) {
    throw new Error(
      `Pre-migration validation failed: ${plan.issues.malformedRecords.length} malformed, ` +
        `${plan.issues.timestampIssues.length} timestamp issues, ${plan.issues.duplicateIds.length} duplicate IDs, ` +
        `${plan.issues.brokenReferences.length} broken references.`
    );
  }

  const conn = await mongoConnectionFactory(config);
  const { db } = conn;

  try {
    // Defer TTL indexes until after verification so MongoDB's background TTL monitor
    // cannot sweep already-expired historical tokens/states before counts are verified.
    await ensureCollectionsAndIndexes(db, { includeTtl: false });

    const existingMeta = await getMigrationMeta(db, 'sqlite_migration');
    if (existingMeta?.status === 'completed') {
      throw new Error(
        `Target database "${explicitDbName}" already has migration_meta status "completed". Refusing to overwrite or duplicate existing data.`
      );
    }

    const progress = existingMeta?.collection_progress ? { ...existingMeta.collection_progress } : {};
    const appliedCounts = {};
    const skippedResumed = [];

    const saveProgress = async (status) => {
      await db.collection('migration_meta').updateOne(
        { _id: 'sqlite_migration' },
        {
          $set: {
            data_version: 1,
            source_schema_versions: plan.schemaMigrations.map((m) => m.version),
            source_backup: path.basename(plan.backupPath),
            status,
            collection_progress: progress,
            counts: appliedCounts,
            migrated_at: new Date(),
          },
        },
        { upsert: true }
      );
    };

    const ttlSecondsForCollection = (name) => {
      const specs = COLLECTION_INDEXES[name] || [];
      const ttlSpec = specs.find((s) => s.options?.expireAfterSeconds !== undefined);
      return ttlSpec ? ttlSpec.options.expireAfterSeconds : null;
    };

    const getMinimumExpectedDocs = async (col, name, docs) => {
      const ttlSec = ttlSecondsForCollection(name);
      if (ttlSec === null || docs.length === 0) return docs;
      const indexes = await col.indexes().catch(() => []);
      const activeTtl = indexes.some((idx) => idx.expireAfterSeconds !== undefined);
      if (!activeTtl) return docs;
      const nowMs = Date.now();
      return docs.filter((d) => !(d.expires_at instanceof Date) || d.expires_at.getTime() + ttlSec * 1000 > nowMs);
    };

    await saveProgress('in_progress');

    try {
      for (const { name, keyField } of COLLECTION_MIGRATION_ORDER) {
        if (typeof onBeforeCollection === 'function') {
          await onBeforeCollection(name);
        }

        const docs = plan.collections[name] || [];
        const col = db.collection(name);
        const priorState = progress[name]?.status || 'pending';

        if (priorState === 'completed') {
          const minDocs = await getMinimumExpectedDocs(col, name, docs);
          const currentCount = await col.countDocuments();
          if (currentCount < minDocs.length) {
            throw new Error(
              `Resumption integrity error on "${name}": marked completed but target has ${currentCount} < ${minDocs.length} non-expired docs.`
            );
          }
          appliedCounts[name] = currentCount;
          skippedResumed.push(name);
          continue;
        }

        progress[name] = { status: 'in_progress', expected: docs.length, inserted: 0 };
        await saveProgress('in_progress');

        if (docs.length === 0) {
          progress[name] = { status: 'completed', expected: 0, inserted: 0 };
          appliedCounts[name] = await col.countDocuments();
          await saveProgress('in_progress');
          continue;
        }

        const keys = docs.map((d) => d[keyField]);
        const existingDocs = await col.find({ [keyField]: { $in: keys } }).toArray();

        if (existingDocs.length > 0 && priorState !== 'in_progress') {
          throw new Error(
            `Conflict on collection "${name}": ${existingDocs.length} record(s) already exist in target database "${explicitDbName}" without an in-progress checkpoint. Refusing to overwrite or silently skip.`
          );
        }

        // Check for duplicate email/google_id conflicts in users even if id differs
        if (name === 'users' && priorState !== 'in_progress') {
          const emails = docs.map((d) => d.email);
          const gids = docs.map((d) => d.google_id).filter(Boolean);
          const conflictUser = await col.findOne({
            $or: [
              { email: { $in: emails } },
              ...(gids.length ? [{ google_id: { $in: gids } }] : []),
            ],
          });
          if (conflictUser) {
            throw new Error(
              `Conflict on collection "users": email or google_id already exists in target database "${explicitDbName}".`
            );
          }
        }

        const existingByKey = new Map(existingDocs.map((d) => [d[keyField], d]));
        const toInsert = [];

        for (const doc of docs) {
          const existing = existingByKey.get(doc[keyField]);
          if (existing) {
            // During resume of an interrupted collection, verify identical deterministic parity; refuse any conflict
            if (!canonicalEqual(existing, doc)) {
              throw new Error(
                `Conflict while resuming "${name}" on ${keyField}=${doc[keyField]}: existing target record differs from backup.`
              );
            }
            continue;
          }
          toInsert.push(doc);
        }

        if (toInsert.length > 0) {
          await col.insertMany(toInsert, { ordered: true });
        }

        progress[name] = { status: 'completed', expected: docs.length, inserted: toInsert.length };
        appliedCounts[name] = await col.countDocuments();
        await saveProgress('in_progress');
      }

      // Seed counters safely using $max
      await seedCounters(db, plan.counterSeeds);

      // Post-insertion verification for every collection
      const verification = {};
      for (const { name, keyField } of COLLECTION_MIGRATION_ORDER) {
        const docs = plan.collections[name] || [];
        const requiredDocs = await getMinimumExpectedDocs(db.collection(name), name, docs);
        const col = db.collection(name);
        const totalInTarget = await col.countDocuments();
        const requiredKeys = requiredDocs.map((d) => d[keyField]);
        const matchedSourceCount = docs.length ? await col.countDocuments({ [keyField]: { $in: docs.map((d) => d[keyField]) } }) : 0;
        const matchedRequiredCount = requiredKeys.length
          ? await col.countDocuments({ [keyField]: { $in: requiredKeys } })
          : 0;

        if (matchedRequiredCount !== requiredKeys.length) {
          throw new Error(
            `Post-migration verification failed for "${name}": expected ${requiredKeys.length} migrated keys, found ${matchedRequiredCount}.`
          );
        }

        verification[name] = {
          expectedFromBackup: docs.length,
          matchedInTarget: matchedSourceCount,
          totalInTarget,
        };
      }

      // Activate all TTL indexes only after counts have been verified
      await ensureCollectionsAndIndexes(db, { includeTtl: true });

      await recordMigrationMeta(db, {
        id: 'sqlite_migration',
        dataVersion: 1,
        sourceSchemaVersions: plan.schemaMigrations.map((m) => m.version),
        status: 'completed',
        counts: appliedCounts,
        notes: `Migrated from ${path.basename(plan.backupPath)} (${redactMongoUri(config.uri)})`,
      });

      await db.collection('migration_meta').updateOne(
        { _id: 'sqlite_migration' },
        { $set: { collection_progress: progress, verification } }
      );

      return {
        mode: 'apply',
        targetDatabase: explicitDbName,
        redactedUri: config.redactedUri,
        skippedResumed,
        counterSeeds: plan.counterSeeds,
        verification,
      };
    } catch (err) {
      await saveProgress('failed').catch(() => {});
      throw err;
    }
  } finally {
    await conn.close();
  }
}
