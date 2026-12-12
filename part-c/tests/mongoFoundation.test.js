import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { redactMongoUri, validateDatabaseConfig } from '../src/config/database.js';
import { createMongoConnection, getSharedMongoConnection, closeSharedMongoConnection } from '../src/mongo/client.js';
import { COLLECTION_NAMES, ensureCollectionsAndIndexes } from '../src/mongo/schemas.js';
import { seedCounters, nextSequence, runInTransaction, recordMigrationMeta, getMigrationMeta } from '../src/mongo/counters.js';
import { initializeDatabaseBackend } from '../src/dbBackend.js';
import { createApp } from '../src/app.js';

let replset;
let mongoUri;

test.before(async () => {
  replset = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  mongoUri = replset.getUri();
});

test.after(async () => {
  await closeSharedMongoConnection();
  if (replset) {
    await replset.stop();
  }
});

test('validateDatabaseConfig rejects invalid DB_BACKEND and invalid/missing MONGODB_URI without leaking secrets', () => {
  assert.throws(() => validateDatabaseConfig({ DB_BACKEND: 'postgres' }), /Invalid DB_BACKEND/);
  assert.throws(() => validateDatabaseConfig({ DB_BACKEND: 'mongo' }), /MONGODB_URI is required/);
  assert.throws(
    () => validateDatabaseConfig({ DB_BACKEND: 'mongo', MONGODB_URI: 'https://example.com' }),
    /must begin with mongodb/
  );
  assert.throws(
    () =>
      validateDatabaseConfig({
        DB_BACKEND: 'mongo',
        MONGODB_URI: 'mongodb+srv://<username>:<password>@cluster.mongodb.net/dailybrew',
      }),
    /placeholder/
  );
  assert.throws(
    () =>
      validateDatabaseConfig({
        DB_BACKEND: 'mongo',
        MONGODB_URI: 'mongodb://127.0.0.1:27017',
        MONGODB_DB_NAME: 'bad db name!',
      }),
    /MONGODB_DB_NAME/
  );

  const redacted = redactMongoUri('mongodb+srv://alice:SuperSecret99@cluster0.mongodb.net/dailybrew');
  assert.equal(redacted.includes('SuperSecret99'), false);
  assert.ok(redacted.includes('[REDACTED]:[REDACTED]@'));
});

test('DB_BACKEND=mongo fails fast on unreachable host and never silently falls back to SQLite', async () => {
  await assert.rejects(
    () =>
      initializeDatabaseBackend({
        env: {
          DB_BACKEND: 'mongo',
          MONGODB_URI: 'mongodb://appuser:SecretPass123@127.0.0.1:1/dailybrew',
          MONGODB_DB_NAME: 'dailybrew_fail_test',
          MONGODB_SERVER_SELECTION_TIMEOUT_MS: '300',
        },
      }),
    (err) => {
      assert.equal(err.code === 'MONGO_CONNECT_ERROR' || /connection failed/i.test(err.message), true);
      assert.equal(err.message.includes('SecretPass123'), false);
      return true;
    }
  );
});

