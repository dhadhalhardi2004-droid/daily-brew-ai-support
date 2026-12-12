import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import bcrypt from 'bcryptjs';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import jwt from 'jsonwebtoken';
import { openDatabase } from '../src/db.js';
import { createApp } from '../src/app.js';
import { ensureInitialUsers } from '../src/routes/auth.js';
import { loadKbEntries } from '../../part-b/src/kbLoader.js';
import { createRetriever } from '../../part-b/src/retriever.js';

const env = {
  NODE_ENV: 'test', FRONTEND_URL: 'http://localhost:3000',
  JWT_ACCESS_SECRET: 'a'.repeat(48), JWT_REFRESH_SECRET: 'b'.repeat(48), OTP_HASH_SECRET: 'c'.repeat(48),
  ADMIN_BOOTSTRAP_EMAIL: 'admin@dailybrew.test', ADMIN_BOOTSTRAP_PASSWORD: 'Admin!TestPassword2026',
  GOOGLE_CLIENT_ID: 'test-client', GOOGLE_CLIENT_SECRET: 'test-secret', GOOGLE_CALLBACK_URL: 'http://localhost/api/auth/google/callback',
};
const strongPassword = 'Agent!TestPassword2026';

async function fixture({ now = () => new Date('2026-12-10T10:00:00.000Z'), googleClient, runtimeEnv = env, kbDirectory } = {}) {
  let currentTime = now();
  const db = openDatabase(':memory:');
  const codes = { verify: [], reset: [] };
  const mailer = {
    isConfigured: true,
    verify: async (email, code) => codes.verify.push({ email, code }),
    reset: async (email, code) => codes.reset.push({ email, code }),
    approved: async () => {}, rejected: async () => {}, passwordChanged: async () => {}, securityNotice: async () => {},
  };
  const app = createApp(db, { env: runtimeEnv, kbDirectory, authOptions: { mailer, nowFn: () => currentTime, googleClient } });
  const server = createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const jar = new Map();
  async function request(path, { method = 'GET', body, csrf = false, cookies = jar } = {}) {
    const headers = {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (cookies.size) headers.cookie = [...cookies].map(([key, value]) => `${key}=${value}`).join('; ');
    if (csrf) headers['x-csrf-token'] = cookies.get('dailybrew_csrf') || '';
    const response = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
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
  return { db, server, base, request, jar, codes, setNow: (value) => { currentTime = value; }, close: () => { server.close(); db.close(); } };
}

test('email registration verifies OTP, activates the support role, and permits immediate login', async (t) => {
  const f = await fixture(); t.after(f.close);
  let response = await f.request('/api/auth/register', { method: 'POST', body: { fullName: 'A User', email: 'bad', password: strongPassword, termsAccepted: true } });
  assert.equal(response.status, 400);
  response = await f.request('/api/auth/register', { method: 'POST', body: { fullName: 'A User', email: 'a@dailybrew.test', password: 'weak', termsAccepted: true } });
  assert.equal(response.status, 400);
  response = await f.request('/api/auth/register', { method: 'POST', body: { fullName: 'A User', email: 'a@dailybrew.test', password: strongPassword, termsAccepted: true, role: 'admin' } });
  assert.equal(response.status, 201);
  assert.equal(f.db.prepare('SELECT role FROM users WHERE email = ?').get('a@dailybrew.test').role, 'support_agent');
  assert.notEqual(f.db.prepare('SELECT password_hash FROM users WHERE email = ?').get('a@dailybrew.test').password_hash, strongPassword);
  assert.notEqual(f.db.prepare('SELECT token_hash FROM email_verification_tokens').get().token_hash, f.codes.verify[0].code);
  response = await f.request('/api/auth/register', { method: 'POST', body: { fullName: 'A User', email: 'a@dailybrew.test', password: strongPassword, termsAccepted: true } });
  assert.equal(response.status, 409);
  response = await f.request('/api/auth/login', { method: 'POST', body: { email: 'a@dailybrew.test', password: strongPassword } });
  assert.equal((await response.json()).code, 'EMAIL_NOT_VERIFIED');
  response = await f.request('/api/auth/verify-email', { method: 'POST', body: { email: 'a@dailybrew.test', code: '000000' } });
  assert.equal(response.status, 400);
  const code = f.codes.verify[0].code;
  response = await f.request('/api/auth/verify-email', { method: 'POST', body: { email: 'a@dailybrew.test', code } });
  assert.equal((await response.json()).accountStatus, 'approved');
  const verifiedAccount = f.db.prepare('SELECT role, account_status, email_verified, active FROM users WHERE email = ?').get('a@dailybrew.test');
  assert.deepEqual(verifiedAccount, { role: 'support_agent', account_status: 'approved', email_verified: 1, active: 1 });
  response = await f.request('/api/auth/verify-email', { method: 'POST', body: { email: 'a@dailybrew.test', code } });
  assert.equal(response.status, 400);
  response = await f.request('/api/auth/login', { method: 'POST', body: { email: 'a@dailybrew.test', password: strongPassword } });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).user.role, 'support_agent');
});

