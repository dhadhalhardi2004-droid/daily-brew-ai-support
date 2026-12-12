import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../src/db.js';
import { createSqliteBackup } from '../src/migration/backup.js';
import { runSqliteInventory, formatInventoryMarkdown, normalizePhone } from '../src/migration/inventory.js';

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dailybrew-mig-phase1-'));
}

test('createSqliteBackup creates a consistent copy of a WAL database without modifying source or overwriting', async () => {
  const tmpDir = createTempDir();
  const srcPath = path.join(tmpDir, 'source.sqlite');
  const backupDir = path.join(tmpDir, 'backups');

  try {
    const db = openDatabase(srcPath);
    db.prepare(
      `INSERT INTO orders (order_id, customer_phone, customer_name, created_at, status, courier, awb, pincode, items, total)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run('DB1', '9876500011', 'Asha R', '2026-12-01T10:00:00', 'shipped', 'Delhivery', 'DL100', '560034', 'Cold Brew x1', 540);
    db.close();

    const summary = await createSqliteBackup({
      sourcePath: srcPath,
      backupDir,
      filename: 'snap-1.sqlite',
    });

    assert.equal(summary.integrity, 'ok');
    assert.equal(summary.sourceUnchanged, true);
    assert.ok(fs.existsSync(summary.backupPath));
    assert.ok(summary.tableCount >= 15);

    // Must refuse to overwrite an existing backup
    await assert.rejects(
      () =>
        createSqliteBackup({
          sourcePath: srcPath,
          backupDir,
          filename: 'snap-1.sqlite',
        }),
      /Refusing to overwrite existing backup/
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runSqliteInventory detects duplicates, dangling refs, malformed JSON, timestamp, AWB, and phone anomalies', async () => {
  const tmpDir = createTempDir();
  const srcPath = path.join(tmpDir, 'source.sqlite');
  const backupDir = path.join(tmpDir, 'backups');

  try {
    const db = openDatabase(srcPath);

    // Disable FK pragma temporarily to simulate legacy dirty rows
    db.pragma('foreign_keys = OFF');

    // Users: duplicate normalized email (whitespace/case) + duplicate google_id (via dropped/absent index simulation? No, unique index blocks identical google_id, so test whitespace email & google_link_intents conflict)
    db.prepare(
      `INSERT INTO users (id, email, display_name, password_hash, full_name, google_id, role, created_at, updated_at, active, account_status, email_verified)
       VALUES (1, 'Agent@DailyBrew.in', 'Agent One', 'hash1', 'Agent One', 'gid-100', 'support_agent', '2026-12-01T10:00:00Z', '2026-12-01T09:00:00Z', 1, 'approved', 1)`
    ).run();
    db.prepare(
      `INSERT INTO users (id, email, display_name, password_hash, full_name, google_id, role, created_at, updated_at, active, account_status, email_verified)
       VALUES (2, ' agent@dailybrew.in ', 'Agent Two', 'hash2', 'Agent Two', NULL, 'admin', '2026-12-01 10:00:00', '2026-12-01 10:00:00', 1, 'approved', 1)`
    ).run();

    // Cross-table Google ID conflict in google_link_intents
    db.prepare(
      `INSERT INTO google_link_intents (intent_hash, user_id, google_id, provider_email, attempts, expires_at, created_at)
       VALUES ('intenthash123456', 2, 'gid-100', 'agent@dailybrew.in', 0, '2026-12-02T10:00:00Z', '2026-12-01T10:00:00Z')`
    ).run();

    // Orders: duplicate AWB, packed with AWB, shipped missing AWB, non-standard phone + conflicting customer names
    db.prepare(
      `INSERT INTO orders (order_id, customer_phone, customer_name, created_at, status, courier, awb, pincode, items, total)
       VALUES
       ('DB100', '9876500011', 'Asha R', '2026-12-01T10:00:00', 'shipped', 'Delhivery', 'DL999', '560034', 'Cold Brew x1', 540),
       ('DB101', '+91 9876500011', 'Asha Rao', '2026-12-02T10:00:00', 'shipped', 'Delhivery', 'dl999', '560034', 'Beans x1', 399),
       ('DB102', '9876500022', 'Rohit K', '2026-12-03T10:00:00', 'packed', 'BlueDart', 'BD111', '400050', 'Instant x1', 249),
       ('DB103', '9876500033', 'Meera S', 'not-a-timestamp', 'shipped', 'Delhivery', '', '110017', 'Cold Brew x1', 540)`
    ).run();

    // Tickets: one valid, one unlinked phone, one with dangling assigned_user_id and replied_at < created_at
    db.prepare(
      `INSERT INTO tickets (ticket_id, customer_phone, created_at, channel, message, status, workflow_status, assigned_user_id, replied_at)
       VALUES
       ('T1', '9876500011', '2026-12-05T10:00:00Z', 'whatsapp', 'where is order?', 'open', 'open', 999, '2026-12-04T10:00:00Z'),
       ('T2', '9999988888', '2026-12-05T11:00:00Z', 'email', 'hello', 'open', 'open', NULL, NULL)`
    ).run();

    // Dangling ticket reply, note, activity, session, token
    db.prepare(
      `INSERT INTO ticket_replies (ticket_id, actor_user_id, reply_text, created_at, status_after)
       VALUES ('T_MISSING', 999, 'hi', '2026-12-05T12:00:00Z', 'open')`
    ).run();
    db.prepare(
      `INSERT INTO ticket_internal_notes (ticket_id, author_user_id, note_text, created_at)
       VALUES ('T1', 999, 'internal note', '2026-12-05T12:00:00Z')`
    ).run();
    db.prepare(
      `INSERT INTO ticket_activity (ticket_id, actor_user_id, event_type, details_json, created_at)
       VALUES ('T1', 999, 'custom_event', '123', '2026-12-05T12:00:00Z')`
    ).run();
    db.prepare(
      `INSERT INTO auth_sessions (token_hash, user_id, expires_at, created_at)
       VALUES ('sesshash123456', 999, '2026-12-01T09:00:00Z', '2026-12-01T10:00:00Z')`
    ).run();
    db.prepare(
      `INSERT INTO refresh_tokens (token_hash, user_id, family_id, parent_hash, expires_at, created_at)
       VALUES ('refhash123456', 999, 'fam1', 'missing_parent_hash', '2026-12-02T10:00:00Z', '2026-12-01T10:00:00Z')`
    ).run();

    // Malformed JSON rows
    db.prepare(
      `INSERT INTO ai_feedback (question, answer, helpful, retrieved_ids, created_at)
       VALUES ('q', 'a', 1, '{not_valid_json', '2026-12-05T12:00:00Z')`
    ).run();
    db.prepare(
      `INSERT INTO audit_logs (actor_user_id, target_user_id, event_type, details_json, created_at)
       VALUES (999, 1, 'test', '{broken', '2026-12-05T12:00:00Z')`
    ).run();

    db.close();

    const bkp = await createSqliteBackup({
      sourcePath: srcPath,
      backupDir,
      filename: 'test-backup.sqlite',
    });

    const inv = runSqliteInventory(bkp.backupPath);

    assert.equal(inv.integrityCheck, 'ok');
    assert.ok(inv.totalTables >= 15);
    assert.equal(inv.tables.find((t) => t.table === 'orders').rowCount, 4);
    assert.equal(inv.tables.find((t) => t.table === 'users').rowCount, 2);

    // Normalized email duplicate + unnormalized email + google_id conflict
    assert.equal(inv.identityDuplicates.duplicateNormalizedEmails.length, 1);
    assert.equal(inv.identityDuplicates.duplicateNormalizedEmails[0].normalizedEmail, 'agent@dailybrew.in');
    assert.equal(inv.identityDuplicates.unnormalizedUserEmails.length, 2);
    assert.equal(inv.identityDuplicates.crossTableGoogleIdConflicts.length, 1);

    // Dangling references
    const fkMap = new Map(inv.references.foreignKeyChecks.map((f) => [f.relationship, f.danglingCount]));
    assert.equal(fkMap.get('tickets.assigned_user_id -> users.id'), 1);
    assert.equal(fkMap.get('ticket_replies.ticket_id -> tickets.ticket_id'), 1);
    assert.equal(fkMap.get('ticket_replies.actor_user_id -> users.id'), 1);
    assert.equal(fkMap.get('ticket_internal_notes.author_user_id -> users.id'), 1);
    assert.equal(fkMap.get('ticket_activity.actor_user_id -> users.id'), 1);
    assert.equal(fkMap.get('auth_sessions.user_id -> users.id'), 1);
    assert.equal(fkMap.get('refresh_tokens.user_id -> users.id'), 1);
    assert.equal(fkMap.get('refresh_tokens.parent_hash -> refresh_tokens.token_hash'), 1);
    assert.equal(fkMap.get('audit_logs.actor_user_id -> users.id'), 1);
    assert.equal(inv.references.unlinkedTicketsByPhone.length, 1);
    assert.equal(inv.references.unlinkedTicketsByPhone[0].ticket_id, 'T2');

    // Malformed JSON
    const jsonMap = new Map(inv.jsonFields.map((j) => [j.field, j.invalidCount]));
    assert.equal(jsonMap.get('ai_feedback.retrieved_ids'), 1);
    assert.equal(jsonMap.get('audit_logs.details_json'), 1);
    assert.equal(jsonMap.get('ticket_activity.details_json'), 1);

    // Timestamp anomalies
    assert.equal(inv.timestamps.mixedFormatsDetected, true);
    assert.equal(inv.timestamps.unparseable.length, 1);
    assert.equal(inv.timestamps.unparseable[0].rowId, 'DB103');
    assert.ok(inv.timestamps.chronologicalAnomalies.some((a) => a.issue === 'replied_at < created_at'));
    assert.ok(inv.timestamps.chronologicalAnomalies.some((a) => a.issue === 'updated_at < created_at'));
    assert.ok(inv.timestamps.chronologicalAnomalies.some((a) => a.issue === 'expires_at <= created_at'));

    // AWB & Phone checks
    assert.equal(inv.ordersAndPhones.awb.normalizedDuplicates.length, 1);
    assert.equal(inv.ordersAndPhones.awb.packedWithAwb.length, 1);
    assert.equal(inv.ordersAndPhones.awb.nonPackedMissingAwb.length, 1);
    assert.equal(normalizePhone('+91 9876500011'), '9876500011');
    assert.equal(inv.ordersAndPhones.phones.nonStandardOrderPhones.length, 1);
    assert.equal(inv.ordersAndPhones.phones.orderPhoneCollisions.length, 1);
    assert.equal(inv.ordersAndPhones.phones.inconsistentCustomerNamesForPhone.length, 1);

    // Markdown report contains all sections & MongoDB collection mapping
    const md = formatInventoryMarkdown(inv);
    assert.ok(md.includes('## 1. Table Row Counts'));
    assert.ok(md.includes('## 2. Duplicate Normalized Emails & Google IDs'));
    assert.ok(md.includes('## 3. Dangling References'));
    assert.ok(md.includes('## 4. JSON Field Integrity & Timestamp Anomalies'));
    assert.ok(md.includes('## 5. Existing IDs & Data Types to Preserve in MongoDB'));
    assert.ok(md.includes('## 6. AWB Duplicates & Phone-Number Normalization'));
    assert.ok(md.includes('## 7. Proposed SQLite-to-MongoDB Atlas Collection Mapping'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
