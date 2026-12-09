import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { createHash, randomBytes } from 'node:crypto';

const SESSION_COOKIE = 'dailybrew_session';
const SESSION_MS = 12 * 60 * 60 * 1000;
const tokenHash = (token) => createHash('sha256').update(token).digest('hex');
const nowIso = () => new Date().toISOString();

function cookieValue(req, name) {
  const prefix = `${name}=`;
  const item = (req.headers.cookie || '').split(';').map((value) => value.trim()).find((value) => value.startsWith(prefix));
  return item ? decodeURIComponent(item.slice(prefix.length)) : '';
}

function cookieOptions(isProduction) {
  return `Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(SESSION_MS / 1000)}${isProduction ? '; Secure' : ''}`;
}

export function requireAuth(db) {
  return (req, res, next) => {
    const token = cookieValue(req, SESSION_COOKIE);
    if (!token) {
      if (req.method === 'GET' && req.accepts('html') && !req.originalUrl.startsWith('/api/')) return res.redirect('/login.html');
      return res.status(401).json({ error: 'Please sign in to continue.', code: 'AUTH_REQUIRED' });
    }
    const user = db.prepare(`SELECT u.id, u.email, u.display_name, u.role
      FROM auth_sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.expires_at > ? AND u.active = 1`).get(tokenHash(token), nowIso());
    if (!user) {
      res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
      if (req.method === 'GET' && req.accepts('html') && !req.originalUrl.startsWith('/api/')) return res.redirect('/login.html');
      return res.status(401).json({ error: 'Your session expired. Please sign in again.', code: 'AUTH_REQUIRED' });
    }
    req.user = user;
    next();
  };
}

export function requireRole(...roles) {
  return (req, res, next) => roles.includes(req.user?.role)
    ? next()
    : res.status(403).json({ error: 'You do not have permission to perform this action.' });
}

function addUser(db, { email, password, displayName, role }) {
  const normalizedEmail = email.trim().toLowerCase();
  db.prepare(`INSERT OR IGNORE INTO users (email, display_name, password_hash, role, created_at)
    VALUES (?, ?, ?, ?, ?)`)
    .run(normalizedEmail, displayName, bcrypt.hashSync(password, 10), role, nowIso());
}

export function ensureInitialUsers(db, env = process.env) {
  if (env.NODE_ENV === 'production') {
    if (!env.ADMIN_EMAIL || !env.ADMIN_PASSWORD || env.ADMIN_PASSWORD.length < 12) {
      throw new Error('Set ADMIN_EMAIL and a 12+ character ADMIN_PASSWORD before starting in production.');
    }
    addUser(db, { email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD, displayName: 'Daily Brew Admin', role: 'admin' });
  } else {
    if (env.DEMO_ADMIN_EMAIL && env.DEMO_ADMIN_PASSWORD?.length >= 12) {
      addUser(db, { email: env.DEMO_ADMIN_EMAIL, password: env.DEMO_ADMIN_PASSWORD, displayName: 'Demo Admin', role: 'admin' });
    }
    if (env.DEMO_AGENT_EMAIL && env.DEMO_AGENT_PASSWORD?.length >= 12) {
      addUser(db, { email: env.DEMO_AGENT_EMAIL, password: env.DEMO_AGENT_PASSWORD, displayName: 'Demo Support Agent', role: 'support_agent' });
    }
  }
  db.prepare('DELETE FROM auth_sessions WHERE expires_at <= ?').run(nowIso());
}

export function createAuthRouter(db, { isProduction = process.env.NODE_ENV === 'production' } = {}) {
  const router = Router();
  const attempts = new Map();

  router.post('/login', async (req, res, next) => {
    try {
      const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      const ip = req.ip || 'unknown';
      const key = ip;
      const current = attempts.get(key) || { count: 0, resetAt: Date.now() + 15 * 60 * 1000 };
      if (Date.now() > current.resetAt) { current.count = 0; current.resetAt = Date.now() + 15 * 60 * 1000; }
      if (current.count >= 8) return res.status(429).json({ error: 'Too many sign-in attempts. Try again in 15 minutes.' });
      current.count += 1;
      attempts.set(key, current);
      if (attempts.size > 5000) attempts.delete(attempts.keys().next().value);

      const user = db.prepare('SELECT id, email, display_name, password_hash, role FROM users WHERE email = ? AND active = 1').get(email);
      const valid = await bcrypt.compare(password, user?.password_hash || '$2a$10$7EqJtq98hPqEX7fNZaFWoO5u5q7Q8xj1D5wG1xK7b3W7W5N1h5X0K');
      if (!user || !valid) return res.status(401).json({ error: 'Email or password is incorrect.' });

      attempts.delete(key);
      const token = randomBytes(32).toString('base64url');
      const expiresAt = new Date(Date.now() + SESSION_MS).toISOString();
      db.prepare('INSERT INTO auth_sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
        .run(tokenHash(token), user.id, expiresAt, nowIso());
      res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${encodeURIComponent(token)}; ${cookieOptions(isProduction)}`);
      res.json({ user: { id: user.id, email: user.email, displayName: user.display_name, role: user.role } });
    } catch (error) { next(error); }
  });

  router.post('/logout', (req, res) => {
    const token = cookieValue(req, SESSION_COOKIE);
    if (token) db.prepare('DELETE FROM auth_sessions WHERE token_hash = ?').run(tokenHash(token));
    res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${isProduction ? '; Secure' : ''}`);
    res.status(204).end();
  });

  router.get('/session', (req, res) => {
    const token = cookieValue(req, SESSION_COOKIE);
    const user = token ? db.prepare(`SELECT u.id, u.email, u.display_name AS displayName, u.role
      FROM auth_sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.expires_at > ? AND u.active = 1`).get(tokenHash(token), nowIso()) : null;
    res.json({ authenticated: Boolean(user), user: user || null });
  });

  router.post('/users', requireAuth(db), requireRole('admin'), async (req, res, next) => {
    try {
      const { email, password, displayName, role } = req.body || {};
      if (typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254
        || typeof password !== 'string' || password.length < 12 || password.length > 200
        || typeof displayName !== 'string' || !displayName.trim() || displayName.length > 100
        || !['admin', 'support_agent'].includes(role)) {
        return res.status(400).json({ error: 'Provide a valid email, display name, 12+ character password, and role.' });
      }
      const result = await bcrypt.hash(password, 12);
      const inserted = db.prepare(`INSERT INTO users (email, display_name, password_hash, role, created_at)
        VALUES (?, ?, ?, ?, ?)`).run(email.trim().toLowerCase(), displayName.trim(), result, role, nowIso());
      res.status(201).json({ user: { id: inserted.lastInsertRowid, email: email.trim().toLowerCase(), displayName: displayName.trim(), role } });
    } catch (error) {
      if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') return res.status(409).json({ error: 'A user with that email already exists.' });
      next(error);
    }
  });

  return router;
}
