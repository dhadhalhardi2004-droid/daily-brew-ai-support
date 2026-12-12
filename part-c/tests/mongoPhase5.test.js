import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { initializeDatabaseBackend } from '../src/dbBackend.js';
import { createApp } from '../src/app.js';
import { createMongoRateLimitStore } from '../src/mongo/rateLimitStore.js';
import { closeSharedMongoConnection } from '../src/mongo/client.js';
import { resetServerlessAppCache } from '../src/serverlessApp.js';
import { createVercelHandler } from '../../api/index.js';
import { loadKbEntriesAsync, invalidateKbCache } from '../../part-b/src/kbLoader.js';
import { answerOptimized } from '../../part-b/src/optimized.js';
import { createBrewBuddyApp } from '../../part-b/src/apiServer.js';

let replset;
let mongoUri;

const baseEnv = {
  NODE_ENV: 'test',
  FRONTEND_URL: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'a'.repeat(48),
  JWT_REFRESH_SECRET: 'b'.repeat(48),
  OTP_HASH_SECRET: 'c'.repeat(48),
  ADMIN_BOOTSTRAP_EMAIL: 'admin@dailybrew.test',
  ADMIN_BOOTSTRAP_PASSWORD: 'Admin!TestPassword2026',
  GOOGLE_CLIENT_ID: 'test-client',
  GOOGLE_CLIENT_SECRET: 'test-secret',
  GOOGLE_CALLBACK_URL: 'http://localhost/api/auth/google/callback',
};
const strongPassword = 'Agent!TestPassword2026';

test.before(async () => {
  replset = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  mongoUri = replset.getUri();
});

test.after(async () => {
  await closeSharedMongoConnection();
  resetServerlessAppCache();
  if (replset) {
    await replset.stop();
  }
});

