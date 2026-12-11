import { Router } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { OAuth2Client } from 'google-auth-library';
import { rateLimit } from 'express-rate-limit';
import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { createAuthMailer } from '../services/authMailer.js';

const ACCESS_COOKIE = 'dailybrew_access';
const REFRESH_COOKIE = 'dailybrew_refresh';
const CSRF_COOKIE = 'dailybrew_csrf';
const STATE_COOKIE = 'dailybrew_oauth_state';
const NONCE_COOKIE = 'dailybrew_oauth_nonce';
const LINK_COOKIE = 'dailybrew_google_link';
const ACCESS_MS = 10 * 60 * 1000;
const REFRESH_MS = 7 * 24 * 60 * 60 * 1000;
const OTP_MS = 10 * 60 * 1000;
const OTP_COOLDOWN_MS = 60 * 1000;
const MAX_OTP_ATTEMPTS = 5;
const ISSUER = 'dailybrew-workspace';
const AUDIENCE = 'dailybrew-dashboard';
const developmentSecret = randomBytes(48).toString('base64url');

const now = () => new Date();
const iso = () => now().toISOString();
const hash = (value) => createHash('sha256').update(value).digest('hex');
const userSafe = (user) => ({ id: user.id, email: user.email, fullName: user.full_name, role: user.role, accountStatus: user.account_status });
const profileSafe = (db, user) => ({
  ...userSafe(user),
  googleConnected: Boolean(db.prepare('SELECT 1 AS connected FROM users WHERE id = ? AND google_id IS NOT NULL').get(user.id)?.connected),
});

function hmacToken(userId, code, secret) {
  return createHmac('sha256', secret).update(`${userId}:${code}`).digest('hex');
}

function secureEquals(left, right) {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  return a.length === b.length && timingSafeEqual(a, b);
}

function cookie(req, name) {
  const prefix = `${name}=`;
  const item = (req.headers.cookie || '').split(';').map((part) => part.trim()).find((part) => part.startsWith(prefix));
  try { return item ? decodeURIComponent(item.slice(prefix.length)) : ''; } catch { return ''; }
}

function cookieString(name, value, { maxAge, secure, httpOnly = true, sameSite = 'Strict' }) {
  return `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=${maxAge}; ${httpOnly ? 'HttpOnly; ' : ''}SameSite=${sameSite}${secure ? '; Secure' : ''}`;
}

function appendCookie(res, value) {
  const current = res.getHeader('Set-Cookie');
  res.setHeader('Set-Cookie', current ? [...(Array.isArray(current) ? current : [current]), value] : value);
}

function clearCookie(res, name, secure) {
  appendCookie(res, `${name}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`);
}

function clearAuthCookies(res, secure) {
  clearCookie(res, ACCESS_COOKIE, secure);
  clearCookie(res, REFRESH_COOKIE, secure);
  appendCookie(res, `${CSRF_COOKIE}=; Path=/; Max-Age=0; SameSite=Strict${secure ? '; Secure' : ''}`);
}

export function csrfProtection(req, res, next) {
  const cookieToken = cookie(req, CSRF_COOKIE);
  const headerToken = req.get('x-csrf-token') || '';
  if (!cookieToken || !headerToken || !secureEquals(cookieToken, headerToken)) {
    return res.status(403).json({ error: 'Security token missing or expired. Refresh the page and try again.', code: 'CSRF_INVALID' });
  }
  next();
}

const mutation = (router, method, path, auth, csrf, roles, handler) => {
  router[method](path, auth, csrf, ...(roles?.length ? [requireRole(...roles)] : []), handler);
};

export function requireRole(...roles) {
  return (req, res, next) => roles.includes(req.user?.role)
    ? next()
    : res.status(403).json({ error: 'You do not have permission to perform this action.' });
}

function strongPassword(password) {
  return typeof password === 'string' && password.length >= 12 && password.length <= 128
    && /[a-z]/.test(password) && /[A-Z]/.test(password) && /\d/.test(password)
    && /[^A-Za-z0-9]/.test(password) && !/\s/.test(password);
}

