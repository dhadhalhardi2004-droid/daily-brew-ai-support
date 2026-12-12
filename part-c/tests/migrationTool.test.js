import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { openDatabase } from '../src/db.js';
import { createSqliteBackup } from '../src/migration/backup.js';
import {
  DEFAULT_LIVE_SQLITE_DB,
  convertSqliteTimestamp,
  prepareMigrationPlan,
  runMigrationDryRun,
  applyMigration,
} from '../src/migration/migrator.js';
import { runCli } from '../scripts/migrateSqliteToMongo.js';

let replset;
let mongoUri;

test.before(async () => {
  replset = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  mongoUri = replset.getUri();
});

test.after(async () => {
  if (replset) {
    await replset.stop();
  }
});

function buildFullFixture() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dailybrew-phase4-'));
  const liveDbPath = path.join(tmpDir, 'source.sqlite');
  const backupDir = path.join(tmpDir, 'backups');
  const kbDir = path.join(tmpDir, 'kb');
  const kbArchiveDir = path.join(tmpDir, '.kb-archive');
  fs.mkdirSync(kbDir, { recursive: true });
  fs.mkdirSync(kbArchiveDir, { recursive: true });

  // Active & archived KB JSON files
  fs.writeFileSync(
    path.join(kbDir, 'kb-001.json'),
    JSON.stringify({ id: 'kb-001', topic: 'storage', keywords: ['fridge'], text: 'Keep cold brew refrigerated.' })
  );
  fs.writeFileSync(
    path.join(kbArchiveDir, 'kb-002.json'),
    JSON.stringify({ id: 'kb-002', topic: 'offers', keywords: ['old'], text: 'Archived promo.', title: 'Old Promo' })
  );

  const db = openDatabase(liveDbPath);

  // 1. users (2 rows, password hash + google_id + booleans)
  db.prepare(
    `INSERT INTO users (id, email, display_name, full_name, password_hash, google_id, role, created_at, updated_at, active, account_status, email_verified, approved_by, approved_at, terms_accepted_at)
     VALUES
     (1, 'Admin@DailyBrew.in', 'Admin', 'Daily Brew Admin', '$2b$12$adminhashvalue', NULL, 'admin', '2026-12-10T05:59:31.609Z', '2026-12-10T06:15:31.630Z', 1, 'approved', 1, NULL, '2026-12-10T06:15:31.630Z', '2026-12-10T05:59:31.609Z'),
     (2, 'agent@dailybrew.in', 'Agent', 'Support Agent', '$2b$12$agenthashvalue', 'google-sub-777', 'support_agent', '2026-12-10T06:20:00.000Z', '2026-12-10T06:20:00.000Z', 1, 'approved', 1, 1, '2026-12-10T06:20:00.000Z', '2026-12-10T06:20:00.000Z')`
  ).run();

  // 2. orders (2 rows, IST local timestamps)
  db.prepare(
    `INSERT INTO orders (order_id, customer_phone, customer_name, created_at, status, courier, awb, pincode, items, total)
     VALUES
     ('DB10231', '9876500011', 'Asha R', '2026-11-20T10:12:00', 'shipped', 'Delhivery', 'DL883201', '560034', 'Cold Brew 6-pack x1', 540),
     ('DB10233', '9876500011', 'Asha R', '2026-11-25T09:05:00', 'packed', '', '', '560034', 'Instant Coffee x3', 747)`
  ).run();

  // 3. tickets
  db.prepare(
    `INSERT INTO tickets (ticket_id, customer_phone, created_at, channel, message, status, customer_email, sent_reply, replied_at, workflow_status, priority, assigned_user_id, sla_due_at, updated_at)
     VALUES
     ('T501', '9876500011', '2026-11-26T11:00:00', 'whatsapp', 'where is my order??', 'open', 'Asha@Example.com', NULL, NULL, 'in_progress', 'high', 2, '2026-11-26T19:00:00', '2026-11-26T11:30:00')`
  ).run();

  // 4. ticket_replies
  db.prepare(
    `INSERT INTO ticket_replies (id, ticket_id, actor_user_id, reply_text, created_at, status_after, ai_assisted)
     VALUES (1, 'T501', 2, 'Checking with Delhivery now.', '2026-11-26T11:30:00', 'open', 1)`
  ).run();

  // 5. ticket_internal_notes
  db.prepare(
    `INSERT INTO ticket_internal_notes (id, ticket_id, author_user_id, note_text, created_at)
     VALUES (1, 'T501', 2, 'Escalated to courier desk.', '2026-11-26T11:31:00')`
  ).run();

  // 6. ticket_activity
  db.prepare(
    `INSERT INTO ticket_activity (id, ticket_id, actor_user_id, event_type, details_json, created_at)
     VALUES (5, 'T501', 2, 'reply_saved', '{"aiAssisted":true,"replyId":1}', '2026-11-26T11:30:00')`
  ).run();

  // 7. auth_sessions
  db.prepare(
    `INSERT INTO auth_sessions (token_hash, user_id, expires_at, created_at)
     VALUES ('sess_hash_001', 1, '2026-12-20T00:00:00.000Z', '2026-12-10T06:00:00.000Z')`
  ).run();

  // 8. refresh_tokens (chain with parent/replaced_by)
  db.prepare(
    `INSERT INTO refresh_tokens (token_hash, user_id, family_id, parent_hash, expires_at, created_at, used_at, revoked_at, replaced_by_hash)
     VALUES
     ('ref_hash_001', 1, 'fam_1', NULL, '2026-12-20T00:00:00.000Z', '2026-12-10T06:00:00.000Z', '2026-12-10T06:10:00.000Z', NULL, 'ref_hash_002'),
     ('ref_hash_002', 1, 'fam_1', 'ref_hash_001', '2026-12-20T00:00:00.000Z', '2026-12-10T06:10:00.000Z', NULL, NULL, NULL)`
  ).run();

  // 9. email_verification_tokens
  db.prepare(
    `INSERT INTO email_verification_tokens (id, user_id, token_hash, expires_at, attempts, created_at, consumed_at)
     VALUES (1, 2, 'otp_email_hash_1', '2026-12-10T06:30:00.000Z', 0, '2026-12-10T06:20:00.000Z', '2026-12-10T06:21:00.000Z')`
  ).run();

  // 10. password_reset_tokens
  db.prepare(
    `INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, attempts, created_at, consumed_at)
     VALUES (1, 2, 'otp_reset_hash_1', '2026-12-10T07:00:00.000Z', 1, '2026-12-10T06:50:00.000Z', NULL)`
  ).run();

  // 11. google_link_intents
  db.prepare(
    `INSERT INTO google_link_intents (intent_hash, user_id, google_id, provider_email, attempts, expires_at, created_at)
     VALUES ('link_intent_hash_1', 1, 'google-sub-999', 'Admin@DailyBrew.in', 0, '2026-12-10T08:00:00.000Z', '2026-12-10T07:55:00.000Z')`
  ).run();

  // 12. oauth_states
  db.prepare(
    `INSERT INTO oauth_states (state_hash, nonce_hash, terms_accepted, expires_at, created_at)
     VALUES ('oauth_state_hash_1', 'oauth_nonce_hash_1', 1, '2026-12-10T08:10:00.000Z', '2026-12-10T08:00:00.000Z')`
  ).run();

  // 13. audit_logs
  db.prepare(
    `INSERT INTO audit_logs (id, actor_user_id, target_user_id, event_type, ip_address, details_json, created_at)
     VALUES (10, 1, 2, 'user_approved', '127.0.0.1', '{"note":"verified"}', '2026-12-10T06:20:00.000Z')`
  ).run();

  // 14. ai_feedback
  db.prepare(
    `INSERT INTO ai_feedback (id, question, answer, helpful, retrieved_ids, created_at)
     VALUES (3, 'Cold brew shelf life?', '7 days opened.', 1, '["kb-001"]', '2026-12-10T09:00:00.000Z')`
  ).run();

  // 15. schema_migrations already populated by openDatabase (versions 1, 2, 3)

  db.close();
  return { tmpDir, liveDbPath, backupDir, kbDir, kbArchiveDir };
}