async function createMongoFixture({ now = () => new Date('2026-12-10T10:00:00.000Z'), googleClient, extraEnv = {} } = {}) {
  let currentTime = now();
  const dbName = `phase5_${Date.now()}_${Math.floor(Math.random() * 100000)}`;
  const runtimeEnv = { ...baseEnv, DB_BACKEND: 'mongo', MONGODB_URI: mongoUri, MONGODB_DB_NAME: dbName, ...extraEnv };
  const backend = await initializeDatabaseBackend({ env: runtimeEnv });

  const codes = { verify: [], reset: [] };
  const mailer = {
    isConfigured: true,
    verify: async (email, code) => codes.verify.push({ email, code }),
    reset: async (email, code) => codes.reset.push({ email, code }),
    approved: async () => {},
    rejected: async () => {},
    passwordChanged: async () => {},
    securityNotice: async () => {},
  };

  const app = createApp(backend, {
    env: runtimeEnv,
    authOptions: { mailer, nowFn: () => currentTime, googleClient },
    brewBuddyAnswerFn: async ({ question, mode }) => {
      const entries = await loadKbEntriesAsync({ mongoDb: backend.mongoDb, cacheTtlMs: 0 });
      const res = await answerOptimized(question, {
        entries,
        bypassOrderStatus: mode !== 'ticket_reply',
        callLlmImpl: async ({ systemPrompt, userPrompt }) => ({
          text: `MockReply:${userPrompt}|KB=${systemPrompt.includes('kb-')}`,
          inputTokens: 120,
          outputTokens: 18,
        }),
      });
      return {
        ...res,
        sources: (res.retrieved_ids || []).map((id) => entries.find((e) => e.id === id)).filter(Boolean),
        relevance_label: res.retrieved_ids?.length ? 'Relevant sources retrieved' : 'No relevant source',
      };
    },
    onKbMutated: () => invalidateKbCache(),
  });

  const server = createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const jar = new Map();

  async function request(reqPath, { method = 'GET', body, csrf = false, cookies = jar } = {}) {
    const headers = {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (cookies.size) headers.cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    if (csrf) headers['x-csrf-token'] = cookies.get('dailybrew_csrf') || '';
    const response = await fetch(`${base}${reqPath}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual',
    });
    for (const line of response.headers.getSetCookie()) {
      const match = /^([^=;]+)=([^;]*)/.exec(line);
      if (match) {
        const value = decodeURIComponent(match[2]);
        if (/Max-Age=0/.test(line)) cookies.delete(match[1]);
        else cookies.set(match[1], value);
      }
    }
    return response;
  }

  return {
    backend,
    db: backend.mongoDb,
    repositories: backend.repositories,
    codes,
    jar,
    request,
    setNow: (d) => {
      currentTime = d;
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
      await backend.mongoDb.dropDatabase().catch(() => {});
      await backend.close();
    },
  };
}

test('MongoDB auth flows: registration, OTP verify, login, concurrent refresh reuse, password reset, CSRF & protected routes', async (t) => {
  const f = await createMongoFixture();
  t.after(() => f.close());

  // 1. Protected routes reject anonymous requests; login.html stays accessible
  assert.equal((await f.request('/')).status, 302);
  assert.equal((await f.request('/index.html')).status, 302);
  assert.equal((await f.request('/login.html')).status, 200);
  assert.equal((await f.request('/api/orders/search?q=DB10231')).status, 401);
  assert.equal((await f.request('/api/tickets')).status, 401);

  // 2. Register + verify OTP + immediate login
  let res = await f.request('/api/auth/register', {
    method: 'POST',
    body: { fullName: 'Neha Rao', email: 'neha@dailybrew.test', password: strongPassword, termsAccepted: true },
  });
  assert.equal(res.status, 201);
  const verifyCode = f.codes.verify[0].code;

  // Blocked login before verification
  res = await f.request('/api/auth/login', {
    method: 'POST',
    body: { email: 'neha@dailybrew.test', password: strongPassword },
  });
  assert.equal(res.status, 403);

  res = await f.request('/api/auth/verify-email', {
    method: 'POST',
    body: { email: 'neha@dailybrew.test', code: verifyCode },
  });
  assert.equal(res.status, 200);

  res = await f.request('/api/auth/login', {
    method: 'POST',
    body: { email: 'neha@dailybrew.test', password: strongPassword },
  });
  assert.equal(res.status, 200);
  assert.equal((await f.request('/')).status, 200);

  // 3. CSRF enforcement on mutating routes
  assert.equal((await f.request('/api/auth/profile', { method: 'PATCH', body: { fullName: 'No CSRF' } })).status, 403);
  res = await f.request('/api/auth/profile', { method: 'PATCH', csrf: true, body: { fullName: 'Neha R' } });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).user.fullName, 'Neha R');

  // 4. Concurrent refresh token rotation: only one wins; replay triggers reuse revocation
  const jarA = new Map(f.jar);
  const jarB = new Map(f.jar);
  const [rot1, rot2] = await Promise.all([
    f.request('/api/auth/refresh', { method: 'POST', csrf: true, cookies: jarA }),
    f.request('/api/auth/refresh', { method: 'POST', csrf: true, cookies: jarB }),
  ]);
  const statuses = [rot1.status, rot2.status].sort();
  assert.deepEqual(statuses, [200, 401]);
  // Entire family is now revoked if replay happened
  const winnerJar = rot1.status === 200 ? jarA : jarB;
  assert.equal((await f.request('/api/auth/profile', { cookies: winnerJar })).status, 401);

  // 5. Password reset OTP is single-use and revokes existing sessions
  const adminJar = new Map();
  await f.request('/api/auth/login', {
    method: 'POST',
    cookies: adminJar,
    body: { email: baseEnv.ADMIN_BOOTSTRAP_EMAIL, password: baseEnv.ADMIN_BOOTSTRAP_PASSWORD },
  });
  res = await f.request('/api/auth/forgot-password', {
    method: 'POST',
    body: { email: baseEnv.ADMIN_BOOTSTRAP_EMAIL },
  });
  assert.equal(res.status, 202);
  const resetCode = f.codes.reset[0].code;

  res = await f.request('/api/auth/reset-password', {
    method: 'POST',
    body: { email: baseEnv.ADMIN_BOOTSTRAP_EMAIL, code: resetCode, password: 'New!AdminPassword2027' },
  });
  assert.equal(res.status, 200);
  assert.equal((await f.request('/api/auth/profile', { cookies: adminJar })).status, 401);

  // Reuse of same reset code rejected
  res = await f.request('/api/auth/reset-password', {
    method: 'POST',
    body: { email: baseEnv.ADMIN_BOOTSTRAP_EMAIL, code: resetCode, password: 'New!AdminPassword2027' },
  });
  assert.equal(res.status, 400);
});

test('MongoDB Google OAuth registration, unverified rejection, and password-verified account linking', async (t) => {
  let payload = {};
  const googleClient = {
    generateAuthUrl: ({ state, nonce }) => `https://accounts.google.test/?state=${state}&nonce=${nonce}`,
    getToken: async () => ({ tokens: { id_token: 'signed' } }),
    verifyIdToken: async () => ({ getPayload: () => payload }),
  };

  const f = await createMongoFixture({ googleClient });
  t.after(() => f.close());

  // 1. Unverified Google email rejected
  let res = await f.request('/api/auth/google/start?terms=accepted');
  assert.equal(res.status, 302);
  let authUrl = new URL(res.headers.get('location'));
  payload = {
    iss: 'https://accounts.google.com',
    sub: 'g-unverified',
    email: 'unverified@dailybrew.test',
    email_verified: false,
    nonce: authUrl.searchParams.get('nonce'),
  };
  res = await f.request(`/api/auth/google/callback?state=${authUrl.searchParams.get('state')}&code=abc`);
  assert.ok(res.headers.get('location').includes('google_identity'));

  // 2. Verified new Google user activates immediately
  res = await f.request('/api/auth/google/start?terms=accepted');
  authUrl = new URL(res.headers.get('location'));
  payload = {
    iss: 'https://accounts.google.com',
    sub: 'g-verified-1',
    email: 'googleagent@dailybrew.test',
    email_verified: true,
    name: 'Google Agent',
    nonce: authUrl.searchParams.get('nonce'),
  };
  res = await f.request(`/api/auth/google/callback?state=${authUrl.searchParams.get('state')}&code=abc`);
  assert.equal(res.headers.get('location'), '/');
  const sessionInfo = await (await f.request('/api/auth/session')).json();
  assert.equal(sessionInfo.authenticated, true);
  assert.equal(sessionInfo.user.email, 'googleagent@dailybrew.test');

  // 3. Existing approved password account requires password re-auth to link Google
  const linkJar = new Map();
  res = await f.request('/api/auth/google/start?terms=accepted', { cookies: linkJar });
  authUrl = new URL(res.headers.get('location'));
  payload = {
    iss: 'https://accounts.google.com',
    sub: 'g-admin-link',
    email: baseEnv.ADMIN_BOOTSTRAP_EMAIL,
    email_verified: true,
    nonce: authUrl.searchParams.get('nonce'),
  };
  res = await f.request(`/api/auth/google/callback?state=${authUrl.searchParams.get('state')}&code=abc`, { cookies: linkJar });
  assert.equal(res.headers.get('location'), '/link-google.html');

  // Wrong password rejected
  res = await f.request('/api/auth/google/link', {
    method: 'POST',
    csrf: true,
    cookies: linkJar,
    body: { currentPassword: 'Wrong!Password123' },
  });
  assert.equal(res.status, 401);

  // Correct password links Google ID and issues session
  res = await f.request('/api/auth/google/link', {
    method: 'POST',
    csrf: true,
    cookies: linkJar,
    body: { currentPassword: baseEnv.ADMIN_BOOTSTRAP_PASSWORD },
  });
  assert.equal(res.status, 200);
  const linkedAdmin = await f.repositories.users.findByEmail(baseEnv.ADMIN_BOOTSTRAP_EMAIL);
  assert.equal(linkedAdmin.google_id, 'g-admin-link');
});

test('MongoDB RBAC, KB CRUD + shared Part B retrieval, full API parity, and customer privacy checks', async (t) => {
  const f = await createMongoFixture();
  t.after(() => f.close());

  const passHash = await bcrypt.hash(strongPassword, 4);
  const agent = await f.repositories.users.create({
    email: 'agent1@dailybrew.test',
    full_name: 'Agent One',
    password_hash: passHash,
    role: 'support_agent',
    active: true,
    email_verified: true,
    account_status: 'approved',
  });
  const agent2 = await f.repositories.users.create({
    email: 'agent2@dailybrew.test',
    full_name: 'Agent Two',
    password_hash: passHash,
    role: 'support_agent',
    active: true,
    email_verified: true,
    account_status: 'approved',
  });

  const adminJar = new Map();
  const agentJar = new Map();
  await f.request('/api/auth/login', {
    method: 'POST',
    cookies: adminJar,
    body: { email: baseEnv.ADMIN_BOOTSTRAP_EMAIL, password: baseEnv.ADMIN_BOOTSTRAP_PASSWORD },
  });
  await f.request('/api/auth/login', {
    method: 'POST',
    cookies: agentJar,
    body: { email: 'agent1@dailybrew.test', password: strongPassword },
  });

  // 1. Admin KB CRUD + shared retrieval in Part B (and archived exclusion)
  assert.equal(
    (
      await f.request('/api/knowledge-base', {
        method: 'POST',
        csrf: true,
        cookies: agentJar,
        body: { title: 'Blocked', topic: 'storage', text: 'Agents cannot create KB' },
      })
    ).status,
    403
  );

  let res = await f.request('/api/knowledge-base', {
    method: 'POST',
    csrf: true,
    cookies: adminJar,
    body: {
      title: 'Cold Brew Storage',
      topic: 'storage',
      keywords: ['refrigerated', 'cold brew', 'days'],
      text: 'Keep Daily Brew cold brew refrigerated at 2–6°C and finish within 7 days.',
    },
  });
  assert.equal(res.status, 201);
  const kbId = (await res.json()).article.id;

  // Shared retrieval via Part B apiServer against the same MongoDB
  const bbApp = createBrewBuddyApp({
    mongoDb: f.db,
    callLlmImpl: async ({ systemPrompt }) => ({
      text: systemPrompt.includes('finish within 7 days') ? '7 days refrigerated.' : 'No info',
      inputTokens: 90,
      outputTokens: 10,
    }),
  });
  process.env.BREW_BUDDY_INTERNAL_TOKEN = 'internal-test-token';
  const bbServer = createServer(bbApp);
  bbServer.listen(0, '127.0.0.1');
  await once(bbServer, 'listening');
  const bbUrl = `http://127.0.0.1:${bbServer.address().port}`;
  try {
    const bbRes = await fetch(`${bbUrl}/answer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-dailybrew-internal-token': 'internal-test-token' },
      body: JSON.stringify({ question: 'How long does cold brew last in fridge?' }),
    });
    assert.equal(bbRes.status, 200);
    const bbBody = await bbRes.json();
    assert.equal(bbBody.answer, '7 days refrigerated.');
    assert.equal(bbBody.sources[0].id, kbId);

    // Admin archives the article -> Part B excludes archived KB
    assert.equal(
      (await f.request(`/api/knowledge-base/${kbId}`, { method: 'DELETE', csrf: true, cookies: adminJar })).status,
      204
    );
    const afterDelete = await loadKbEntriesAsync({ mongoDb: f.db, cacheTtlMs: 0 });
    assert.equal(afterDelete.length, 0);
  } finally {
    delete process.env.BREW_BUDDY_INTERNAL_TOKEN;
    await new Promise((resolve) => bbServer.close(resolve));
  }

  // 2. Customer privacy & cross-customer AI draft isolation
  await f.repositories.orders.insert({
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
  await f.repositories.orders.insert({
    order_id: 'DB99999',
    customer_phone: '9876500099',
    customer_name: 'Other Customer',
    created_at: '2026-12-01T10:12:00',
    status: 'delivered',
    courier: 'BlueDart',
    awb: 'BD99999',
    pincode: '400001',
    items: 'Secret Order',
    total: 999,
  });
  await f.repositories.tickets.insert({
    ticket_id: 'T700',
    customer_phone: '9876500011',
    created_at: '2026-12-05T10:00:00',
    channel: 'email',
    message: 'Did you mean order DB99999? My phone is 9876500011 and email a@b.com',
    status: 'open',
  });

  const kbSeedRes = await f.request('/api/knowledge-base', {
    method: 'POST',
    csrf: true,
    cookies: adminJar,
    body: {
      title: 'Orders and Shipping',
      topic: 'orders',
      keywords: ['order', 'delivery', 'shipping'],
      text: 'Orders ship in 1-2 business days.',
    },
  });
  assert.equal(kbSeedRes.status, 201);

  // AI draft must NOT resolve DB99999 (belongs to another customer!)
  res = await f.request('/api/tickets/T700/ai-draft', {
    method: 'POST',
    csrf: true,
    cookies: agentJar,
    body: { style: 'concise' },
  });
  assert.equal(res.status, 200);
  const draftBody = await res.json();
  assert.equal(draftBody.context.orderId, null);
  assert.equal(draftBody.answer.includes('No matching order facts are available'), true);
  assert.equal(draftBody.answer.includes('[phone removed]'), true);
  assert.equal(draftBody.answer.includes('[email removed]'), true);
  assert.equal(draftBody.answer.includes('Secret Order'), false);
  assert.equal(draftBody.answer.includes('BD99999'), false);

  // 3. Support Agent RBAC restrictions
  assert.equal((await f.request('/api/auth/users', { cookies: agentJar })).status, 403);
  assert.equal((await f.request(`/api/tickets?assignedTo=${agent2.id}`, { cookies: agentJar })).status, 403);
  assert.equal(
    (
      await f.request('/api/tickets/T700/workflow', {
        method: 'PATCH',
        csrf: true,
        cookies: agentJar,
        body: { assignedUserId: agent2.id },
      })
    ).status,
    403
  );
  // Admin can assign to agent1; agent1 can update own workflow
  assert.equal(
    (
      await f.request('/api/tickets/T700/workflow', {
        method: 'PATCH',
        csrf: true,
        cookies: adminJar,
        body: { assignedUserId: agent.id, status: 'in_progress' },
      })
    ).status,
    200
  );

  // 4. Analytics & Overview & Customers & Admin suspend/reactivate parity
  assert.equal((await f.request('/api/overview', { cookies: agentJar })).status, 200);
  assert.equal((await f.request('/api/orders?status=shipped', { cookies: agentJar })).status, 200);
  assert.equal((await f.request('/api/customers', { cookies: agentJar })).status, 200);
  const analytics = await (await f.request('/api/analytics', { cookies: agentJar })).json();
  assert.ok(analytics.business && analytics.ai && Array.isArray(analytics.tickets_by_category));

  assert.equal(
    (await f.request(`/api/auth/users/${agent.id}/suspend`, { method: 'POST', csrf: true, cookies: adminJar })).status,
    200
  );
  assert.equal((await f.request('/api/auth/profile', { cookies: agentJar })).status, 401);
  assert.equal(
    (await f.request(`/api/auth/users/${agent.id}/reactivate`, { method: 'POST', csrf: true, cookies: adminJar })).status,
    200
  );
});

test('Shared MongoDB rate-limit store enforces limits across separate Express instances', async (t) => {
  const dbName = `phase5_rl_${Date.now()}`;
  const backend = await initializeDatabaseBackend({
    env: { ...baseEnv, DB_BACKEND: 'mongo', MONGODB_URI: mongoUri, MONGODB_DB_NAME: dbName },
    skipBootstrap: true,
  });

  const makeTestApp = () => {
    const app = express();
    app.use(
      rateLimit({
        windowMs: 60_000,
        limit: 3,
        standardHeaders: 'draft-7',
        legacyHeaders: false,
        store: createMongoRateLimitStore(backend.mongoDb, 'shared:test:'),
      })
    );
    app.get('/ping', (_req, res) => res.json({ ok: true }));
    return app;
  };

  const s1 = createServer(makeTestApp()).listen(0, '127.0.0.1');
  const s2 = createServer(makeTestApp()).listen(0, '127.0.0.1');
  await Promise.all([once(s1, 'listening'), once(s2, 'listening')]);
  const url1 = `http://127.0.0.1:${s1.address().port}`;
  const url2 = `http://127.0.0.1:${s2.address().port}`;

  t.after(async () => {
    await Promise.all([
      new Promise((resolve) => s1.close(resolve)),
      new Promise((resolve) => s2.close(resolve)),
    ]);
    await backend.mongoDb.dropDatabase().catch(() => {});
    await backend.close();
  });

  // 2 requests hit instance 1, 1 hits instance 2 -> 4th request on instance 2 must be rate-limited (429)!
  assert.equal((await fetch(`${url1}/ping`)).status, 200);
  assert.equal((await fetch(`${url1}/ping`)).status, 200);
  assert.equal((await fetch(`${url2}/ping`)).status, 200);
  assert.equal((await fetch(`${url2}/ping`)).status, 429);
});

test('Vercel handler initializes cleanly with MongoDB, protects dashboard, and executes Brew Buddy in-process', async (t) => {
  const dbName = `phase5_vercel_${Date.now()}`;
  resetServerlessAppCache();
  await closeSharedMongoConnection();

  const app = await createVercelHandler({
    env: {
      ...baseEnv,
      VERCEL: '1',
      DB_BACKEND: 'mongo',
      MONGODB_URI: mongoUri,
      MONGODB_DB_NAME: dbName,
      BREW_BUDDY_URL: 'http://127.0.0.1:3101/answer',
    },
    callLlmImpl: async () => ({ text: 'Vercel Brew Buddy reply', inputTokens: 80, outputTokens: 12 }),
  });

  const server = createServer(app).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    const { MongoClient } = await import('mongodb');
    const c = new MongoClient(mongoUri);
    await c.connect();
    await c.db(dbName).dropDatabase().catch(() => {});
    await c.close();
    resetServerlessAppCache();
    await closeSharedMongoConnection();
  });

  // Unauthenticated / redirects cleanly; /login.html serves 200
  const unauthHome = await fetch(`${base}/`, { redirect: 'manual' });
  assert.equal(unauthHome.status, 302);
  assert.equal((await fetch(`${base}/login.html`)).status, 200);

  // Login as bootstrapped admin and invoke in-process Brew Buddy order-status bypass
  const loginRes = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: baseEnv.ADMIN_BOOTSTRAP_EMAIL, password: baseEnv.ADMIN_BOOTSTRAP_PASSWORD }),
  });
  assert.equal(loginRes.status, 200);
  const cookies = loginRes.headers.getSetCookie().map((l) => l.split(';')[0]);
  const csrfPair = cookies.find((c) => c.startsWith('dailybrew_csrf='));
  const csrfToken = decodeURIComponent(csrfPair.split('=')[1]);

  const bbRes = await fetch(`${base}/api/brew-buddy/answer`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: cookies.join('; '),
      'x-csrf-token': csrfToken,
    },
    body: JSON.stringify({ question: 'Where is my order DB10231?' }),
  });
  assert.equal(bbRes.status, 200);
  const bbBody = await bbRes.json();
  assert.equal(bbBody.bypassed, true);
  assert.ok(bbBody.answer.includes('DB10231'));
});