function validEmail(email) {
  return typeof email === 'string' && email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function audit(db, { actorId = null, targetId = null, event, req, details = {} }) {
  db.prepare(`INSERT INTO audit_logs (actor_user_id, target_user_id, event_type, ip_address, details_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?)`)
    .run(actorId, targetId, event, req?.ip || null, JSON.stringify(details), iso());
}

function secretsFrom(env) {
  if (env.NODE_ENV === 'production' && (!env.JWT_ACCESS_SECRET || env.JWT_ACCESS_SECRET.length < 32
      || !env.JWT_REFRESH_SECRET || env.JWT_REFRESH_SECRET.length < 32 || !env.OTP_HASH_SECRET || env.OTP_HASH_SECRET.length < 32)) {
    throw new Error('Production requires JWT_ACCESS_SECRET, JWT_REFRESH_SECRET, and OTP_HASH_SECRET of at least 32 characters each.');
  }
  return {
    access: env.JWT_ACCESS_SECRET || developmentSecret,
    refresh: env.JWT_REFRESH_SECRET || `${developmentSecret}:refresh`,
    otp: env.OTP_HASH_SECRET || `${developmentSecret}:otp`,
  };
}

export function requireAuth(db, { env = process.env, secret = secretsFrom(env).access } = {}) {
  return (req, res, next) => {
    const token = cookie(req, ACCESS_COOKIE);
    if (!token) {
      if (req.method === 'GET' && req.accepts('html') && !req.originalUrl.startsWith('/api/')) return res.redirect('/login.html');
      return res.status(401).json({ error: 'Please sign in to continue.', code: 'AUTH_REQUIRED' });
    }
    try {
      const claims = jwt.verify(token, secret, { algorithms: ['HS256'], issuer: ISSUER, audience: AUDIENCE });
      const user = db.prepare(`SELECT u.id, u.email, u.display_name, u.full_name, u.role, u.account_status, u.email_verified, u.active
        FROM users u WHERE u.id = ? AND u.account_status = 'approved' AND u.email_verified = 1 AND u.active = 1
          AND EXISTS (SELECT 1 FROM refresh_tokens r WHERE r.family_id = ? AND r.user_id = u.id
            AND r.used_at IS NULL AND r.revoked_at IS NULL AND r.expires_at > ?)`)
        .get(Number(claims.sub), claims.sid, iso());
      if (!user) throw new Error('session_not_active');
      req.user = user;
      req.authFamilyId = claims.sid;
      next();
    } catch {
      clearAuthCookies(res, env.NODE_ENV === 'production');
      if (req.method === 'GET' && req.accepts('html') && !req.originalUrl.startsWith('/api/')) return res.redirect('/login.html');
      return res.status(401).json({ error: 'Your session expired. Please sign in again.', code: 'AUTH_REQUIRED' });
    }
  };
}

export function ensureInitialUsers(db, env = process.env) {
  const rawEmail = env.ADMIN_BOOTSTRAP_EMAIL;
  const password = env.ADMIN_BOOTSTRAP_PASSWORD;
  if (!rawEmail && !password) {
    if (env.NODE_ENV === 'production') throw new Error('Configure ADMIN_BOOTSTRAP_EMAIL and ADMIN_BOOTSTRAP_PASSWORD to create the first administrator.');
    return;
  }
  if (!validEmail(rawEmail) || !strongPassword(password)) {
    throw new Error('Admin bootstrap configuration is invalid: set a valid ADMIN_BOOTSTRAP_EMAIL and a 12+ character ADMIN_BOOTSTRAP_PASSWORD with uppercase, lowercase, number, and symbol. No database user was changed.');
  }
  const email = rawEmail.trim().toLowerCase();
  const existing = db.prepare('SELECT id, role, account_status, email_verified, active FROM users WHERE email = ?').get(email);
  if (existing) {
    if (existing.role === 'admin' && existing.account_status === 'approved' && existing.email_verified === 1 && existing.active === 1) return;
    throw new Error('Admin bootstrap email already belongs to an existing non-active-Admin account. No account was promoted or changed; choose an unused bootstrap email or resolve the account manually.');
  }
  const hasAdmin = Boolean(db.prepare("SELECT 1 FROM users WHERE role = 'admin' AND account_status = 'approved' AND email_verified = 1 AND active = 1 LIMIT 1").get());
  if (hasAdmin) return;
  const passwordHash = bcrypt.hashSync(password, 12);
  const stamp = iso();
  db.transaction(() => {
    const result = db.prepare(`INSERT INTO users (email, display_name, full_name, password_hash, role, created_at, updated_at,
      account_status, email_verified, approved_at) VALUES (?, 'Daily Brew Admin', 'Daily Brew Admin', ?, 'admin', ?, ?, 'approved', 1, ?)`)
      .run(email, passwordHash, stamp, stamp, stamp);
    audit(db, { targetId: Number(result.lastInsertRowid), event: 'admin_bootstrapped', details: { configuredEmail: email } });
  })();
}

export function createAuthRouter(db, {
  env = process.env,
  mailer = createAuthMailer(env),
  nowFn = now,
  googleClient = null,
} = {}) {
  const router = Router();
  const secret = secretsFrom(env);
  const refreshHash = (value) => createHmac('sha256', secret.refresh).update(value).digest('hex');
  const isProduction = env.NODE_ENV === 'production';
  const secure = isProduction;
  const appUrl = (env.FRONTEND_URL || 'http://localhost:3000').replace(/\/$/, '');
  const googleConfigured = Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_CALLBACK_URL);
  const oauthClient = googleClient || (googleConfigured ? new OAuth2Client(env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET, env.GOOGLE_CALLBACK_URL) : null);
  const authenticated = requireAuth(db, { env, secret: secret.access });
  const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: 'Too many sign-in attempts. Try again later.' } });
  const registrationLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 5, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: 'Too many registration attempts. Try again later.' } });
  const otpLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 5, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: 'Too many code requests. Try again later.' } });
  const resetLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 5, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: 'Too many password reset requests. Try again later.' } });
  const linkLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 8, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: 'Too many linking attempts. Try again later.' } });

  function tokenCode(userId, code) { return hmacToken(userId, code, secret.otp); }
  function makeOtp() { return String(randomInt(100000, 1000000)); }
  function makeAccess(user, familyId) {
    return jwt.sign({ role: user.role, sid: familyId }, secret.access, {
      algorithm: 'HS256', subject: String(user.id), issuer: ISSUER, audience: AUDIENCE, expiresIn: '10m',
    });
  }
  function setCsrf(res) {
    const value = randomBytes(32).toString('base64url');
    appendCookie(res, cookieString(CSRF_COOKIE, value, { maxAge: Math.floor(REFRESH_MS / 1000), secure, httpOnly: false }));
  }
  function insertRefresh(userId, familyId, parentHash = null) {
    const raw = randomBytes(48).toString('base64url');
    const tokenHash = refreshHash(raw);
    db.prepare(`INSERT INTO refresh_tokens (token_hash, user_id, family_id, parent_hash, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`)
      .run(tokenHash, userId, familyId, parentHash, new Date(nowFn().getTime() + REFRESH_MS).toISOString(), nowFn().toISOString());
    return { raw, tokenHash };
  }
  function setSessionCookies(res, user, familyId, refreshRaw) {
    appendCookie(res, cookieString(ACCESS_COOKIE, makeAccess(user, familyId), { maxAge: Math.floor(ACCESS_MS / 1000), secure }));
    appendCookie(res, cookieString(REFRESH_COOKIE, refreshRaw, { maxAge: Math.floor(REFRESH_MS / 1000), secure }));
    setCsrf(res);
  }
  function issueSession(user, req, res, { redirect = false } = {}) {
    const familyId = randomBytes(24).toString('base64url');
    const refresh = insertRefresh(user.id, familyId);
    setSessionCookies(res, user, familyId, refresh.raw);
    audit(db, { actorId: user.id, targetId: user.id, event: 'login_succeeded', req });
    if (redirect) return res.redirect('/');
    res.json({ user: userSafe(user), accessTokenExpiresIn: 600 });
  }
  function consumeSecurityCode(table, userId, code) {
    const token = db.prepare(`SELECT * FROM ${table} WHERE user_id = ? AND consumed_at IS NULL ORDER BY created_at DESC LIMIT 1`).get(userId);
    if (!token || token.attempts >= MAX_OTP_ATTEMPTS || token.expires_at <= nowFn().toISOString()) return { token, valid: false };
    const valid = secureEquals(token.token_hash, tokenCode(userId, code));
    if (!valid) db.prepare(`UPDATE ${table} SET attempts = attempts + 1 WHERE id = ?`).run(token.id);
    return { token, valid };
  }
  function persistCode(table, userId, code) {
    const prior = db.prepare(`SELECT created_at FROM ${table} WHERE user_id = ? ORDER BY created_at DESC LIMIT 1`).get(userId);
    if (prior && nowFn().getTime() - new Date(prior.created_at).getTime() < OTP_COOLDOWN_MS) return false;
    db.transaction(() => {
      db.prepare(`UPDATE ${table} SET consumed_at = ? WHERE user_id = ? AND consumed_at IS NULL`).run(nowFn().toISOString(), userId);
      db.prepare(`INSERT INTO ${table} (user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?)`)
        .run(userId, tokenCode(userId, code), new Date(nowFn().getTime() + OTP_MS).toISOString(), nowFn().toISOString());
    })();
    return true;
  }
  function publicAccountStatus(res, user) {
    const map = {
      pending_verification: ['EMAIL_NOT_VERIFIED', 'Verify your email address before signing in.'],
      pending_approval: ['PENDING_APPROVAL', 'Your email is verified. Account activation is being completed; try again shortly or contact your workspace administrator.'],
      rejected: ['ACCOUNT_REJECTED', 'This account request was not approved. Contact your workspace administrator.'],
      suspended: ['ACCOUNT_SUSPENDED', 'This account is suspended. Contact your workspace administrator.'],
    };
    const [code, message] = map[user.account_status] || ['ACCOUNT_UNAVAILABLE', 'This account cannot sign in. Contact your workspace administrator.'];
    res.status(403).json({ error: message, code, accountStatus: user.account_status });
  }

  router.post('/register', registrationLimiter, async (req, res, next) => {
    try {
      const fullName = typeof req.body?.fullName === 'string' ? req.body.fullName.trim().replace(/\s+/g, ' ') : '';
      const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
      const password = req.body?.password;
      if (fullName.length < 2 || fullName.length > 100 || !validEmail(email) || !strongPassword(password) || req.body?.termsAccepted !== true) {
        return res.status(400).json({ error: 'Enter your name and a valid email, use a strong password, and accept the terms.' });
      }
      if (!mailer.isConfigured) return res.status(503).json({ error: 'Email verification is unavailable until SMTP is configured.' });
      if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) return res.status(409).json({ error: 'An account with this email already exists.' });

      const stamp = nowFn().toISOString();
      const passwordHash = await bcrypt.hash(password, 12);
      const code = makeOtp();
      const created = db.transaction(() => {
        const result = db.prepare(`INSERT INTO users (email, display_name, full_name, password_hash, role, created_at, updated_at,
          account_status, email_verified, terms_accepted_at) VALUES (?, ?, ?, ?, 'support_agent', ?, ?, 'pending_verification', 0, ?)`)
          .run(email, fullName, fullName, passwordHash, stamp, stamp, stamp);
        const userId = Number(result.lastInsertRowid);
        persistCode('email_verification_tokens', userId, code);
        audit(db, { targetId: userId, event: 'registration_created', req, details: { authMethod: 'password' } });
        return userId;
      })();
      try { await mailer.verify(email, code); }
      catch (error) {
        audit(db, { targetId: created, event: 'verification_email_delivery_failed', req });
        return res.status(503).json({ error: 'Your registration was saved, but the verification email could not be sent. Try resending the code later.' });
      }
      res.status(201).json({ message: 'Registration received. Check your email for a verification code.' });
    } catch (error) {
      if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') return res.status(409).json({ error: 'An account with this email already exists.' });
      next(error);
    }
  });

  router.post('/verify-email', otpLimiter, (req, res) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
    if (!validEmail(email) || !/^\d{6}$/.test(code)) return res.status(400).json({ error: 'Enter a valid email and six-digit code.' });
    const user = db.prepare('SELECT id, account_status FROM users WHERE email = ?').get(email);
    if (!user || user.account_status !== 'pending_verification') return res.status(400).json({ error: 'The code is invalid or expired.' });
    const checked = consumeSecurityCode('email_verification_tokens', user.id, code);
    if (!checked.valid) {
      audit(db, { targetId: user.id, event: 'email_verification_failed', req });
      return res.status(400).json({ error: checked.token?.attempts >= MAX_OTP_ATTEMPTS ? 'Too many incorrect codes. Request a new code.' : 'The code is invalid or expired.' });
    }
    const stamp = nowFn().toISOString();
    db.transaction(() => {
      db.prepare('UPDATE email_verification_tokens SET consumed_at = ? WHERE id = ?').run(stamp, checked.token.id);
      db.prepare("UPDATE users SET account_status = 'approved', email_verified = 1, active = 1, approved_at = ?, approved_by = NULL, updated_at = ? WHERE id = ?")
        .run(stamp, stamp, user.id);
      audit(db, { targetId: user.id, event: 'email_verified', req });
      audit(db, { targetId: user.id, event: 'account_activated', req, details: { activationMethod: 'email_verification' } });
    })();
    res.json({ accountStatus: 'approved', message: 'Email verified. Your account is active. You can now sign in.' });
  });

  router.post('/resend-verification', otpLimiter, async (req, res) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const user = validEmail(email) ? db.prepare("SELECT id FROM users WHERE email = ? AND account_status = 'pending_verification'").get(email) : null;
    if (!user || !mailer.isConfigured) return res.status(202).json({ message: 'If the account needs verification, a new code will be sent.' });
    const code = makeOtp();
    if (!persistCode('email_verification_tokens', user.id, code)) return res.status(429).json({ error: 'Please wait a minute before requesting another code.' });
    try { await mailer.verify(email, code); }
    catch { return res.status(503).json({ error: 'Email could not be sent. Try again later.' }); }
    res.status(202).json({ message: 'If the account needs verification, a new code will be sent.' });
  });

  router.post('/login', loginLimiter, async (req, res, next) => {
    try {
      const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      const user = validEmail(email) ? db.prepare('SELECT * FROM users WHERE email = ?').get(email) : null;
      const valid = await bcrypt.compare(password, user?.password_hash || '$2a$10$7EqJtq98hPqEX7fNZaFWoO5u5q7Q8xj1D5wG1xK7b3W7W5N1h5X0K');
      if (!user || !valid) {
        audit(db, { targetId: user?.id || null, event: 'login_failed', req, details: { emailHash: email ? hash(email) : null } });
        return res.status(401).json({ error: 'Email or password is incorrect.' });
      }
      if (!user.email_verified || user.account_status !== 'approved' || !user.active) {
        audit(db, { targetId: user.id, event: 'login_blocked', req, details: { accountStatus: user.account_status } });
        return publicAccountStatus(res, user);
      }
      issueSession(user, req, res);
    } catch (error) { next(error); }
  });

  router.post('/refresh', csrfProtection, (req, res) => {
    const raw = cookie(req, REFRESH_COOKIE);
    const currentHash = raw ? refreshHash(raw) : '';
    const row = currentHash ? db.prepare('SELECT * FROM refresh_tokens WHERE token_hash = ?').get(currentHash) : null;
    if (!row) { clearAuthCookies(res, secure); return res.status(401).json({ error: 'Session expired. Sign in again.', code: 'AUTH_REQUIRED' }); }
    if (row.used_at || row.revoked_at) {
      db.transaction(() => {
        db.prepare('UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE family_id = ?').run(iso(), row.family_id);
        audit(db, { actorId: row.user_id, targetId: row.user_id, event: 'refresh_token_reuse_detected', req });
      })();
      clearAuthCookies(res, secure);
      return res.status(401).json({ error: 'Session security check failed. Sign in again.', code: 'AUTH_REQUIRED' });
    }
    if (row.expires_at <= iso()) { clearAuthCookies(res, secure); return res.status(401).json({ error: 'Session expired. Sign in again.', code: 'AUTH_REQUIRED' }); }
    const user = db.prepare("SELECT * FROM users WHERE id = ? AND account_status = 'approved' AND email_verified = 1 AND active = 1").get(row.user_id);
    if (!user) {
      db.prepare('UPDATE refresh_tokens SET revoked_at = ? WHERE family_id = ?').run(iso(), row.family_id);
      clearAuthCookies(res, secure);
      return res.status(403).json({ error: 'This account cannot access the workspace.', code: 'ACCOUNT_UNAVAILABLE' });
    }
    const result = db.transaction(() => {
      const stamp = iso();
      const update = db.prepare('UPDATE refresh_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND revoked_at IS NULL').run(stamp, currentHash);
      if (update.changes !== 1) return null;
      const next = insertRefresh(user.id, row.family_id, currentHash);
      db.prepare('UPDATE refresh_tokens SET replaced_by_hash = ? WHERE token_hash = ?').run(next.tokenHash, currentHash);
      audit(db, { actorId: user.id, targetId: user.id, event: 'refresh_rotated', req });
      return next;
    })();
    if (!result) { clearAuthCookies(res, secure); return res.status(401).json({ error: 'Session expired. Sign in again.', code: 'AUTH_REQUIRED' }); }
    setSessionCookies(res, user, row.family_id, result.raw);
    res.json({ user: userSafe(user), accessTokenExpiresIn: 600 });
  });

  router.post('/logout', authenticated, csrfProtection, (req, res) => {
    const stamp = iso();
    db.prepare('UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE family_id = ?').run(stamp, req.authFamilyId);
    audit(db, { actorId: req.user.id, targetId: req.user.id, event: 'logout', req });
    clearAuthCookies(res, secure);
    res.status(204).end();
  });

  router.get('/session', (req, res) => {
    const token = cookie(req, ACCESS_COOKIE);
    try {
      const claims = jwt.verify(token, secret.access, { algorithms: ['HS256'], issuer: ISSUER, audience: AUDIENCE });
      const user = db.prepare(`SELECT id, email, display_name, full_name, role, account_status FROM users
        WHERE id = ? AND account_status = 'approved' AND email_verified = 1 AND active = 1
        AND EXISTS (SELECT 1 FROM refresh_tokens WHERE family_id = ? AND user_id = users.id AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?)`)
        .get(Number(claims.sub), claims.sid, iso());
      if (user) return res.json({ authenticated: true, user: userSafe(user) });
    } catch { /* return unauthenticated below */ }
    res.json({ authenticated: false, user: null });
  });

  router.get('/profile', authenticated, (req, res) => res.json({ user: profileSafe(db, req.user) }));
  mutation(router, 'patch', '/profile', authenticated, csrfProtection, [], (req, res) => {
    const fullName = typeof req.body?.fullName === 'string' ? req.body.fullName.trim().replace(/\s+/g, ' ') : '';
    if (fullName.length < 2 || fullName.length > 100) return res.status(400).json({ error: 'Name must contain 2 to 100 characters.' });
    const stamp = iso();
    db.prepare('UPDATE users SET full_name = ?, display_name = ?, updated_at = ? WHERE id = ?').run(fullName, fullName, stamp, req.user.id);
    audit(db, { actorId: req.user.id, targetId: req.user.id, event: 'profile_updated', req });
    res.json({ user: profileSafe(db, { ...req.user, full_name: fullName }) });
  });

  router.post('/forgot-password', resetLimiter, async (req, res) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const user = validEmail(email) ? db.prepare("SELECT id, email FROM users WHERE email = ? AND email_verified = 1 AND account_status != 'rejected'").get(email) : null;
    if (user && mailer.isConfigured) {
      const code = makeOtp();
      if (persistCode('password_reset_tokens', user.id, code)) {
        try { await mailer.reset(email, code); audit(db, { targetId: user.id, event: 'password_reset_requested', req }); }
        catch { audit(db, { targetId: user.id, event: 'password_reset_email_failed', req }); }
      }
    }
    res.status(202).json({ message: 'If an eligible account exists, password reset instructions will be sent.' });
  });

  router.post('/reset-password', resetLimiter, async (req, res, next) => {
    try {
      const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
      const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
      const password = req.body?.password;
      if (!validEmail(email) || !/^\d{6}$/.test(code) || !strongPassword(password)) {
        return res.status(400).json({ error: 'Enter a valid email and code, then choose a strong password.' });
      }
      const user = db.prepare('SELECT id, email, full_name FROM users WHERE email = ?').get(email);
      const checked = user ? consumeSecurityCode('password_reset_tokens', user.id, code) : { token: null, valid: false };
      if (!user || !checked.valid) return res.status(400).json({ error: 'The reset code is invalid or expired.' });
      const passwordHash = await bcrypt.hash(password, 12);
      const stamp = iso();
      db.transaction(() => {
        db.prepare('UPDATE password_reset_tokens SET consumed_at = ? WHERE id = ?').run(stamp, checked.token.id);
        db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(passwordHash, stamp, user.id);
        db.prepare('UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE user_id = ?').run(stamp, user.id);
        db.prepare('DELETE FROM auth_sessions WHERE user_id = ?').run(user.id);
        audit(db, { targetId: user.id, event: 'password_reset_completed', req });
      })();
      try { await mailer.passwordChanged(user.email, user.full_name); } catch { /* reset remains complete; do not log email contents */ }
      res.json({ message: 'Password updated. Sign in with your new password.' });
    } catch (error) { next(error); }
  });

  router.get('/google/start', (req, res) => {
    if (!oauthClient || !googleConfigured) return res.status(503).json({ error: 'Google sign-in is not configured.' });
    if (req.query.terms !== 'accepted') return res.status(400).json({ error: 'Accept the terms before continuing with Google.' });
    const state = randomBytes(32).toString('base64url');
    const nonce = randomBytes(32).toString('base64url');
    const expiry = new Date(nowFn().getTime() + 10 * 60 * 1000).toISOString();
    db.prepare('INSERT INTO oauth_states (state_hash, nonce_hash, terms_accepted, expires_at, created_at) VALUES (?, ?, 1, ?, ?)')
      .run(hash(state), hash(nonce), expiry, nowFn().toISOString());
    appendCookie(res, cookieString(STATE_COOKIE, state, { maxAge: 600, secure, sameSite: 'Lax' }));
    appendCookie(res, cookieString(NONCE_COOKIE, nonce, { maxAge: 600, secure, sameSite: 'Lax' }));
    const url = oauthClient.generateAuthUrl({ access_type: 'online', prompt: 'select_account', scope: ['openid', 'email', 'profile'], state, nonce, response_type: 'code' });
    res.redirect(url);
  });

  router.get('/google/callback', async (req, res) => {
    if (!oauthClient || !googleConfigured) return res.redirect('/login.html?error=google_unavailable');
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const nonce = cookie(req, NONCE_COOKIE);
    const stored = state ? db.prepare('SELECT * FROM oauth_states WHERE state_hash = ?').get(hash(state)) : null;
    appendCookie(res, `${STATE_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`);
    appendCookie(res, `${NONCE_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`);
    if (!stored || !secureEquals(cookie(req, STATE_COOKIE), state) || !secureEquals(stored.nonce_hash, hash(nonce))
        || stored.expires_at <= nowFn().toISOString() || stored.terms_accepted !== 1 || typeof req.query.code !== 'string') {
      return res.redirect('/login.html?error=google_state');
    }
    db.prepare('DELETE FROM oauth_states WHERE state_hash = ?').run(stored.state_hash);
    try {
      const { tokens } = await oauthClient.getToken(req.query.code);
      if (!tokens.id_token) return res.redirect('/login.html?error=google_identity');
      const ticket = await oauthClient.verifyIdToken({ idToken: tokens.id_token, audience: env.GOOGLE_CLIENT_ID });
      const identity = ticket.getPayload();
      const validIssuer = ['accounts.google.com', 'https://accounts.google.com'].includes(identity?.iss);
      if (!validIssuer || !identity?.email_verified || !identity.email || !identity.sub || identity.nonce !== nonce) {
        audit(db, { event: 'google_authentication_failed', req, details: { reason: 'invalid_identity' } });
        return res.redirect('/login.html?error=google_identity');
      }
      const email = identity.email.trim().toLowerCase();
      let user = db.prepare('SELECT * FROM users WHERE google_id = ?').get(identity.sub);
      if (!user) {
        const emailOwner = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
        if (emailOwner) {
          if (!emailOwner.email_verified || emailOwner.account_status !== 'approved' || !emailOwner.active) {
            audit(db, { targetId: emailOwner.id, event: 'google_account_link_blocked', req, details: { reason: 'account_unavailable' } });
            return res.redirect(`/${statusPage(emailOwner.account_status)}`);
          }
          const linkToken = randomBytes(32).toString('base64url');
          const stamp = nowFn().toISOString();
          db.transaction(() => {
            db.prepare('DELETE FROM google_link_intents WHERE google_id = ? OR expires_at <= ?').run(identity.sub, stamp);
            db.prepare(`INSERT INTO google_link_intents (intent_hash, user_id, google_id, provider_email, attempts, expires_at, created_at)
              VALUES (?, ?, ?, ?, 0, ?, ?)`)
              .run(hash(linkToken), emailOwner.id, identity.sub, email, new Date(nowFn().getTime() + 5 * 60 * 1000).toISOString(), stamp);
            audit(db, { targetId: emailOwner.id, event: 'google_account_link_challenge_created', req });
          })();
          appendCookie(res, cookieString(LINK_COOKIE, linkToken, { maxAge: 300, secure, sameSite: 'Strict' }));
          setCsrf(res);
          return res.redirect('/link-google.html');
        }
        const stamp = iso();
        const displayName = String(identity.name || email.split('@')[0]).slice(0, 100);
        const randomPasswordHash = await bcrypt.hash(randomBytes(64).toString('base64url'), 12);
        const inserted = db.prepare(`INSERT INTO users (email, display_name, full_name, password_hash, google_id, role, created_at, updated_at,
          account_status, email_verified, approved_at, terms_accepted_at) VALUES (?, ?, ?, ?, ?, 'support_agent', ?, ?, 'approved', 1, ?, ?)`)
          .run(email, displayName, displayName, randomPasswordHash, identity.sub, stamp, stamp, stamp, stamp);
        user = db.prepare('SELECT * FROM users WHERE id = ?').get(inserted.lastInsertRowid);
        audit(db, { targetId: user.id, event: 'registration_created', req, details: { authMethod: 'google' } });
        audit(db, { targetId: user.id, event: 'google_identity_verified', req });
        audit(db, { targetId: user.id, event: 'account_activated', req, details: { activationMethod: 'google_oidc' } });
        issueSession(user, req, res, { redirect: true });
        return;
      }
      audit(db, { actorId: user.id, targetId: user.id, event: 'google_authentication_succeeded', req });
      if (user.account_status !== 'approved' || !user.email_verified || !user.active) return res.redirect(`/${statusPage(user.account_status)}`);
      issueSession(user, req, res, { redirect: true });
    } catch {
      audit(db, { event: 'google_authentication_failed', req, details: { reason: 'provider_exchange_failed' } });
      res.redirect('/login.html?error=google_identity');
    }
  });

  router.get('/google/link-intent', (req, res) => {
    const token = cookie(req, LINK_COOKIE);
    const intent = token ? db.prepare(`SELECT i.*, u.email, u.account_status, u.email_verified, u.active
      FROM google_link_intents i JOIN users u ON u.id = i.user_id
      WHERE i.intent_hash = ? AND i.expires_at > ? AND i.attempts < ?`).get(hash(token), nowFn().toISOString(), MAX_OTP_ATTEMPTS) : null;
    if (!intent || intent.account_status !== 'approved' || !intent.email_verified || !intent.active) {
      appendCookie(res, `${LINK_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`);
      return res.status(401).json({ error: 'This Google linking request expired. Start again from sign in.' });
    }
    setCsrf(res);
    res.json({ email: intent.email, expiresInSeconds: Math.max(0, Math.floor((Date.parse(intent.expires_at) - nowFn().getTime()) / 1000)) });
  });

  router.post('/google/link', linkLimiter, csrfProtection, async (req, res, next) => {
    try {
      const rawToken = cookie(req, LINK_COOKIE);
      const intent = rawToken ? db.prepare(`SELECT i.*, u.email, u.password_hash, u.role, u.account_status, u.email_verified, u.active
        FROM google_link_intents i JOIN users u ON u.id = i.user_id
        WHERE i.intent_hash = ? AND i.expires_at > ? AND i.attempts < ?`)
        .get(hash(rawToken), nowFn().toISOString(), MAX_OTP_ATTEMPTS) : null;
      if (!intent) return res.status(401).json({ error: 'This Google linking request expired. Start again from sign in.' });
      if (intent.account_status !== 'approved' || !intent.email_verified || !intent.active) {
        db.prepare('DELETE FROM google_link_intents WHERE intent_hash = ?').run(intent.intent_hash);
        return res.status(403).json({ error: 'This account cannot link Google while its status is unavailable.' });
      }
      const currentPassword = req.body?.currentPassword;
      if (typeof currentPassword !== 'string' || !await bcrypt.compare(currentPassword, intent.password_hash)) {
        const stamp = nowFn().toISOString();
        db.transaction(() => {
          db.prepare('UPDATE google_link_intents SET attempts = attempts + 1 WHERE intent_hash = ?').run(intent.intent_hash);
          audit(db, { targetId: intent.user_id, event: 'google_account_link_failed', req, details: { reason: 'reauthentication_failed' } });
          db.prepare('DELETE FROM google_link_intents WHERE intent_hash = ? AND attempts >= ?').run(intent.intent_hash, MAX_OTP_ATTEMPTS);
        })();
        if (intent.attempts + 1 >= MAX_OTP_ATTEMPTS) appendCookie(res, `${LINK_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`);
        return res.status(401).json({ error: 'The password is incorrect. Check it and try again.' });
      }
      const result = db.transaction(() => {
        const currentUser = db.prepare(`SELECT * FROM users WHERE id = ? AND account_status = 'approved'
          AND email_verified = 1 AND active = 1`).get(intent.user_id);
        if (!currentUser) return { error: 'account' };
        const owner = db.prepare('SELECT id FROM users WHERE google_id = ?').get(intent.google_id);
        if (owner && owner.id !== currentUser.id) return { error: 'identity' };
        if (!owner) {
          const update = db.prepare('UPDATE users SET google_id = ?, updated_at = ? WHERE id = ? AND google_id IS NULL')
            .run(intent.google_id, nowFn().toISOString(), currentUser.id);
          if (update.changes !== 1) return { error: 'identity' };
        }
        db.prepare('DELETE FROM google_link_intents WHERE intent_hash = ?').run(intent.intent_hash);
        audit(db, { actorId: currentUser.id, targetId: currentUser.id, event: 'google_account_linked', req, details: { role: currentUser.role } });
        return { user: currentUser };
      })();
      if (result.error) {
        if (result.error === 'identity') {
          db.prepare('DELETE FROM google_link_intents WHERE intent_hash = ?').run(intent.intent_hash);
          audit(db, { targetId: intent.user_id, event: 'google_account_link_failed', req, details: { reason: 'provider_identity_conflict' } });
          appendCookie(res, `${LINK_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`);
          return res.status(409).json({ error: 'This Google account is already linked to another Daily Brew account.' });
        }
        return res.status(403).json({ error: 'This account can no longer link Google.' });
      }
      appendCookie(res, `${LINK_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`);
      issueSession(result.user, req, res);
    } catch (error) {
      if (String(error?.code || '').startsWith('SQLITE_CONSTRAINT')) {
        const pending = rawToken ? db.prepare('SELECT user_id FROM google_link_intents WHERE intent_hash = ?').get(hash(rawToken)) : null;
        if (pending) audit(db, { targetId: pending.user_id, event: 'google_account_link_failed', req, details: { reason: 'provider_identity_conflict' } });
        appendCookie(res, `${LINK_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`);
        return res.status(409).json({ error: 'This Google account is already linked to another Daily Brew account.' });
      }
      next(error);
    }
  });

  router.get('/users', authenticated, requireRole('admin'), (req, res) => {
    const status = typeof req.query.status === 'string' ? req.query.status : 'all';
    const allowed = ['all', 'pending_verification', 'pending_approval', 'approved', 'rejected', 'suspended'];
    if (!allowed.includes(status)) return res.status(400).json({ error: 'Invalid account status filter.' });
    const users = status === 'all'
      ? db.prepare('SELECT id, full_name, email, role, account_status, email_verified, created_at, approved_at FROM users ORDER BY created_at DESC LIMIT 500').all()
      : db.prepare('SELECT id, full_name, email, role, account_status, email_verified, created_at, approved_at FROM users WHERE account_status = ? ORDER BY created_at DESC LIMIT 500').all(status);
    res.json({ users });
  });

  mutation(router, 'post', '/users/:id/approve', authenticated, csrfProtection, ['admin'], async (req, res) => {
    const userId = Number(req.params.id);
    if (!Number.isSafeInteger(userId) || userId <= 0) return res.status(400).json({ error: 'Invalid user id.' });
    const target = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    if (!target) return res.status(404).json({ error: 'User not found.' });
    if (target.account_status !== 'pending_approval' || !target.email_verified) return res.status(409).json({ error: 'Only email-verified requests awaiting approval can be approved.' });
    const stamp = iso();
    db.transaction(() => {
      db.prepare("UPDATE users SET account_status = 'approved', active = 1, approved_at = ?, approved_by = ?, updated_at = ? WHERE id = ?")
        .run(stamp, req.user.id, stamp, userId);
      audit(db, { actorId: req.user.id, targetId: userId, event: 'user_approved', req });
    })();
    let notificationSent = false;
    try { await mailer.approved(target.email, target.full_name, `${appUrl}/login.html`); notificationSent = true; } catch { /* approval is committed even when SMTP is unavailable */ }
    res.json({ userId, accountStatus: 'approved', notificationSent });
  });

  mutation(router, 'post', '/users/:id/reject', authenticated, csrfProtection, ['admin'], async (req, res) => {
    const userId = Number(req.params.id);
    const target = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    if (!target) return res.status(404).json({ error: 'User not found.' });
    if (!['pending_approval', 'pending_verification'].includes(target.account_status)) return res.status(409).json({ error: 'Only pending registration requests can be rejected.' });
    const stamp = iso();
    db.transaction(() => {
      db.prepare("UPDATE users SET account_status = 'rejected', active = 0, updated_at = ? WHERE id = ?").run(stamp, userId);
      db.prepare('UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE user_id = ?').run(stamp, userId);
      audit(db, { actorId: req.user.id, targetId: userId, event: 'user_rejected', req });
    })();
    let notificationSent = false;
    try { await mailer.rejected(target.email, target.full_name); notificationSent = true; } catch { /* state change is durable */ }
    res.json({ userId, accountStatus: 'rejected', notificationSent });
  });

  mutation(router, 'post', '/users/:id/suspend', authenticated, csrfProtection, ['admin'], (req, res) => {
    const userId = Number(req.params.id);
    const target = db.prepare('SELECT id, account_status, role FROM users WHERE id = ?').get(userId);
    if (!target) return res.status(404).json({ error: 'User not found.' });
    if (target.role === 'admin' && db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND account_status = 'approved' AND active = 1").get().n <= 1) {
      return res.status(409).json({ error: 'The last active administrator cannot be suspended.' });
    }
    if (target.account_status !== 'approved') return res.status(409).json({ error: 'Only approved accounts can be suspended.' });
    const stamp = iso();
    db.transaction(() => {
      db.prepare("UPDATE users SET account_status = 'suspended', active = 0, updated_at = ? WHERE id = ?").run(stamp, userId);
      db.prepare('UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE user_id = ?').run(stamp, userId);
      audit(db, { actorId: req.user.id, targetId: userId, event: 'user_suspended', req });
    })();
    res.json({ userId, accountStatus: 'suspended' });
  });

  mutation(router, 'post', '/users/:id/reactivate', authenticated, csrfProtection, ['admin'], (req, res) => {
    const userId = Number(req.params.id);
    const target = db.prepare('SELECT id, account_status, email_verified FROM users WHERE id = ?').get(userId);
    if (!target) return res.status(404).json({ error: 'User not found.' });
    if (target.account_status !== 'suspended' || !target.email_verified) return res.status(409).json({ error: 'Only a verified suspended account can be reactivated.' });
    const stamp = iso();
    db.transaction(() => {
      db.prepare("UPDATE users SET account_status = 'approved', active = 1, updated_at = ? WHERE id = ?").run(stamp, userId);
      audit(db, { actorId: req.user.id, targetId: userId, event: 'user_reactivated', req });
    })();
    res.json({ userId, accountStatus: 'approved' });
  });

  return router;
}

function statusPage(status) {
  return ({ pending_verification: 'verify-email.html', pending_approval: 'pending-approval.html', rejected: 'account-rejected.html', suspended: 'account-suspended.html' })[status] || 'login.html';
}