test('convertSqliteTimestamp enforces verified IST (+05:30) and UTC rules', () => {
  const ist = convertSqliteTimestamp('2026-11-20T10:12:00');
  assert.equal(ist.toISOString(), '2026-11-20T04:42:00.000Z');

  const sqliteUtc = convertSqliteTimestamp('2026-12-10 13:30:42');
  assert.equal(sqliteUtc.toISOString(), '2026-12-10T13:30:42.000Z');

  const explicitUtc = convertSqliteTimestamp('2026-12-10T05:59:31.609Z');
  assert.equal(explicitUtc.toISOString(), '2026-12-10T05:59:31.609Z');

  assert.throws(() => convertSqliteTimestamp('bad-date'), /Unparseable timestamp/);
});

test('Migrator refuses reading live SQLite DB and dry-run validates all 15 tables + active/archived KB safely', async () => {
  assert.throws(
    () => runMigrationDryRun({ backupPath: DEFAULT_LIVE_SQLITE_DB }),
    /Refusing to read live SQLite database/
  );

  const fx = buildFullFixture();
  try {
    const bkp = await createSqliteBackup({
      sourcePath: fx.liveDbPath,
      backupDir: fx.backupDir,
      filename: 'fixture-backup.sqlite',
    });

    const dryRun = await runCli(
      ['--dry-run', '--backup', bkp.backupPath, '--kb', fx.kbDir, '--kb-archive', fx.kbArchiveDir],
      {}
    );

    assert.equal(dryRun.mode, 'dry-run');
    assert.equal(dryRun.valid, true);
    assert.equal(dryRun.kbBreakdown.active, 1);
    assert.equal(dryRun.kbBreakdown.archived, 1);
    assert.equal(dryRun.expectedCounts.orders, 2);
    assert.equal(dryRun.expectedCounts.users, 2);
    assert.equal(dryRun.expectedCounts.knowledge_articles, 2);
    assert.equal(dryRun.counterSeeds.users, 2);
    assert.equal(dryRun.counterSeeds.ticket_activity, 5);
    assert.equal(dryRun.counterSeeds.audit_logs, 10);
    assert.equal(dryRun.counterSeeds.ai_feedback, 3);
    assert.equal(dryRun.counterSeeds.knowledge_articles, 2);

    const plan = prepareMigrationPlan({
      backupPath: bkp.backupPath,
      kbDir: fx.kbDir,
      kbArchiveDir: fx.kbArchiveDir,
    });

    // Verify IDs, hashes, booleans, JSON, timestamps, and archived KB status
    const admin = plan.collections.users.find((u) => u.id === 1);
    assert.equal(admin.email, 'admin@dailybrew.in');
    assert.equal(admin.password_hash, '$2b$12$adminhashvalue');
    assert.equal(admin.active, true);
    assert.equal(admin.email_verified, true);

    const agent = plan.collections.users.find((u) => u.id === 2);
    assert.equal(agent.google_id, 'google-sub-777');

    assert.equal(plan.collections.orders[0].created_at.toISOString(), '2026-11-20T04:42:00.000Z');
    assert.deepEqual(plan.collections.ticket_activity[0].details, { aiAssisted: true, replyId: 1 });
    assert.deepEqual(plan.collections.ai_feedback[0].retrieved_ids, ['kb-001']);
    assert.equal(plan.collections.ai_feedback[0].helpful, true);
    assert.equal(plan.collections.oauth_states[0].terms_accepted, true);
    assert.equal(plan.collections.refresh_tokens[0].token_hash, 'ref_hash_001');

    const kbArchived = plan.collections.knowledge_articles.find((k) => k.id === 'kb-002');
    assert.equal(kbArchived.status, 'archived');
    assert.ok(kbArchived.archived_at instanceof Date);
  } finally {
    fs.rmSync(fx.tmpDir, { recursive: true, force: true });
  }
});