test('verified users activate without Admin approval; Admin suspension and reactivation remain role-protected', async (t) => {
  const f = await fixture(); t.after(f.close);
  await f.request('/api/auth/register', { method: 'POST', body: { fullName: 'Support Agent', email: 'agent@dailybrew.test', password: strongPassword, termsAccepted: true } });
  let response = await f.request('/api/auth/verify-email', { method: 'POST', body: { email: 'agent@dailybrew.test', code: f.codes.verify[0].code } });
  assert.equal((await response.json()).accountStatus, 'approved');
  const adminJar = new Map();
  const agentJar = new Map();
  response = await f.request('/api/auth/login', { method: 'POST', body: { email: 'agent@dailybrew.test', password: strongPassword }, cookies: agentJar });
  assert.equal(response.status, 200);
  response = await f.request('/api/auth/users', { cookies: agentJar });
  assert.equal(response.status, 403);
  response = await f.request('/api/auth/profile', { method: 'PATCH', body: { fullName: 'Updated Agent' }, csrf: true, cookies: agentJar });
  assert.equal(response.status, 200);

  const login = await f.request('/api/auth/login', { method: 'POST', body: { email: env.ADMIN_BOOTSTRAP_EMAIL, password: env.ADMIN_BOOTSTRAP_PASSWORD }, cookies: adminJar });
  assert.equal(login.status, 200);
  response = await f.request('/api/auth/users', { cookies: adminJar });
  assert.equal(response.status, 200);
  const id = f.db.prepare('SELECT id FROM users WHERE email = ?').get('agent@dailybrew.test').id;
  response = await f.request(`/api/auth/users/${id}/approve`, { method: 'POST', csrf: true, cookies: adminJar });
  assert.equal(response.status, 409);
  response = await f.request(`/api/auth/users/${id}/suspend`, { method: 'POST', csrf: true, cookies: adminJar });
  assert.equal((await response.json()).accountStatus, 'suspended');
  response = await f.request('/api/auth/profile', { cookies: agentJar });
  assert.equal(response.status, 401);
  response = await f.request('/api/auth/login', { method: 'POST', body: { email: 'agent@dailybrew.test', password: strongPassword }, cookies: new Map() });
  assert.equal((await response.json()).code, 'ACCOUNT_SUSPENDED');
  response = await f.request(`/api/auth/users/${id}/reactivate`, { method: 'POST', csrf: true, cookies: adminJar });
  assert.equal((await response.json()).accountStatus, 'approved');
  response = await f.request('/api/auth/login', { method: 'POST', body: { email: 'agent@dailybrew.test', password: strongPassword }, cookies: new Map() });
  assert.equal(response.status, 200);
  const rejectedHash = await bcrypt.hash(strongPassword, 4);
  const rejectedAt = new Date().toISOString();
  f.db.prepare(`INSERT INTO users (email, display_name, full_name, password_hash, role, created_at, updated_at,
    account_status, email_verified, active) VALUES (?, ?, ?, ?, 'support_agent', ?, ?, 'rejected', 1, 0)`)
    .run('rejected@dailybrew.test', 'Rejected User', 'Rejected User', rejectedHash, rejectedAt, rejectedAt);
  response = await f.request('/api/auth/login', { method: 'POST', body: { email: 'rejected@dailybrew.test', password: strongPassword }, cookies: new Map() });
  assert.equal((await response.json()).code, 'ACCOUNT_REJECTED');
});

test('Settings returns only real safe configuration and the profile reports actual account state', async (t) => {
  const runtimeEnv = { ...env, GEMINI_API_KEY: 'test-only-secret-marker', TICKET_SLA_LOW_HOURS: '36', TICKET_SLA_HIGH_HOURS: '6' };
  const f = await fixture({ runtimeEnv }); t.after(f.close);
  assert.equal((await f.request('/api/settings')).status, 401);
  const adminJar = new Map();
  let response = await f.request('/api/auth/login', { method: 'POST', body: { email: env.ADMIN_BOOTSTRAP_EMAIL, password: env.ADMIN_BOOTSTRAP_PASSWORD }, cookies: adminJar });
  assert.equal(response.status, 200);
  response = await f.request('/api/settings', { cookies: adminJar });
  assert.equal(response.status, 200);
  const settings = await response.json();
  assert.deepEqual(settings.workspace, { name: 'Daily Brew Customer Support' });
  assert.deepEqual(settings.slaHours, { low: 36, medium: 24, high: 6, urgent: 4 });
  assert.deepEqual(settings.ai, { provider: 'Google Gemini', configured: true });
  assert.equal(JSON.stringify(settings).includes('test-only-secret-marker'), false);
  assert.equal(Object.keys(settings.ai).some((key) => /key|secret|token/i.test(key)), false);
  response = await f.request('/api/auth/profile', { cookies: adminJar });
  const profile = (await response.json()).user;
  assert.equal(profile.role, 'admin');
  assert.equal(profile.accountStatus, 'approved');
  assert.equal(profile.googleConnected, false);
  assert.equal(Object.hasOwn(profile, 'google_id'), false);
  response = await f.request('/api/auth/profile', { method: 'PATCH', csrf: true, cookies: adminJar, body: { fullName: 'Settings Admin' } });
  assert.equal(response.status, 200);
  response = await f.request('/api/auth/profile', { cookies: adminJar });
  assert.equal((await response.json()).user.fullName, 'Settings Admin');
  const agentJar = new Map();
  await f.request('/api/auth/register', { method: 'POST', body: { fullName: 'Support Agent', email: 'settings-agent@dailybrew.test', password: strongPassword, termsAccepted: true } });
  await f.request('/api/auth/verify-email', { method: 'POST', body: { email: 'settings-agent@dailybrew.test', code: f.codes.verify.at(-1).code } });
  response = await f.request('/api/auth/login', { method: 'POST', body: { email: 'settings-agent@dailybrew.test', password: strongPassword }, cookies: agentJar });
  assert.equal(response.status, 200);
  assert.equal((await f.request('/api/settings', { cookies: agentJar })).status, 200);
});