test('MongoDB lifecycle, shared connection pooling, schemas, validators, and TTL/unique indexes work', async () => {
  const dbName = `db_schema_${Date.now()}`;
  const conn = await createMongoConnection({ uri: mongoUri, dbName, maxPoolSize: 5 });
  try {
    assert.equal(await conn.ping(), true);
    await ensureCollectionsAndIndexes(conn.db);
    // Idempotent second call
    await ensureCollectionsAndIndexes(conn.db);

    const colNames = (await conn.db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name);
    for (const expected of COLLECTION_NAMES) {
      assert.ok(colNames.includes(expected), `Missing collection ${expected}`);
    }
    assert.equal(COLLECTION_NAMES.length, 18);

    // Schema validator rejects invalid order status
    await assert.rejects(
      () =>
        conn.db.collection('orders').insertOne({
          _id: 'DB999',
          order_id: 'DB999',
          customer_phone: '9876500001',
          customer_name: 'Test',
          created_at: new Date(),
          status: 'invalid_status',
          courier: '',
          awb: '',
          pincode: '560001',
          items: 'Cold Brew',
          total: 540,
        }),
      /Document failed validation/i
    );

    // TTL index check on refresh_tokens (7 days grace) and auth_sessions (0s)
    const refreshIndexes = await conn.db.collection('refresh_tokens').indexes();
    const refreshTtl = refreshIndexes.find((i) => i.name === 'idx_refresh_tokens_ttl');
    assert.equal(refreshTtl.expireAfterSeconds, 604800);

    const sessionIndexes = await conn.db.collection('auth_sessions').indexes();
    const sessionTtl = sessionIndexes.find((i) => i.name === 'idx_auth_sessions_ttl');
    assert.equal(sessionTtl.expireAfterSeconds, 0);

    // rate_limits validator & TTL index check
    const rateLimitIndexes = await conn.db.collection('rate_limits').indexes();
    const rateLimitTtl = rateLimitIndexes.find((i) => i.name === 'idx_rate_limits_ttl');
    assert.equal(rateLimitTtl.expireAfterSeconds, 0);

    await assert.rejects(
      () =>
        conn.db.collection('rate_limits').insertOne({
          _id: 'bad:key',
          totalHits: -1,
          resetTime: new Date(),
        }),
      /Document failed validation/i
    );
    await assert.rejects(
      () =>
        conn.db.collection('rate_limits').insertOne({
          _id: 'bad:date',
          totalHits: 1,
          resetTime: 'not-a-date',
        }),
      /Document failed validation/i
    );
    await assert.rejects(
      () =>
        conn.db.collection('rate_limits').insertOne({
          _id: 'bad:missing-reset',
          totalHits: 1,
        }),
      /Document failed validation/i
    );
    await conn.db.collection('rate_limits').insertOne({
      _id: 'ok:key',
      totalHits: 1,
      resetTime: new Date(Date.now() + 60_000),
    });

    // includeTtl: false defers TTL indexes while still creating all 18 collections
    const deferredDbName = `db_deferred_ttl_${Date.now()}`;
    const deferredDb = conn.client.db(deferredDbName);
    try {
      await ensureCollectionsAndIndexes(deferredDb, { includeTtl: false });
      const deferredCols = (await deferredDb.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name);
      assert.equal(deferredCols.length, 18);
      assert.equal((await deferredDb.collection('oauth_states').indexes()).some((i) => i.name === 'idx_oauth_states_ttl'), false);
      assert.equal((await deferredDb.collection('rate_limits').indexes()).some((i) => i.name === 'idx_rate_limits_ttl'), false);
      await ensureCollectionsAndIndexes(deferredDb, { includeTtl: true });
      assert.equal((await deferredDb.collection('oauth_states').indexes()).some((i) => i.name === 'idx_oauth_states_ttl'), true);
      assert.equal((await deferredDb.collection('rate_limits').indexes()).some((i) => i.name === 'idx_rate_limits_ttl'), true);
    } finally {
      await deferredDb.dropDatabase().catch(() => {});
    }

    // Shared pool reuse
    const shared1 = await getSharedMongoConnection({
      MONGODB_URI: mongoUri,
      MONGODB_DB_NAME: dbName,
    });
    const shared2 = await getSharedMongoConnection({
      MONGODB_URI: mongoUri,
      MONGODB_DB_NAME: dbName,
    });
    assert.equal(shared1, shared2);
    await closeSharedMongoConnection();
  } finally {
    await conn.db.dropDatabase().catch(() => {});
    await conn.close();
  }
});

test('Atomic counters, concurrent ID generation, unique email & partial Google ID constraints, and migration_meta', async () => {
  const backend = await initializeDatabaseBackend({
    env: {
      DB_BACKEND: 'mongo',
      MONGODB_URI: mongoUri,
      MONGODB_DB_NAME: `db_counters_${Date.now()}`,
    },
  });

  try {
    const { mongoDb, repositories } = backend;

    // Seed counters and confirm $max never lowers existing seq
    await seedCounters(mongoDb, { users: 10, knowledge_articles: 18 });
    await seedCounters(mongoDb, { users: 4 });
    const seq11 = await nextSequence(mongoDb, 'users');
    assert.equal(seq11, 11);

    // Concurrent counter allocations yield strictly unique monotonic IDs
    const parallelSeqs = await Promise.all(
      Array.from({ length: 15 }, () => nextSequence(mongoDb, 'audit_logs'))
    );
    assert.equal(new Set(parallelSeqs).size, 15);
    assert.deepEqual([...parallelSeqs].sort((a, b) => a - b), Array.from({ length: 15 }, (_, i) => i + 1));

    // Concurrent KB creations yield unique kb-019..kb-026 IDs
    const kbCreates = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        repositories.knowledgeBase.create({
          title: `Concurrent Article ${i}`,
          topic: 'brewing',
          keywords: ['brew'],
          text: `Concurrent test knowledge article ${i}.`,
        })
      )
    );
    const kbIds = kbCreates.map((a) => a.id).sort();
    assert.equal(new Set(kbIds).size, 8);
    assert.equal(kbIds[0], 'kb-019');
    assert.equal(kbIds[7], 'kb-026');

    // Unique email (normalized) & partial unique google_id (multiple nulls allowed, duplicate string rejected)
    const u1 = await repositories.users.create({
      email: 'Agent@DailyBrew.in',
      full_name: 'Agent One',
      password_hash: 'hash1',
      google_id: null,
      role: 'support_agent',
    });
    const u2 = await repositories.users.create({
      email: 'agent2@dailybrew.in',
      full_name: 'Agent Two',
      password_hash: 'hash2',
      google_id: null,
      role: 'support_agent',
    });
    assert.ok(u1.id !== u2.id);

    await assert.rejects(
      () =>
        repositories.users.create({
          email: '  agent@dailybrew.in ',
          full_name: 'Duplicate Email',
          password_hash: 'hash3',
          role: 'support_agent',
        }),
      (err) => err.statusCode === 409 && /email already exists/i.test(err.message)
    );

    await repositories.users.create({
      email: 'google1@dailybrew.in',
      full_name: 'Google One',
      password_hash: 'hash4',
      google_id: 'google-sub-123',
      role: 'support_agent',
    });

    await assert.rejects(
      () =>
        repositories.users.create({
          email: 'google2@dailybrew.in',
          full_name: 'Google Two',
          password_hash: 'hash5',
          google_id: 'google-sub-123',
          role: 'support_agent',
        }),
      (err) => err.statusCode === 409 && /Google account is already linked/i.test(err.message)
    );

    // Migration metadata tracking
    await recordMigrationMeta(mongoDb, { dataVersion: 1, counts: { orders: 1000 } });
    const meta = await getMigrationMeta(mongoDb);
    assert.equal(meta.data_version, 1);
    assert.equal(meta.counts.orders, 1000);
  } finally {
    await backend.mongoDb.dropDatabase().catch(() => {});
    await backend.close();
  }
});