test('Dry-run detects duplicate IDs, duplicate normalized emails, malformed JSON/timestamps, and broken references', async () => {
  const fx = buildFullFixture();
  try {
    // Inject corruptions into a separate fixture DB
    const db = openDatabase(fx.liveDbPath);
    db.pragma('foreign_keys = OFF');
    db.prepare(
      `INSERT INTO ticket_activity (id, ticket_id, actor_user_id, event_type, details_json, created_at)
       VALUES (99, 'T_NONEXISTENT', 999, 'bad', '{broken_json', 'not-a-timestamp')`
    ).run();
    db.prepare(
      `INSERT INTO users (id, email, display_name, full_name, password_hash, role, created_at, updated_at, active, account_status, email_verified)
       VALUES (3, ' ADMIN@dailybrew.in ', 'Dup', 'Dup', 'hash', 'support_agent', '2026-12-10T06:00:00Z', '2026-12-10T06:00:00Z', 1, 'approved', 1)`
    ).run();
    db.close();

    // Add conflicting KB ID across active + archived
    fs.writeFileSync(
      path.join(fx.kbArchiveDir, 'kb-001.json'),
      JSON.stringify({ id: 'kb-001', topic: 'storage', text: 'Duplicate ID conflict' })
    );

    const bkp = await createSqliteBackup({
      sourcePath: fx.liveDbPath,
      backupDir: fx.backupDir,
      filename: 'corrupt-backup.sqlite',
    });

    const dryRun = runMigrationDryRun({
      backupPath: bkp.backupPath,
      kbDir: fx.kbDir,
      kbArchiveDir: fx.kbArchiveDir,
    });

    assert.equal(dryRun.valid, false);
    assert.ok(dryRun.issues.malformedRecords.length >= 1);
    assert.ok(dryRun.issues.timestampIssues.length >= 1);
    assert.ok(dryRun.issues.duplicateIds.some((d) => d.scope === 'users.email'));
    assert.ok(dryRun.issues.duplicateIds.some((d) => d.scope === 'knowledge_articles._id'));

    // Also test broken reference with valid JSON/timestamp
    const fx2 = buildFullFixture();
    try {
      const db2 = openDatabase(fx2.liveDbPath);
      db2.pragma('foreign_keys = OFF');
      db2.prepare(
        `INSERT INTO ticket_replies (id, ticket_id, actor_user_id, reply_text, created_at, status_after, ai_assisted)
         VALUES (2, 'T_MISSING', 999, 'orphan', '2026-12-10T06:00:00Z', 'open', 0)`
      ).run();
      db2.close();
      const bkp2 = await createSqliteBackup({
        sourcePath: fx2.liveDbPath,
        backupDir: fx2.backupDir,
        filename: 'broken-ref.sqlite',
      });
      const dryRun2 = runMigrationDryRun({
        backupPath: bkp2.backupPath,
        kbDir: fx2.kbDir,
        kbArchiveDir: fx2.kbArchiveDir,
      });
      assert.equal(dryRun2.valid, false);
      assert.ok(
        dryRun2.issues.brokenReferences.some((r) => r.relationship === 'ticket_replies.ticket_id -> tickets.ticket_id')
      );
      assert.ok(
        dryRun2.issues.brokenReferences.some((r) => r.relationship === 'ticket_replies.actor_user_id -> users.id')
      );
    } finally {
      fs.rmSync(fx2.tmpDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(fx.tmpDir, { recursive: true, force: true });
  }
});

test('Apply mode requires explicit dbName, recovers from partial failures, and protects existing records', async () => {
  const fx = buildFullFixture();
  const targetDbName = `phase4_apply_${Date.now()}`;
  const conflictDbName = `phase4_conflict_${Date.now()}`;

  try {
    const bkp = await createSqliteBackup({
      sourcePath: fx.liveDbPath,
      backupDir: fx.backupDir,
      filename: 'apply-backup.sqlite',
    });

    // 1. Must require explicit target dbName
    await assert.rejects(
      () =>
        applyMigration({
          backupPath: bkp.backupPath,
          kbDir: fx.kbDir,
          kbArchiveDir: fx.kbArchiveDir,
          uri: mongoUri,
          dbName: '',
          env: {},
        }),
      /Explicit target database name is required/
    );

    // 2. Partial migration failure simulation: fail right before 'audit_logs'
    await assert.rejects(
      () =>
        applyMigration({
          backupPath: bkp.backupPath,
          kbDir: fx.kbDir,
          kbArchiveDir: fx.kbArchiveDir,
          uri: mongoUri,
          dbName: targetDbName,
          onBeforeCollection: async (name) => {
            if (name === 'audit_logs') {
              throw new Error('Simulated network drop before audit_logs');
            }
          },
        }),
      /Simulated network drop/
    );

    // 3. Resume apply: must skip already-completed collections, insert remaining ones, seed counters, and verify counts
    const resumed = await applyMigration({
      backupPath: bkp.backupPath,
      kbDir: fx.kbDir,
      kbArchiveDir: fx.kbArchiveDir,
      uri: mongoUri,
      dbName: targetDbName,
    });

    assert.equal(resumed.mode, 'apply');
    assert.ok(resumed.skippedResumed.includes('orders'));
    assert.ok(resumed.skippedResumed.includes('users'));
    assert.equal(resumed.verification.orders.matchedInTarget, 2);
    assert.equal(resumed.verification.audit_logs.matchedInTarget, 1);
    assert.equal(resumed.verification.knowledge_articles.matchedInTarget, 2);
    assert.equal(resumed.counterSeeds.audit_logs, 10);

    // 4. Re-running apply on completed target DB must refuse to overwrite
    await assert.rejects(
      () =>
        applyMigration({
          backupPath: bkp.backupPath,
          kbDir: fx.kbDir,
          kbArchiveDir: fx.kbArchiveDir,
          uri: mongoUri,
          dbName: targetDbName,
        }),
      /already has migration_meta status "completed"/
    );

    // 5. Existing conflicting records in a target DB without checkpoint must be refused (never overwritten/silently skipped)
    const { MongoClient } = await import('mongodb');
    const c = new MongoClient(mongoUri);
    await c.connect();
    try {
      const conflictDb = c.db(conflictDbName);
      await conflictDb.collection('orders').insertOne({
        _id: 'DB10231',
        order_id: 'DB10231',
        customer_phone: '9876500011',
        customer_name: 'Existing Different Name',
        created_at: new Date(),
        status: 'delivered',
        courier: 'Delhivery',
        awb: 'DL883201',
        pincode: '560034',
        items: 'Existing',
        total: 999,
      });

      await assert.rejects(
        () =>
          applyMigration({
            backupPath: bkp.backupPath,
            kbDir: fx.kbDir,
            kbArchiveDir: fx.kbArchiveDir,
            uri: mongoUri,
            dbName: conflictDbName,
          }),
        /Conflict on collection "orders"/
      );

      // Existing record must remain untouched (not overwritten or deleted)
      const untouched = await conflictDb.collection('orders').findOne({ _id: 'DB10231' });
      assert.equal(untouched.customer_name, 'Existing Different Name');
      assert.equal(untouched.total, 999);
    } finally {
      await c.db(conflictDbName).dropDatabase().catch(() => {});
      await c.db(targetDbName).dropDatabase().catch(() => {});
      await c.close();
    }
  } finally {
    fs.rmSync(fx.tmpDir, { recursive: true, force: true });
  }
});

test('Apply mode defers TTL indexes until after verification so expired oauth_states cannot race verification', async () => {
  const fx = buildFullFixture();
  const ttlDbName = `phase4_ttl_safe_${Date.now()}`;
  const { MongoClient } = await import('mongodb');
  const client = new MongoClient(mongoUri);
  await client.connect();

  try {
    const bkp = await createSqliteBackup({
      sourcePath: fx.liveDbPath,
      backupDir: fx.backupDir,
      filename: 'ttl-race-backup.sqlite',
    });

    let oauthTtlDuringInsert = null;
    const result = await applyMigration({
      backupPath: bkp.backupPath,
      kbDir: fx.kbDir,
      kbArchiveDir: fx.kbArchiveDir,
      uri: mongoUri,
      dbName: ttlDbName,
      onBeforeCollection: async (name) => {
        if (name === 'oauth_states') {
          const indexes = await client.db(ttlDbName).collection('oauth_states').indexes();
          oauthTtlDuringInsert = indexes.some((i) => i.expireAfterSeconds !== undefined);
        }
      },
    });

    assert.equal(oauthTtlDuringInsert, false, 'TTL index must be deferred during oauth_states insertion/verification');
    assert.equal(result.verification.oauth_states.expectedFromBackup, 1);
    assert.equal(result.verification.oauth_states.matchedInTarget, 1);

    const db = client.db(ttlDbName);
    const cols = (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name);
    assert.ok(cols.includes('rate_limits'));
    assert.equal((await db.collection('oauth_states').indexes()).some((i) => i.name === 'idx_oauth_states_ttl'), true);
    assert.equal((await db.collection('rate_limits').indexes()).some((i) => i.name === 'idx_rate_limits_ttl'), true);

    // Also verify resumption tolerates a pre-existing TTL index having swept an already-expired oauth_states doc
    const preTtlDbName = `phase4_ttl_resumed_${Date.now()}`;
    const preTtlDb = client.db(preTtlDbName);
    const { ensureCollectionsAndIndexes } = await import('../src/mongo/schemas.js');
    await ensureCollectionsAndIndexes(preTtlDb, { includeTtl: true });
    await preTtlDb.collection('migration_meta').updateOne(
      { _id: 'sqlite_migration' },
      {
        $set: {
          data_version: 1,
          status: 'in_progress',
          collection_progress: {
            orders: { status: 'completed', expected: 2, inserted: 2 },
            users: { status: 'completed', expected: 2, inserted: 2 },
            tickets: { status: 'completed', expected: 1, inserted: 1 },
            ticket_replies: { status: 'completed', expected: 1, inserted: 1 },
            ticket_internal_notes: { status: 'completed', expected: 1, inserted: 1 },
            ticket_activity: { status: 'completed', expected: 1, inserted: 1 },
            auth_sessions: { status: 'completed', expected: 1, inserted: 1 },
            refresh_tokens: { status: 'completed', expected: 2, inserted: 2 },
            email_verification_tokens: { status: 'completed', expected: 1, inserted: 1 },
            password_reset_tokens: { status: 'completed', expected: 1, inserted: 1 },
            google_link_intents: { status: 'completed', expected: 1, inserted: 1 },
            oauth_states: { status: 'completed', expected: 1, inserted: 1 },
          },
          migrated_at: new Date(),
        },
      },
      { upsert: true }
    );
    // Insert the non-TTL-expired docs that were "completed", omitting TTL-expired google_link_intents & oauth_states
    const plan = prepareMigrationPlan({ backupPath: bkp.backupPath, kbDir: fx.kbDir, kbArchiveDir: fx.kbArchiveDir });
    for (const name of [
      'orders',
      'users',
      'tickets',
      'ticket_replies',
      'ticket_internal_notes',
      'ticket_activity',
      'auth_sessions',
      'refresh_tokens',
      'email_verification_tokens',
      'password_reset_tokens',
    ]) {
      await preTtlDb.collection(name).insertMany(plan.collections[name]);
    }
    const resumed = await applyMigration({
      backupPath: bkp.backupPath,
      kbDir: fx.kbDir,
      kbArchiveDir: fx.kbArchiveDir,
      uri: mongoUri,
      dbName: preTtlDbName,
    });
    assert.equal(resumed.verification.audit_logs.matchedInTarget, 1);
    assert.equal(resumed.verification.knowledge_articles.matchedInTarget, 2);

    await preTtlDb.dropDatabase().catch(() => {});
  } finally {
    await client.db(ttlDbName).dropDatabase().catch(() => {});
    await client.close();
    fs.rmSync(fx.tmpDir, { recursive: true, force: true });
  }
});