test('Knowledge Base management preserves existing IDs, enforces Admin permissions, and feeds Brew Buddy retrieval', async (t) => {
  const temporaryRoot = mkdtempSync(path.join(tmpdir(), 'dailybrew-kb-'));
  const kbDirectory = path.join(temporaryRoot, 'kb');
  cpSync(path.resolve('kb'), kbDirectory, { recursive: true });
  const original = readdirSync(kbDirectory).filter((file) => file.endsWith('.json')).map((file) => JSON.parse(readFileSync(path.join(kbDirectory, file), 'utf8')));
  const originalIds = original.map((item) => item.id).sort();
  const f = await fixture({ kbDirectory });
  t.after(() => { f.close(); rmSync(temporaryRoot, { recursive: true, force: true }); });
  assert.equal((await f.request('/api/knowledge-base')).status, 401);

  const agentJar = new Map();
  await f.request('/api/auth/register', { method: 'POST', body: { fullName: 'KB Agent', email: 'kb-agent@dailybrew.test', password: strongPassword, termsAccepted: true } });
  await f.request('/api/auth/verify-email', { method: 'POST', body: { email: 'kb-agent@dailybrew.test', code: f.codes.verify.at(-1).code } });
  await f.request('/api/auth/login', { method: 'POST', body: { email: 'kb-agent@dailybrew.test', password: strongPassword }, cookies: agentJar });
  assert.equal((await f.request('/api/knowledge-base', { method: 'POST', body: { title: 'Agent article', topic: 'brewing', text: 'Example answer' }, csrf: true, cookies: agentJar })).status, 403);
  assert.equal((await f.request('/api/knowledge-base/kb-001', { method: 'PUT', body: { title: 'Changed', topic: 'storage', text: 'Changed' }, csrf: true, cookies: agentJar })).status, 403);
  assert.equal((await f.request('/api/knowledge-base/kb-001', { method: 'DELETE', csrf: true, cookies: agentJar })).status, 403);

  const adminJar = new Map();
  await f.request('/api/auth/login', { method: 'POST', body: { email: env.ADMIN_BOOTSTRAP_EMAIL, password: env.ADMIN_BOOTSTRAP_PASSWORD }, cookies: adminJar });
  let response = await f.request('/api/knowledge-base', { cookies: adminJar });
  const before = await response.json();
  assert.equal(before.articleCount, originalIds.length);
  assert.equal(before.categoryCount, new Set(original.map((item) => item.topic)).size);
  assert.deepEqual(before.entries.map((entry) => entry.id).sort(), originalIds);
  response = await f.request('/api/knowledge-base?category=brewing', { cookies: adminJar });
  assert.ok((await response.json()).entries.every((entry) => entry.topic === 'brewing'));

  response = await f.request('/api/knowledge-base', { method: 'POST', csrf: true, cookies: adminJar, body: {
    title: 'Preparing a hibiscus coffee tonic', topic: 'brewing', question: 'How do I make a hibiscus tonic?',
    keywords: ['hibiscus', 'tonic'], text: 'Combine the prepared concentrate with chilled sparkling water.',
  } });
  assert.equal(response.status, 201);
  let article = (await response.json()).article;
  assert.equal(article.id, 'kb-019');
  let loaded = loadKbEntries(kbDirectory);
  assert.equal(createRetriever(loaded).retrieve('hibiscus tonic', { topK: 3, minScore: 0 })[0].entry.id, article.id);
  response = await f.request('/api/knowledge-base?q=hibiscus', { cookies: adminJar });
  assert.equal((await response.json()).entries[0].id, article.id);

  response = await f.request(`/api/knowledge-base/${article.id}`, { method: 'PUT', csrf: true, cookies: adminJar, body: { ...article, title: 'Updated hibiscus tonic', text: 'Updated answer for the hibiscus tonic.' } });
  assert.equal(response.status, 200);
  article = (await response.json()).article;
  loaded = loadKbEntries(kbDirectory);
  assert.equal(createRetriever(loaded).retrieve('hibiscus tonic updated answer', { topK: 3, minScore: 0 })[0].entry.id, article.id);

  response = await f.request(`/api/knowledge-base/${article.id}`, { method: 'DELETE', csrf: true, cookies: adminJar });
  assert.equal(response.status, 204);
  assert.ok(readFileSync(path.join(temporaryRoot, '.kb-archive', `${article.id}.json`), 'utf8').includes(article.id));
  response = await f.request('/api/knowledge-base', { cookies: adminJar });
  assert.deepEqual((await response.json()).entries.map((entry) => entry.id).sort(), originalIds);
  response = await f.request('/api/knowledge-base', { method: 'POST', csrf: true, cookies: adminJar, body: { title: 'Another topic', topic: 'orders', text: 'A factual support answer.', keywords: ['support'] } });
  assert.equal((await response.json()).article.id, 'kb-020');
  assert.deepEqual(readdirSync(kbDirectory).filter((file) => file.endsWith('.json')).map((file) => JSON.parse(readFileSync(path.join(kbDirectory, file), 'utf8'))).filter((item) => originalIds.includes(item.id)).map((item) => item.text), original.map((item) => item.text));
});

test('refresh rotates tokens, reuse revokes the family, and logout revokes current session', async (t) => {
  const f = await fixture(); t.after(f.close);
  await f.request('/api/auth/login', { method: 'POST', body: { email: env.ADMIN_BOOTSTRAP_EMAIL, password: env.ADMIN_BOOTSTRAP_PASSWORD } });
  const oldRefresh = f.jar.get('dailybrew_refresh');
  const oldCookieJar = new Map(f.jar);
  let response = await f.request('/api/auth/refresh', { method: 'POST', csrf: true });
  assert.equal(response.status, 200);
  assert.notEqual(f.jar.get('dailybrew_refresh'), oldRefresh);
  response = await f.request('/api/auth/refresh', { method: 'POST', csrf: true, cookies: oldCookieJar });
  assert.equal(response.status, 401);
  response = await f.request('/api/auth/profile');
  assert.equal(response.status, 401);
});

test('password reset OTP is single use and invalidates existing sessions', async (t) => {
  const f = await fixture(); t.after(f.close);
  await f.request('/api/auth/login', { method: 'POST', body: { email: env.ADMIN_BOOTSTRAP_EMAIL, password: env.ADMIN_BOOTSTRAP_PASSWORD } });
  await f.request('/api/auth/forgot-password', { method: 'POST', body: { email: env.ADMIN_BOOTSTRAP_EMAIL } });
  const code = f.codes.reset[0].code;
  let response = await f.request('/api/auth/reset-password', { method: 'POST', body: { email: env.ADMIN_BOOTSTRAP_EMAIL, code, password: 'New!AdminPassword2027' } });
  assert.equal(response.status, 200);
  response = await f.request('/api/auth/profile');
  assert.equal(response.status, 401);
  response = await f.request('/api/auth/reset-password', { method: 'POST', body: { email: env.ADMIN_BOOTSTRAP_EMAIL, code, password: 'New!AdminPassword2027' } });
  assert.equal(response.status, 400);
  response = await f.request('/api/auth/login', { method: 'POST', body: { email: env.ADMIN_BOOTSTRAP_EMAIL, password: 'New!AdminPassword2027' } });
  assert.equal(response.status, 200);
});