test('Transaction rollback on error and transient retry safety work reliably', async () => {
  const backend = await initializeDatabaseBackend({
    env: {
      DB_BACKEND: 'mongo',
      MONGODB_URI: mongoUri,
      MONGODB_DB_NAME: `db_tx_${Date.now()}`,
    },
  });

  try {
    const { client, mongoDb, repositories } = backend;

    await repositories.tickets.insert({
      ticket_id: 'T900',
      customer_phone: '9876500099',
      created_at: new Date('2026-12-01T10:00:00Z'),
      channel: 'whatsapp',
      message: 'Where is my order?',
      status: 'open',
    });

    // Simulate failure mid-transaction -> reply insert must roll back completely
    await assert.rejects(
      () =>
        runInTransaction(client, async (session) => {
          await repositories.ticketReplies.create(
            {
              ticketId: 'T900',
              replyText: 'Should be rolled back',
              statusAfter: 'resolved',
            },
            { session }
          );
          await mongoDb.collection('tickets').updateOne(
            { ticket_id: 'T900' },
            { $set: { status: 'resolved' } },
            { session }
          );
          throw new Error('Injected failure before commit');
        }),
      /Injected failure/
    );

    assert.equal(await mongoDb.collection('ticket_replies').countDocuments({ ticket_id: 'T900' }), 0);
    assert.equal((await repositories.tickets.findById('T900')).status, 'open');

    // TransientTransactionError triggers retry and succeeds
    let attempts = 0;
    const retryRes = await runInTransaction(client, async (session) => {
      attempts++;
      if (attempts < 2) {
        const transient = new Error('Simulated WriteConflict');
        transient.errorLabels = ['TransientTransactionError'];
        throw transient;
      }
      await repositories.auditLogs.append({ eventType: 'tx_retry_succeeded' }, { session });
      return 'ok';
    });
    assert.equal(retryRes, 'ok');
    assert.equal(attempts, 2);
    assert.equal(await mongoDb.collection('audit_logs').countDocuments({ event_type: 'tx_retry_succeeded' }), 1);
  } finally {
    await backend.mongoDb.dropDatabase().catch(() => {});
    await backend.close();
  }
});

