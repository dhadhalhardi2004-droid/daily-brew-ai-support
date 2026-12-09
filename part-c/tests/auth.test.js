import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { openDatabase } from '../src/db.js';
import { createApp } from '../src/app.js';
import { ensureInitialUsers } from '../src/routes/auth.js';

async function withServer(app, callback) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try { await callback(baseUrl); }
  finally { await new Promise((resolve) => server.close(resolve)); }
}

test('dashboard and APIs require a session; bcrypt login, roles, and logout work', async () => {
  const db = openDatabase(':memory:');
  const adminPassword = process.env.DEMO_ADMIN_PASSWORD || 'BrewDemo!2026Safe';
  const agentPassword = process.env.DEMO_AGENT_PASSWORD || 'AgentDemo!2026Safe';
  ensureInitialUsers(db, {
    DEMO_ADMIN_EMAIL: 'admin@dailybrew.local', DEMO_ADMIN_PASSWORD: adminPassword,
    DEMO_AGENT_EMAIL: 'agent@dailybrew.local', DEMO_AGENT_PASSWORD: agentPassword,
  });
  const app = createApp(db);
  try {
    await withServer(app, async (baseUrl) => {
      const page = await fetch(baseUrl, { redirect: 'manual' });
      assert.equal(page.status, 302);
      assert.equal(page.headers.get('location'), '/login.html');
      const denied = await fetch(`${baseUrl}/api/orders`);
      assert.equal(denied.status, 401);
      assert.equal((await denied.json()).code, 'AUTH_REQUIRED');

      const badLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'admin@dailybrew.local', password: 'wrong-password' }),
      });
      assert.equal(badLogin.status, 401);

      async function login(email, password) {
        const response = await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }),
        });
        assert.equal(response.status, 200);
        const cookie = response.headers.get('set-cookie');
        assert.match(cookie, /HttpOnly/);
        assert.match(cookie, /SameSite=Strict/);
        return { cookie: cookie.split(';')[0], body: await response.json() };
      }

      const agent = await login('agent@dailybrew.local', agentPassword);
      assert.equal(agent.body.user.role, 'support_agent');
      const agentCreate = await fetch(`${baseUrl}/api/auth/users`, {
        method: 'POST', headers: { Cookie: agent.cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'new@example.com', password: 'AValidPassword123!', displayName: 'New Agent', role: 'support_agent' }),
      });
      assert.equal(agentCreate.status, 403);
      const agentApi = await fetch(`${baseUrl}/api/health`, { headers: { Cookie: agent.cookie } });
      assert.equal(agentApi.status, 200);

      const admin = await login('admin@dailybrew.local', adminPassword);
      assert.equal(admin.body.user.role, 'admin');
      const created = await fetch(`${baseUrl}/api/auth/users`, {
        method: 'POST', headers: { Cookie: admin.cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'new@example.com', password: 'AValidPassword123!', displayName: 'New Agent', role: 'support_agent' }),
      });
      assert.equal(created.status, 201);
      assert.equal((await created.json()).user.role, 'support_agent');
      const stored = db.prepare('SELECT password_hash FROM users WHERE email = ?').get('new@example.com');
      assert.match(stored.password_hash, /^\$2[aby]\$/);

      const logout = await fetch(`${baseUrl}/api/auth/logout`, { method: 'POST', headers: { Cookie: admin.cookie } });
      assert.equal(logout.status, 204);
      const expired = await fetch(`${baseUrl}/api/health`, { headers: { Cookie: admin.cookie } });
      assert.equal(expired.status, 401);
    });
  } finally { db.close(); }
});