test('protected routes reject anonymous requests and mutating APIs require CSRF', async (t) => {
  const f = await fixture(); t.after(f.close);
  assert.equal((await f.request('/api/orders/search?q=DB10231')).status, 401);
  assert.equal((await f.request('/api/tickets')).status, 401);
  assert.equal((await f.request('/api/tickets/T501/internal-notes', { method: 'POST', body: { noteText: 'blocked' } })).status, 401);
  assert.equal((await f.request('/')).status, 302);
  await f.request('/api/auth/login', { method: 'POST', body: { email: env.ADMIN_BOOTSTRAP_EMAIL, password: env.ADMIN_BOOTSTRAP_PASSWORD } });
  assert.equal((await f.request('/api/auth/profile', { method: 'PATCH', body: { fullName: 'Admin Name' } })).status, 403);
  assert.equal((await f.request('/api/auth/logout', { method: 'POST' })).status, 403);
  assert.equal((await f.request('/api/auth/logout', { method: 'POST', csrf: true })).status, 204);
  assert.equal((await f.request('/api/auth/profile')).status, 401);
});

test('ticket assignment enforces Admin and Support Agent permissions on the API', async (t) => {
  const f = await fixture(); t.after(f.close);
  const stamp = new Date().toISOString();
  const passwordHash = await bcrypt.hash(strongPassword, 4);
  const addAgent = (email) => f.db.prepare(`INSERT INTO users(email,display_name,full_name,password_hash,role,created_at,updated_at,account_status,email_verified,active)
    VALUES(?,?,?,?,'support_agent',?,?,'approved',1,1)`).run(email,email,email,passwordHash,stamp,stamp).lastInsertRowid;
  const agentOne = addAgent('agent-one@dailybrew.test');
  const agentTwo = addAgent('agent-two@dailybrew.test');
  f.db.prepare(`INSERT INTO tickets(ticket_id,customer_phone,created_at,channel,message,status) VALUES('T900','9876500001',?,'email','Where is my order?','open')`).run(stamp);
  const adminJar = new Map();
  const agentJar = new Map();
  let response = await f.request('/api/auth/login',{method:'POST',body:{email:env.ADMIN_BOOTSTRAP_EMAIL,password:env.ADMIN_BOOTSTRAP_PASSWORD},cookies:adminJar});
  assert.equal(response.status,200);
  response = await f.request('/api/tickets/T900/workflow',{method:'PATCH',csrf:true,cookies:adminJar,body:{assignedUserId:agentOne,status:'in_progress',priority:'high'}});
  assert.equal(response.status,200);
  assert.equal((await response.json()).ticket.assigned_user_id,agentOne);
  response = await f.request('/api/auth/login',{method:'POST',body:{email:'agent-one@dailybrew.test',password:strongPassword},cookies:agentJar});
  assert.equal(response.status,200);
  response = await f.request('/api/tickets/T900/workflow',{method:'PATCH',csrf:true,cookies:agentJar,body:{assignedUserId:agentTwo,status:'resolved'}});
  assert.equal(response.status,403);
  response = await f.request('/api/tickets/T900/workflow',{method:'PATCH',csrf:true,cookies:agentJar,body:{status:'resolved',priority:'urgent'}});
  assert.equal(response.status,200);
  f.db.prepare(`INSERT INTO tickets(ticket_id,customer_phone,created_at,channel,message,status) VALUES('T901','9876500002',?,'email','Need help','open')`).run(stamp);
  response = await f.request('/api/tickets/T901/workflow',{method:'PATCH',csrf:true,cookies:agentJar,body:{assignedUserId:agentOne,status:'in_progress'}});
  assert.equal(response.status,200);
  assert.equal((await response.json()).ticket.assigned_user_id,agentOne);
  response = await f.request('/api/tickets/T900/internal-notes',{method:'POST',csrf:true,cookies:agentJar,body:{noteText:'Internal follow-up only.'}});
  assert.equal(response.status,201);
  assert.equal(f.db.prepare('SELECT note_text FROM ticket_internal_notes WHERE ticket_id=?').get('T900').note_text,'Internal follow-up only.');
});

test('verification OTP expiry and JWT expiration deny access', async (t) => {
  const f = await fixture(); t.after(f.close);
  await f.request('/api/auth/register', { method: 'POST', body: { fullName: 'Expired User', email: 'expired@dailybrew.test', password: strongPassword, termsAccepted: true } });
  f.setNow(new Date('2026-12-10T10:11:00.000Z'));
  let response = await f.request('/api/auth/verify-email', { method: 'POST', body: { email: 'expired@dailybrew.test', code: f.codes.verify[0].code } });
  assert.equal(response.status, 400);
  assert.equal(f.db.prepare('SELECT account_status FROM users WHERE email = ?').get('expired@dailybrew.test').account_status, 'pending_verification');
  const expired = jwt.sign({ sid: 'expired-family' }, env.JWT_ACCESS_SECRET, {
    algorithm: 'HS256', subject: '1', issuer: 'dailybrew-workspace', audience: 'dailybrew-dashboard', expiresIn: -1,
  });
  f.jar.set('dailybrew_access', expired);
  response = await f.request('/api/auth/profile');
  assert.equal(response.status, 401);
});