test('MongoDB repositories + Express app routes preserve API contracts and auth token rotation safety', async () => {
  const refDate = new Date('2026-12-08T12:00:00Z');
  const backend = await initializeDatabaseBackend({
    env: {
      DB_BACKEND: 'mongo',
      MONGODB_URI: mongoUri,
      MONGODB_DB_NAME: `db_repos_${Date.now()}`,
    },
  });

  const app = createApp(backend, { getReferenceDate: () => refDate, authDisabledForTests: true });
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const { repositories } = backend;

    // Seed orders (including stale shipment > 7 days) & tickets (including repeat open tickets)
    await repositories.orders.insert({
      order_id: 'DB10231',
      customer_phone: '9876500011',
      customer_name: 'Asha R',
      created_at: '2026-11-20T10:12:00',
      status: 'shipped',
      courier: 'Delhivery',
      awb: 'DL883201',
      pincode: '560034',
      items: 'Cold Brew 6-pack x1',
      total: 540,
    });
    await repositories.orders.insert({
      order_id: 'DB10233',
      customer_phone: '9876500011',
      customer_name: 'Asha R',
      created_at: '2026-11-25T09:05:00',
      status: 'packed',
      courier: '',
      awb: '',
      pincode: '560034',
      items: 'Instant Coffee x3',
      total: 747,
    });
    await repositories.tickets.insert({
      ticket_id: 'T501',
      customer_phone: '9876500011',
      created_at: '2026-11-26T11:00:00',
      channel: 'whatsapp',
      message: 'where is my order??',
      status: 'open',
    });
    await repositories.tickets.insert({
      ticket_id: 'T503',
      customer_phone: '9876500011',
      created_at: '2026-12-05T11:00:00',
      channel: 'email',
      message: 'Checking again',
      status: 'open',
    });

    // Health endpoint
    const health = await (await fetch(`${baseUrl}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.backend, 'mongo');
    assert.equal(health.counts.orders, 2);
    assert.equal(health.counts.openTickets, 2);

    // Order search by AWB & +91 phone returns newest first
    const awbSearch = await (await fetch(`${baseUrl}/api/orders/search?q=dl883201`)).json();
    assert.equal(awbSearch.found, true);
    assert.equal(awbSearch.matchedBy, 'awb');
    assert.equal(awbSearch.orders[0].order_id, 'DB10233');
    assert.equal(awbSearch.orders[1].order_id, 'DB10231');
    assert.equal(awbSearch.orders[1].is_stale_shipment, true);

    // Flags endpoint
    const flags = await (await fetch(`${baseUrl}/api/flags?days=7`)).json();
    assert.equal(flags.counts.staleShipments, 1);
    assert.equal(flags.counts.repeatOpenTicketCustomers, 1);

    // Ticket reply + note + timeline
    const replyRes = await fetch(`${baseUrl}/api/tickets/T501/reply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ replyText: 'Checking with Delhivery now.', markResolved: true }),
    });
    assert.equal(replyRes.status, 200);
    const replyBody = await replyRes.json();
    assert.equal(replyBody.ticket.status, 'resolved');

    const noteRes = await fetch(`${baseUrl}/api/tickets/T501/internal-notes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ noteText: 'Escalated to hub' }),
    });
    assert.equal(noteRes.status, 201);

    const activity = await (await fetch(`${baseUrl}/api/tickets/T501/activity`)).json();
    assert.ok(activity.events.some((e) => e.type === 'reply_saved'));
    assert.ok(activity.events.some((e) => e.type === 'status_changed'));
    assert.ok(activity.events.some((e) => e.type === 'internal_note_added'));

    // Customer profile & AI feedback
    const customer = await (await fetch(`${baseUrl}/api/customers/9876500011`)).json();
    assert.equal(customer.profile.total_orders, 2);
    assert.equal(customer.profile.total_spend, 1287);

    const fbRes = await fetch(`${baseUrl}/api/brew-buddy/feedback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'q', answer: 'a', helpful: true, retrieved_ids: ['kb-001'] }),
    });
    assert.equal(fbRes.status, 201);

    // Refresh token rotation + reuse family revocation
    const agent = await repositories.users.create({
      email: 'rotate@dailybrew.in',
      full_name: 'Rotate Agent',
      password_hash: 'hash',
      role: 'support_agent',
      active: true,
      email_verified: true,
      account_status: 'approved',
    });
    await repositories.authTokens.createRefreshToken({
      tokenHash: 'tok1',
      userId: agent.id,
      familyId: 'fam1',
      expiresAt: new Date(Date.now() + 3600_000),
    });

    const rot = await repositories.authTokens.rotateRefreshToken({
      currentHash: 'tok1',
      nextTokenHash: 'tok2',
      nextExpiresAt: new Date(Date.now() + 3600_000),
    });
    assert.equal(rot.status, 'rotated');

    // Replaying tok1 triggers reuse detection and revokes tok2 in fam1
    const replay = await repositories.authTokens.rotateRefreshToken({
      currentHash: 'tok1',
      nextTokenHash: 'tok3',
      nextExpiresAt: new Date(Date.now() + 3600_000),
    });
    assert.equal(replay.status, 'reused');
    const tok2 = await repositories.authTokens.findRefreshToken('tok2');
    assert.ok(tok2.revoked_at);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await backend.mongoDb.dropDatabase().catch(() => {});
    await backend.close();
  }
});

test('SQLite backend initialization retains existing behavior on isolated temp DB', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dailybrew-sqlite-backend-'));
  const tmpDb = path.join(tmpDir, 'test.sqlite');
  try {
    const backend = await initializeDatabaseBackend({
      env: { DB_BACKEND: 'sqlite', DB_PATH: tmpDb },
    });
    assert.equal(backend.backend, 'sqlite');
    assert.ok(backend.db);
    const counts = await backend.repositories.analytics.getHealthCounts();
    assert.deepEqual(counts, { orders: 0, tickets: 0, openTickets: 0 });
    await backend.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