test('Google OAuth activates verified identities immediately and rejects unverified identities', async (t) => {
  let payload = {};
  const googleClient = {
    generateAuthUrl: ({ state, nonce }) => `https://accounts.google.test/?state=${state}&nonce=${nonce}`,
    getToken: async () => ({ tokens: { id_token: 'signed-id-token' } }),
    verifyIdToken: async () => ({ getPayload: () => payload }),
  };
  const f = await fixture({ googleClient }); t.after(f.close);
  let response = await f.request('/api/auth/google/start?terms=accepted');
  assert.equal(response.status, 302);
  const location = new URL(response.headers.get('location'));
  const state = location.searchParams.get('state');
  const nonce = location.searchParams.get('nonce');
  payload = { iss: 'https://accounts.google.com', email_verified: true, email: 'google@dailybrew.test', sub: 'google-sub-1', name: 'Google User', nonce };
  response = await f.request(`/api/auth/google/callback?code=mock-code&state=${state}`);
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), '/');
  const googleUser = f.db.prepare('SELECT role, account_status, email_verified, active FROM users WHERE email = ?').get('google@dailybrew.test');
  assert.deepEqual(googleUser, { role: 'support_agent', account_status: 'approved', email_verified: 1, active: 1 });
  assert.equal((await f.request('/api/auth/profile')).status, 200);
  assert.equal(f.db.prepare("SELECT event_type FROM audit_logs WHERE event_type = 'google_identity_verified'").get().event_type, 'google_identity_verified');
  response = await f.request('/api/auth/google/start?terms=accepted');
  const invalidLocation = new URL(response.headers.get('location'));
  payload = { iss: 'https://accounts.google.com', email_verified: false, email: 'unverified@dailybrew.test', sub: 'google-sub-2', nonce: invalidLocation.searchParams.get('nonce') };
  response = await f.request(`/api/auth/google/callback?code=mock-code&state=${invalidLocation.searchParams.get('state')}`);
  assert.match(response.headers.get('location'), /error=google_identity/);
  assert.equal(f.db.prepare('SELECT 1 FROM users WHERE email = ?').get('unverified@dailybrew.test'), undefined);
});

async function beginGoogleLink(f, googleClient, payload, sub = 'google-link-sub') {
  let response = await f.request('/api/auth/google/start?terms=accepted');
  const start = new URL(response.headers.get('location'));
  payload.iss = 'https://accounts.google.com';
  payload.email_verified = true;
  payload.sub = sub;
  payload.nonce = start.searchParams.get('nonce');
  response = await f.request(`/api/auth/google/callback?code=mock-code&state=${start.searchParams.get('state')}`);
  assert.equal(response.headers.get('location'), '/link-google.html');
  response = await f.request('/api/auth/google/link-intent');
  assert.equal(response.status, 200);
  return response.json();
}

test('Google linking requires current password and preserves the existing account identity and permissions', async (t) => {
  let payload = {};
  const googleClient = {
    generateAuthUrl: ({ state, nonce }) => `https://accounts.google.test/?state=${state}&nonce=${nonce}`,
    getToken: async () => ({ tokens: { id_token: 'signed-id-token' } }),
    verifyIdToken: async () => ({ getPayload: () => payload }),
  };
  const f = await fixture({ googleClient }); t.after(f.close);
  const before = f.db.prepare('SELECT id, password_hash, role, account_status, email_verified FROM users WHERE email = ?').get(env.ADMIN_BOOTSTRAP_EMAIL);
  payload.email = env.ADMIN_BOOTSTRAP_EMAIL;
  await beginGoogleLink(f, googleClient, payload, 'admin-google-sub');
  let response = await f.request('/api/auth/google/link', { method: 'POST', csrf: true, body: { currentPassword: 'Wrong!Password2026' } });
  assert.equal(response.status, 401);
  assert.equal(f.db.prepare('SELECT google_id FROM users WHERE id = ?').get(before.id).google_id, null);
  response = await f.request('/api/auth/google/link', { method: 'POST', csrf: true, body: { currentPassword: env.ADMIN_BOOTSTRAP_PASSWORD } });
  assert.equal(response.status, 200);
  const after = f.db.prepare('SELECT id, password_hash, role, account_status, email_verified, google_id FROM users WHERE email = ?').get(env.ADMIN_BOOTSTRAP_EMAIL);
  assert.equal(after.id, before.id);
  assert.equal(after.password_hash, before.password_hash);
  assert.equal(after.role, 'admin');
  assert.equal(after.account_status, 'approved');
  assert.equal(after.email_verified, 1);
  assert.equal(after.google_id, 'admin-google-sub');
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM users WHERE email = ?').get(env.ADMIN_BOOTSTRAP_EMAIL).count, 1);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM audit_logs WHERE event_type = 'google_account_linked' AND target_user_id = ?").get(before.id).count, 1);
  assert.equal((await f.request('/api/auth/profile')).status, 200);
});

test('Google provider identity cannot be linked to a second user after a challenge is issued', async (t) => {
  let payload = {};
  const googleClient = {
    generateAuthUrl: ({ state, nonce }) => `https://accounts.google.test/?state=${state}&nonce=${nonce}`,
    getToken: async () => ({ tokens: { id_token: 'signed-id-token' } }),
    verifyIdToken: async () => ({ getPayload: () => payload }),
  };
  const f = await fixture({ googleClient }); t.after(f.close);
  payload.email = env.ADMIN_BOOTSTRAP_EMAIL;
  await beginGoogleLink(f, googleClient, payload, 'collision-google-sub');
  const stamp = new Date().toISOString();
  const passwordHash = await bcrypt.hash(strongPassword, 4);
  const other = f.db.prepare(`INSERT INTO users (email, display_name, full_name, password_hash, google_id, role, created_at, updated_at,
    account_status, email_verified, active) VALUES (?, ?, ?, ?, ?, 'support_agent', ?, ?, 'approved', 1, 1)`)
    .run('other@dailybrew.test', 'Other', 'Other', passwordHash, 'collision-google-sub', stamp, stamp);
  const response = await f.request('/api/auth/google/link', { method: 'POST', csrf: true, body: { currentPassword: env.ADMIN_BOOTSTRAP_PASSWORD } });
  assert.equal(response.status, 409);
  assert.equal(f.db.prepare('SELECT google_id FROM users WHERE email = ?').get(env.ADMIN_BOOTSTRAP_EMAIL).google_id, null);
  assert.equal(f.db.prepare('SELECT google_id FROM users WHERE id = ?').get(other.lastInsertRowid).google_id, 'collision-google-sub');
});

test('Google linking refuses a suspended email account without changing its provider identity', async (t) => {
  let payload = {};
  const googleClient = {
    generateAuthUrl: ({ state, nonce }) => `https://accounts.google.test/?state=${state}&nonce=${nonce}`,
    getToken: async () => ({ tokens: { id_token: 'signed-id-token' } }),
    verifyIdToken: async () => ({ getPayload: () => payload }),
  };
  const f = await fixture({ googleClient }); t.after(f.close);
  const stamp = new Date().toISOString();
  const passwordHash = await bcrypt.hash(strongPassword, 4);
  f.db.prepare(`INSERT INTO users (email, display_name, full_name, password_hash, role, created_at, updated_at,
    account_status, email_verified, active) VALUES (?, ?, ?, ?, 'support_agent', ?, ?, 'suspended', 1, 0)`)
    .run('suspended@dailybrew.test', 'Suspended', 'Suspended', passwordHash, stamp, stamp);
  let response = await f.request('/api/auth/google/start?terms=accepted');
  const start = new URL(response.headers.get('location'));
  payload = { iss: 'https://accounts.google.com', email_verified: true, email: 'suspended@dailybrew.test', sub: 'suspended-google-sub', nonce: start.searchParams.get('nonce') };
  response = await f.request(`/api/auth/google/callback?code=mock-code&state=${start.searchParams.get('state')}`);
  assert.equal(response.headers.get('location'), '/account-suspended.html');
  assert.equal(f.db.prepare('SELECT google_id FROM users WHERE email = ?').get('suspended@dailybrew.test').google_id, null);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM google_link_intents').get().count, 0);
});

test('Google linking refuses an existing account when Google does not verify the email', async (t) => {
  let payload = {};
  const googleClient = {
    generateAuthUrl: ({ state, nonce }) => `https://accounts.google.test/?state=${state}&nonce=${nonce}`,
    getToken: async () => ({ tokens: { id_token: 'signed-id-token' } }),
    verifyIdToken: async () => ({ getPayload: () => payload }),
  };
  const f = await fixture({ googleClient }); t.after(f.close);
  const stamp = new Date().toISOString();
  const passwordHash = await bcrypt.hash(strongPassword, 4);
  f.db.prepare(`INSERT INTO users (email, display_name, full_name, password_hash, role, created_at, updated_at,
    account_status, email_verified, active) VALUES (?, ?, ?, ?, 'support_agent', ?, ?, 'approved', 1, 1)`)
    .run('verified-owner@dailybrew.test', 'Owner', 'Owner', passwordHash, stamp, stamp);
  const response = await f.request('/api/auth/google/start?terms=accepted');
  const start = new URL(response.headers.get('location'));
  payload = { iss: 'https://accounts.google.com', email_verified: false, email: 'verified-owner@dailybrew.test', sub: 'unverified-link-sub', nonce: start.searchParams.get('nonce') };
  const callback = await f.request(`/api/auth/google/callback?code=mock-code&state=${start.searchParams.get('state')}`);
  assert.match(callback.headers.get('location'), /error=google_identity/);
  assert.equal(f.db.prepare('SELECT google_id FROM users WHERE email = ?').get('verified-owner@dailybrew.test').google_id, null);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM google_link_intents').get().count, 0);
});

test('authentication schema migration adds fields without replacing existing user records', (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'daily-brew-auth-migration-'));
  const filename = path.join(directory, 'legacy.sqlite');
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const legacy = new Database(filename);
  legacy.exec(`CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL,
    password_hash TEXT NOT NULL, role TEXT NOT NULL, created_at TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1
  );`);
  legacy.prepare('INSERT INTO users (email, display_name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('existing@dailybrew.test', 'Existing Agent', 'existing-hash', 'support_agent', '2026-01-01T00:00:00.000Z');
  legacy.close();
  const migrated = openDatabase(filename);
  t.after(() => migrated.close());
  const user = migrated.prepare('SELECT * FROM users WHERE email = ?').get('existing@dailybrew.test');
  assert.equal(user.display_name, 'Existing Agent');
  assert.equal(user.password_hash, 'existing-hash');
  assert.equal(user.full_name, 'Existing Agent');
  assert.equal(user.account_status, 'approved');
  assert.equal(user.email_verified, 1);
  assert.ok(migrated.prepare('SELECT version FROM schema_migrations WHERE version = 1').get());
});

test('public activation migration activates only verified pending accounts and preserves suspended/rejected states', (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'daily-brew-public-activation-'));
  const filename = path.join(directory, 'accounts.sqlite');
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let db = openDatabase(filename);
  const addUser = db.prepare(`INSERT INTO users (email, display_name, full_name, password_hash, role, created_at, updated_at,
    account_status, email_verified, active) VALUES (?, ?, ?, ?, 'support_agent', ?, ?, ?, ?, ?)`);
  const stamp = new Date().toISOString();
  addUser.run('pending@dailybrew.test', 'Pending', 'Pending', 'hash', stamp, stamp, 'pending_approval', 1, 1);
  addUser.run('suspended@dailybrew.test', 'Suspended', 'Suspended', 'hash', stamp, stamp, 'suspended', 1, 0);
  addUser.run('rejected@dailybrew.test', 'Rejected', 'Rejected', 'hash', stamp, stamp, 'rejected', 1, 0);
  addUser.run('unverified-pending@dailybrew.test', 'Unverified', 'Unverified', 'hash', stamp, stamp, 'pending_approval', 0, 1);
  db.prepare('DELETE FROM schema_migrations WHERE version = 2').run();
  db.close();

  db = openDatabase(filename);
  t.after(() => db.close());
  const states = Object.fromEntries(db.prepare('SELECT email, account_status FROM users').all().map((row) => [row.email, row.account_status]));
  assert.equal(states['pending@dailybrew.test'], 'approved');
  assert.equal(states['suspended@dailybrew.test'], 'suspended');
  assert.equal(states['rejected@dailybrew.test'], 'rejected');
  assert.equal(states['unverified-pending@dailybrew.test'], 'pending_approval');
});

test('Admin bootstrap creates once, hashes credentials, and never promotes or resets an existing account', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const bootstrapEnv = { NODE_ENV: 'development', ADMIN_BOOTSTRAP_EMAIL: 'first-admin@dailybrew.test', ADMIN_BOOTSTRAP_PASSWORD: 'First!AdminPassword2026' };
  ensureInitialUsers(db, bootstrapEnv);
  const admin = db.prepare('SELECT id, email, password_hash, role, account_status, email_verified, active FROM users WHERE email = ?').get(bootstrapEnv.ADMIN_BOOTSTRAP_EMAIL);
  assert.ok(admin);
  assert.equal(admin.role, 'admin');
  assert.equal(admin.account_status, 'approved');
  assert.equal(admin.email_verified, 1);
  assert.equal(admin.active, 1);
  assert.notEqual(admin.password_hash, bootstrapEnv.ADMIN_BOOTSTRAP_PASSWORD);
  assert.equal(bcrypt.compareSync(bootstrapEnv.ADMIN_BOOTSTRAP_PASSWORD, admin.password_hash), true);

  ensureInitialUsers(db, { ...bootstrapEnv, ADMIN_BOOTSTRAP_PASSWORD: 'Different!Password2026' });
  const sameAdmin = db.prepare('SELECT id, password_hash FROM users WHERE email = ?').get(bootstrapEnv.ADMIN_BOOTSTRAP_EMAIL);
  assert.equal(sameAdmin.id, admin.id);
  assert.equal(sameAdmin.password_hash, admin.password_hash);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM users').get().count, 1);

  db.prepare(`INSERT INTO users (email, display_name, full_name, password_hash, role, created_at, updated_at,
    account_status, email_verified) VALUES (?, ?, ?, ?, 'support_agent', ?, ?, 'approved', 1)`)
    .run('existing-agent@dailybrew.test', 'Existing', 'Existing', 'existing-hash', new Date().toISOString(), new Date().toISOString());
  assert.throws(() => ensureInitialUsers(db, { ...bootstrapEnv, ADMIN_BOOTSTRAP_EMAIL: 'existing-agent@dailybrew.test' }), /No account was promoted or changed/);
  const agent = db.prepare('SELECT role, password_hash FROM users WHERE email = ?').get('existing-agent@dailybrew.test');
  assert.equal(agent.role, 'support_agent');
  assert.equal(agent.password_hash, 'existing-hash');
});

test('invalid bootstrap credentials fail clearly without creating an account', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  assert.throws(() => ensureInitialUsers(db, {
    NODE_ENV: 'development', ADMIN_BOOTSTRAP_EMAIL: 'admin@dailybrew.test', ADMIN_BOOTSTRAP_PASSWORD: 'weak-password',
  }), /Admin bootstrap configuration is invalid/);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM users').get().count, 0);
});

test('Google OAuth sets SameSite=Lax cookies and rejects invalid, missing, mismatched, and expired state', async (t) => {
  let payload = {};
  const googleClient = {
    generateAuthUrl: ({ state, nonce }) => `https://accounts.google.test/?state=${state}&nonce=${nonce}`,
    getToken: async () => ({ tokens: { id_token: 'signed-id-token' } }),
    verifyIdToken: async () => ({ getPayload: () => payload }),
  };
  const f = await fixture({ googleClient });
  t.after(f.close);

  // 1. Successful start + callback + cookie attributes + CSRF mutation
  let startRes = await f.request('/api/auth/google/start?terms=accepted');
  assert.equal(startRes.status, 302);
  const startCookies = startRes.headers.getSetCookie();
  assert.ok(startCookies.some((c) => c.startsWith('dailybrew_oauth_state=') && /HttpOnly/i.test(c) && /SameSite=Lax/i.test(c)));
  assert.ok(startCookies.some((c) => c.startsWith('dailybrew_oauth_nonce=') && /HttpOnly/i.test(c) && /SameSite=Lax/i.test(c)));

  const startLoc = new URL(startRes.headers.get('location'));
  const validState = startLoc.searchParams.get('state');
  const validNonce = startLoc.searchParams.get('nonce');
  payload = {
    iss: 'https://accounts.google.com',
    email_verified: true,
    email: 'lax-oauth@dailybrew.test',
    sub: 'google-lax-sub-1',
    name: 'OAuth Tester',
    nonce: validNonce,
  };

  let cbRes = await f.request(`/api/auth/google/callback?code=mock-code&state=${validState}`);
  assert.equal(cbRes.status, 302);
  assert.equal(cbRes.headers.get('location'), '/');
  const sessionCookies = cbRes.headers.getSetCookie();
  assert.ok(sessionCookies.some((c) => c.startsWith('dailybrew_access=') && /HttpOnly/i.test(c) && /SameSite=Lax/i.test(c)));
  assert.ok(sessionCookies.some((c) => c.startsWith('dailybrew_refresh=') && /HttpOnly/i.test(c) && /SameSite=Lax/i.test(c)));
  assert.ok(sessionCookies.some((c) => c.startsWith('dailybrew_csrf=') && !/HttpOnly/i.test(c) && /SameSite=Lax/i.test(c)));

  // Dashboard access & CSRF-protected update still require valid CSRF
  assert.equal((await f.request('/')).status, 200);
  assert.equal((await f.request('/api/auth/profile', { method: 'PATCH', body: { fullName: 'Blocked No CSRF' } })).status, 403);
  assert.equal((await f.request('/api/auth/profile', { method: 'PATCH', csrf: true, body: { fullName: 'Allowed With CSRF' } })).status, 200);

  // 2. Missing state cookie (e.g., localhost vs 127.0.0.1 mismatch) -> google_state
  const jarNoCookies = new Map();
  startRes = await f.request('/api/auth/google/start?terms=accepted', { cookies: jarNoCookies });
  const missingCookieState = new URL(startRes.headers.get('location')).searchParams.get('state');
  cbRes = await f.request(`/api/auth/google/callback?code=mock-code&state=${missingCookieState}`, { cookies: new Map() });
  assert.equal(cbRes.headers.get('location'), '/login.html?error=google_state');

  // 3. Tampered / unknown state query parameter -> google_state
  const jarBadState = new Map();
  await f.request('/api/auth/google/start?terms=accepted', { cookies: jarBadState });
  cbRes = await f.request('/api/auth/google/callback?code=mock-code&state=forged-state', { cookies: jarBadState });
  assert.equal(cbRes.headers.get('location'), '/login.html?error=google_state');

  // 4. Tampered nonce cookie -> google_state
  const jarBadNonce = new Map();
  startRes = await f.request('/api/auth/google/start?terms=accepted', { cookies: jarBadNonce });
  const badNonceState = new URL(startRes.headers.get('location')).searchParams.get('state');
  jarBadNonce.set('dailybrew_oauth_nonce', 'tampered-nonce');
  cbRes = await f.request(`/api/auth/google/callback?code=mock-code&state=${badNonceState}`, { cookies: jarBadNonce });
  assert.equal(cbRes.headers.get('location'), '/login.html?error=google_state');

  // 5. Expired state (>10 minutes) -> google_state
  const jarExpired = new Map();
  startRes = await f.request('/api/auth/google/start?terms=accepted', { cookies: jarExpired });
  const expiredState = new URL(startRes.headers.get('location')).searchParams.get('state');
  f.setNow(new Date('2026-12-10T10:11:00.000Z'));
  cbRes = await f.request(`/api/auth/google/callback?code=mock-code&state=${expiredState}`, { cookies: jarExpired });
  assert.equal(cbRes.headers.get('location'), '/login.html?error=google_state');

  // 6. Access denied / cancelled -> google_cancelled
  const jarCancel = new Map();
  startRes = await f.request('/api/auth/google/start?terms=accepted', { cookies: jarCancel });
  const cancelState = new URL(startRes.headers.get('location')).searchParams.get('state');
  cbRes = await f.request(`/api/auth/google/callback?error=access_denied&state=${cancelState}`, { cookies: jarCancel });
  assert.equal(cbRes.headers.get('location'), '/login.html?error=google_cancelled');
});

test('Google OAuth canonicalizes local loopback host to match callback URL and respects local HTTP vs HTTPS Secure flag', async (t) => {
  const googleClient = {
    generateAuthUrl: ({ state, nonce }) => `https://accounts.google.test/?state=${state}&nonce=${nonce}`,
    getToken: async () => ({ tokens: { id_token: 'signed-id-token' } }),
    verifyIdToken: async () => ({ getPayload: () => ({}) }),
  };

  // Start server on ephemeral port on 127.0.0.1, then configure GOOGLE_CALLBACK_URL on localhost:<same port>
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const prodLocalEnv = {
    NODE_ENV: 'production',
    FRONTEND_URL: 'http://localhost:3000',
    JWT_ACCESS_SECRET: 'a'.repeat(48),
    JWT_REFRESH_SECRET: 'b'.repeat(48),
    OTP_HASH_SECRET: 'c'.repeat(48),
    ADMIN_BOOTSTRAP_EMAIL: 'admin@dailybrew.test',
    ADMIN_BOOTSTRAP_PASSWORD: 'Admin!TestPassword2026',
    GOOGLE_CLIENT_ID: 'test-client',
    GOOGLE_CLIENT_SECRET: 'test-secret',
    GOOGLE_CALLBACK_URL: 'http://localhost:3000/api/auth/google/callback',
  };

  // Update port dynamically once bound
  const server = createServer((req, res) => app(req, res));
  let app = createApp(db, { env: prodLocalEnv, authOptions: { googleClient } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const port = server.address().port;
  app = createApp(db, {
    env: { ...prodLocalEnv, FRONTEND_URL: `http://localhost:${port}`, GOOGLE_CALLBACK_URL: `http://localhost:${port}/api/auth/google/callback` },
    authOptions: { googleClient },
  });

  // Requesting via 127.0.0.1:<port> canonicalizes to http://localhost:<port>/api/auth/google/start?terms=accepted
  const canonicalRes = await fetch(`http://127.0.0.1:${port}/api/auth/google/start?terms=accepted`, { redirect: 'manual' });
  assert.equal(canonicalRes.status, 302);
  assert.equal(canonicalRes.headers.get('location'), `http://localhost:${port}/api/auth/google/start?terms=accepted`);

  // Requesting via http://localhost:<port> proceeds and omits ; Secure on plain HTTP loopback
  const startRes = await fetch(`http://localhost:${port}/api/auth/google/start?terms=accepted`, { redirect: 'manual' });
  assert.equal(startRes.status, 302);
  assert.match(startRes.headers.get('location'), /^https:\/\/accounts\.google\.test\//);
  for (const line of startRes.headers.getSetCookie()) {
    assert.equal(/;\s*Secure/i.test(line), false);
    assert.match(line, /SameSite=Lax/i);
  }

  // Production HTTPS FRONTEND_URL preserves ; Secure
  const httpsApp = createApp(db, {
    env: { ...prodLocalEnv, FRONTEND_URL: 'https://ops.dailybrew.test', GOOGLE_CALLBACK_URL: `https://ops.dailybrew.test/api/auth/google/callback` },
    authOptions: { googleClient },
  });
  const httpsServer = createServer(httpsApp);
  httpsServer.listen(0, '127.0.0.1');
  await once(httpsServer, 'listening');
  t.after(() => httpsServer.close());
  const httpsRes = await fetch(`http://127.0.0.1:${httpsServer.address().port}/api/auth/google/start?terms=accepted`, { redirect: 'manual' });
  assert.equal(httpsRes.status, 302);
  for (const line of httpsRes.headers.getSetCookie()) {
    assert.equal(/;\s*Secure/i.test(line), true);
  }
});
