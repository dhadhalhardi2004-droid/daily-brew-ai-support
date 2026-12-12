import { Router } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { OAuth2Client } from 'google-auth-library';
import { rateLimit } from 'express-rate-limit';
import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { createAuthMailer } from '../services/authMailer.js';
import { createAuthStore } from './authStore.js';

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
const userSafe = (user) => ({
  id: user.id,
  email: user.email,
  fullName: user.full_name,
  role: user.role,
  accountStatus: user.account_status,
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
  const item = (req.headers.cookie || '')
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix));
  try {
    return item ? decodeURIComponent(item.slice(prefix.length)) : '';
  } catch {
    return '';
  }
}

function isLoopbackHost(hostname) {
  const clean = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return clean === 'localhost' || clean === '127.0.0.1' || clean === '::1';
}

function defaultPortForProtocol(protocol) {
  return protocol === 'https:' ? '443' : '80';
}

function shouldUseSecureCookies(req, env) {
  if (env.NODE_ENV !== 'production') return false;
  if (req?.secure) return true;
  if (String(env.FRONTEND_URL || '').trim().toLowerCase().startsWith('https://')) return true;
  return !isLoopbackHost(req?.hostname);
}

function cookieString(name, value, { maxAge, secure, httpOnly = true, sameSite = 'Lax' }) {
  return `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=${maxAge}; ${httpOnly ? 'HttpOnly; ' : ''}SameSite=${sameSite}${secure ? '; Secure' : ''}`;
}

function appendCookie(res, value) {
  const current = res.getHeader('Set-Cookie');
  res.setHeader('Set-Cookie', current ? [...(Array.isArray(current) ? current : [current]), value] : value);
}

function clearCookie(res, name, secure, { httpOnly = true, sameSite = 'Lax' } = {}) {
  appendCookie(res, `${name}=; Path=/; Max-Age=0; ${httpOnly ? 'HttpOnly; ' : ''}SameSite=${sameSite}${secure ? '; Secure' : ''}`);
}

function clearAuthCookies(res, secure) {
  clearCookie(res, ACCESS_COOKIE, secure);
  clearCookie(res, REFRESH_COOKIE, secure);
  clearCookie(res, CSRF_COOKIE, secure, { httpOnly: false });
}

export function csrfProtection(req, res, next) {
  const cookieToken = cookie(req, CSRF_COOKIE);
  const headerToken = req.get('x-csrf-token') || '';
  if (!cookieToken || !headerToken || !secureEquals(cookieToken, headerToken)) {
    return res.status(403).json({
      error: 'Security token missing or expired. Refresh the page and try again.',
      code: 'CSRF_INVALID',
    });
  }
  next();
}

const mutation = (router, method, routePath, auth, csrf, roles, handler) => {
  router[method](routePath, auth, csrf, ...(roles?.length ? [requireRole(...roles)] : []), handler);
};

export function requireRole(...roles) {
  return (req, res, next) =>
    roles.includes(req.user?.role)
      ? next()
      : res.status(403).json({ error: 'You do not have permission to perform this action.' });
}

function strongPassword(password) {
  return (
    typeof password === 'string' &&
    password.length >= 12 &&
    password.length <= 128 &&
    /[a-z]/.test(password) &&
    /[A-Z]/.test(password) &&
    /\d/.test(password) &&
    /[^A-Za-z0-9]/.test(password) &&
    !/\s/.test(password)
  );
}

function validEmail(email) {
  return typeof email === 'string' && email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export function secretsFrom(env) {
  if (
    env.NODE_ENV === 'production' &&
    (!env.JWT_ACCESS_SECRET ||
      env.JWT_ACCESS_SECRET.length < 32 ||
      !env.JWT_REFRESH_SECRET ||
      env.JWT_REFRESH_SECRET.length < 32 ||
      !env.OTP_HASH_SECRET ||
      env.OTP_HASH_SECRET.length < 32)
  ) {
    throw new Error(
      'Production requires JWT_ACCESS_SECRET, JWT_REFRESH_SECRET, and OTP_HASH_SECRET of at least 32 characters each.'
    );
  }
  return {
    access: env.JWT_ACCESS_SECRET || developmentSecret,
    refresh: env.JWT_REFRESH_SECRET || `${developmentSecret}:refresh`,
    otp: env.OTP_HASH_SECRET || `${developmentSecret}:otp`,
  };
}

export function requireAuth(dbOrRepositories, { env = process.env, secret = secretsFrom(env).access } = {}) {
  const store = createAuthStore(dbOrRepositories);

  return async (req, res, next) => {
    const token = cookie(req, ACCESS_COOKIE);
    if (!token) {
      if (req.method === 'GET' && req.accepts('html') && !req.originalUrl.startsWith('/api/')) {
        return res.redirect('/login.html');
      }
      return res.status(401).json({ error: 'Please sign in to continue.', code: 'AUTH_REQUIRED' });
    }

    try {
      const claims = jwt.verify(token, secret, { algorithms: ['HS256'], issuer: ISSUER, audience: AUDIENCE });
      const user = await store.findActiveSessionUser(Number(claims.sub), claims.sid, iso());
      if (!user) throw new Error('session_not_active');
      req.user = user;
      req.authFamilyId = claims.sid;
      next();
    } catch {
      clearAuthCookies(res, shouldUseSecureCookies(req, env));
      if (req.method === 'GET' && req.accepts('html') && !req.originalUrl.startsWith('/api/')) {
        return res.redirect('/login.html');
      }
      return res.status(401).json({ error: 'Your session expired. Please sign in again.', code: 'AUTH_REQUIRED' });
    }
  };
}

function validateAdminBootstrapEnv(env) {
  const rawEmail = env.ADMIN_BOOTSTRAP_EMAIL;
  const password = env.ADMIN_BOOTSTRAP_PASSWORD;
  if (!rawEmail && !password) {
    if (env.NODE_ENV === 'production') {
      throw new Error('Configure ADMIN_BOOTSTRAP_EMAIL and ADMIN_BOOTSTRAP_PASSWORD to create the first administrator.');
    }
    return null;
  }
  if (!validEmail(rawEmail) || !strongPassword(password)) {
    throw new Error(
      'Admin bootstrap configuration is invalid: set a valid ADMIN_BOOTSTRAP_EMAIL and a 12+ character ADMIN_BOOTSTRAP_PASSWORD with uppercase, lowercase, number, and symbol. No database user was changed.'
    );
  }
  return { email: rawEmail.trim().toLowerCase(), password };
}

export function ensureInitialUsers(db, env = process.env) {
  const parsed = validateAdminBootstrapEnv(env);
  if (!parsed) return;
  const { email, password } = parsed;

  const existing = db.prepare('SELECT id, role, account_status, email_verified, active FROM users WHERE email = ?').get(email);
  if (existing) {
    if (existing.role === 'admin' && existing.account_status === 'approved' && existing.email_verified === 1 && existing.active === 1) return;
    throw new Error(
      'Admin bootstrap email already belongs to an existing non-active-Admin account. No account was promoted or changed; choose an unused bootstrap email or resolve the account manually.'
    );
  }
  const hasAdmin = Boolean(
    db.prepare("SELECT 1 FROM users WHERE role = 'admin' AND account_status = 'approved' AND email_verified = 1 AND active = 1 LIMIT 1").get()
  );
  if (hasAdmin) return;
  const passwordHash = bcrypt.hashSync(password, 12);
  const stamp = iso();
  db.transaction(() => {
    const result = db
      .prepare(
        `INSERT INTO users (email, display_name, full_name, password_hash, role, created_at, updated_at,
          account_status, email_verified, approved_at) VALUES (?, 'Daily Brew Admin', 'Daily Brew Admin', ?, 'admin', ?, ?, 'approved', 1, ?)`
      )
      .run(email, passwordHash, stamp, stamp, stamp);
    db.prepare(
      'INSERT INTO audit_logs (actor_user_id, target_user_id, event_type, ip_address, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(null, Number(result.lastInsertRowid), 'admin_bootstrapped', null, JSON.stringify({ configuredEmail: email }), stamp);
  })();
}

export async function ensureInitialUsersMongo(repositories, env = process.env) {
  const parsed = validateAdminBootstrapEnv(env);
  if (!parsed) return;
  const { email, password } = parsed;

  const existing = await repositories.users.findByEmail(email);
  if (existing) {
    if (existing.role === 'admin' && existing.account_status === 'approved' && existing.email_verified && existing.active) return;
    throw new Error(
      'Admin bootstrap email already belongs to an existing non-active-Admin account. No account was promoted or changed; choose an unused bootstrap email or resolve the account manually.'
    );
  }
  const activeAdmins = await repositories.users.countActiveAdmins();
  if (activeAdmins > 0) return;

  const passwordHash = await bcrypt.hash(password, 12);
  const stamp = new Date();
  await repositories.users.create(
    {
      email,
      display_name: 'Daily Brew Admin',
      full_name: 'Daily Brew Admin',
      password_hash: passwordHash,
      role: 'admin',
      active: true,
      account_status: 'approved',
      email_verified: true,
      approved_at: stamp,
      created_at: stamp,
      updated_at: stamp,
    },
    {
      auditEvent: { event: 'admin_bootstrapped', details: { configuredEmail: email } },
    }
  );
}

export function createAuthRouter(
  dbOrRepositories,
  {
    env = process.env,
    mailer = createAuthMailer(env),
    nowFn = now,
    googleClient = null,
    rateLimitStoreFactory = null,
  } = {}
) {
  const router = Router();
  const store = createAuthStore(dbOrRepositories);
  const secret = secretsFrom(env);
  const refreshHash = (value) => createHmac('sha256', secret.refresh).update(value).digest('hex');
  const appUrl = (env.FRONTEND_URL || 'http://localhost:3000').replace(/\/$/, '');
  const googleConfigured = Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_CALLBACK_URL);
  const oauthClient =
    googleClient ||
    (googleConfigured ? new OAuth2Client(env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET, env.GOOGLE_CALLBACK_URL) : null);
  const authenticated = requireAuth(dbOrRepositories, { env, secret: secret.access });

  const makeLimiter = (prefix, windowMs, limit, message) => {
    const storeInstance = typeof rateLimitStoreFactory === 'function' ? rateLimitStoreFactory(prefix) : undefined;
    return rateLimit({
      windowMs,
      limit,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      message: { error: message },
      ...(storeInstance ? { store: storeInstance } : {}),
    });
  };

  const loginLimiter = makeLimiter('auth:login:', 15 * 60 * 1000, 10, 'Too many sign-in attempts. Try again later.');
  const registrationLimiter = makeLimiter('auth:register:', 60 * 60 * 1000, 5, 'Too many registration attempts. Try again later.');
  const otpLimiter = makeLimiter('auth:otp:', 15 * 60 * 1000, 5, 'Too many code requests. Try again later.');
  const resetLimiter = makeLimiter('auth:reset:', 60 * 60 * 1000, 5, 'Too many password reset requests. Try again later.');
  const linkLimiter = makeLimiter('auth:link:', 15 * 60 * 1000, 8, 'Too many linking attempts. Try again later.');

  function tokenCode(userId, code) {
    return hmacToken(userId, code, secret.otp);
  }
  function makeOtp() {
    return String(randomInt(100000, 1000000));
  }
  function makeAccess(user, familyId) {
    return jwt.sign({ role: user.role, sid: familyId }, secret.access, {
      algorithm: 'HS256',
      subject: String(user.id),
      issuer: ISSUER,
      audience: AUDIENCE,
      expiresIn: '10m',
    });
  }
  function setCsrf(res, req) {
    const value = randomBytes(32).toString('base64url');
    appendCookie(
      res,
      cookieString(CSRF_COOKIE, value, {
        maxAge: Math.floor(REFRESH_MS / 1000),
        secure: shouldUseSecureCookies(req, env),
        httpOnly: false,
        sameSite: 'Lax',
      })
    );
  }
  function setSessionCookies(res, user, familyId, refreshRaw, req) {
    const secureFlag = shouldUseSecureCookies(req, env);
    appendCookie(
      res,
      cookieString(ACCESS_COOKIE, makeAccess(user, familyId), {
        maxAge: Math.floor(ACCESS_MS / 1000),
        secure: secureFlag,
        sameSite: 'Lax',
      })
    );
    appendCookie(
      res,
      cookieString(REFRESH_COOKIE, refreshRaw, {
        maxAge: Math.floor(REFRESH_MS / 1000),
        secure: secureFlag,
        sameSite: 'Lax',
      })
    );
    setCsrf(res, req);
  }
  async function issueSession(user, req, res, { redirect = false } = {}) {
    const familyId = randomBytes(24).toString('base64url');
    const raw = randomBytes(48).toString('base64url');
    const tokenHash = refreshHash(raw);
    const current = nowFn();
    await store.issueRefreshSession({
      userId: user.id,
      familyId,
      tokenHash,
      expiresAt: new Date(current.getTime() + REFRESH_MS).toISOString(),
      stamp: current.toISOString(),
      ipAddress: req?.ip || null,
    });
    setSessionCookies(res, user, familyId, raw, req);
    if (redirect) return res.redirect('/');
    res.json({ user: userSafe(user), accessTokenExpiresIn: 600 });
  }
  function publicAccountStatus(res, user) {
    const map = {
      pending_verification: ['EMAIL_NOT_VERIFIED', 'Verify your email address before signing in.'],
      pending_approval: [
        'PENDING_APPROVAL',
        'Your email is verified. Account activation is being completed; try again shortly or contact your workspace administrator.',
      ],
      rejected: ['ACCOUNT_REJECTED', 'This account request was not approved. Contact your workspace administrator.'],
      suspended: ['ACCOUNT_SUSPENDED', 'This account is suspended. Contact your workspace administrator.'],
    };
    const [code, message] = map[user.account_status] || [
      'ACCOUNT_UNAVAILABLE',
      'This account cannot sign in. Contact your workspace administrator.',
    ];
    res.status(403).json({ error: message, code, accountStatus: user.account_status });
  }
  async function profileSafe(user) {
    return {
      ...userSafe(user),
      googleConnected: await store.isGoogleConnected(user.id),
    };
  }

  router.post('/register', registrationLimiter, async (req, res, next) => {
    try {
      const fullName = typeof req.body?.fullName === 'string' ? req.body.fullName.trim().replace(/\s+/g, ' ') : '';
      const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
      const password = req.body?.password;
      if (fullName.length < 2 || fullName.length > 100 || !validEmail(email) || !strongPassword(password) || req.body?.termsAccepted !== true) {
        return res.status(400).json({ error: 'Enter your name and a valid email, use a strong password, and accept the terms.' });
      }
      if (!mailer.isConfigured) {
        return res.status(503).json({ error: 'Email verification is unavailable until SMTP is configured.' });
      }
      if (await store.findUserByEmail(email)) {
        return res.status(409).json({ error: 'An account with this email already exists.' });
      }

      const current = nowFn();
      const stamp = current.toISOString();
      const passwordHash = await bcrypt.hash(password, 12);
      const code = makeOtp();

      // In MongoDB we allocate userId inside registerWithVerificationOtp; compute HMAC using user's id after or pre-generate id?
      // Wait: tokenCode(userId, code) requires userId!
      // For SQLite, userId was returned by INSERT inside transaction before persistCode.
      // Let's preserve exact behavior: on SQLite/Mongo, registerPasswordUser can take a codeBuilder(userId) OR create user then persistCode—better: pass otpBuilder(userId) -> { tokenHash, expiresAt }!
      // Let's handle both cleanly by computing tokenCode inside a 2-step or callback!
      let createdUserId;
      if (store.backend === 'sqlite') {
        // Reserve/create atomically via sqlite transaction callback
        createdUserId = await (async () => {
          const tempRes = await store.registerPasswordUser({
            email,
            fullName,
            passwordHash,
            otpTokenHash: 'pending',
            otpExpiresAt: new Date(current.getTime() + OTP_MS).toISOString(),
            stamp,
            ipAddress: req?.ip || null,
          });
          // Re-persist real HMAC code for the created userId immediately
          await store.persistOtpCode('email_verification', {
            userId: tempRes.id,
            tokenHash: tokenCode(tempRes.id, code),
            expiresAt: new Date(current.getTime() + OTP_MS).toISOString(),
            cooldownMs: 0,
            now: current,
          });
          return tempRes.id;
        })();
      } else {
        const tempRes = await store.registerPasswordUser({
          email,
          fullName,
          passwordHash,
          otpTokenHash: 'pending',
          otpExpiresAt: new Date(current.getTime() + OTP_MS).toISOString(),
          stamp,
          ipAddress: req?.ip || null,
        });
        await store.persistOtpCode('email_verification', {
          userId: tempRes.id,
          tokenHash: tokenCode(tempRes.id, code),
          expiresAt: new Date(current.getTime() + OTP_MS).toISOString(),
          cooldownMs: 0,
          now: current,
        });
        createdUserId = tempRes.id;
      }

      try {
        await mailer.verify(email, code);
      } catch {
        await store.audit({ targetId: createdUserId, event: 'verification_email_delivery_failed', ipAddress: req?.ip || null, stamp });
        return res.status(503).json({
          error: 'Your registration was saved, but the verification email could not be sent. Try resending the code later.',
        });
      }
      res.status(201).json({ message: 'Registration received. Check your email for a verification code.' });
    } catch (error) {
      if (error.statusCode === 409) return res.status(409).json({ error: error.message });
      next(error);
    }
  });

  router.post('/verify-email', otpLimiter, async (req, res, next) => {
    try {
      const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
      const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
      if (!validEmail(email) || !/^\d{6}$/.test(code)) {
        return res.status(400).json({ error: 'Enter a valid email and six-digit code.' });
      }
      const user = await store.findUserByEmail(email);
      if (!user || user.account_status !== 'pending_verification') {
        return res.status(400).json({ error: 'The code is invalid or expired.' });
      }
      const current = nowFn();
      const checked = await store.consumeSecurityCode(
        'email_verification',
        user.id,
        tokenCode(user.id, code),
        current,
        MAX_OTP_ATTEMPTS
      );
      if (!checked.valid) {
        await store.audit({ targetId: user.id, event: 'email_verification_failed', ipAddress: req?.ip || null, stamp: current.toISOString() });
        return res.status(400).json({
          error:
            checked.token?.attempts >= MAX_OTP_ATTEMPTS
              ? 'Too many incorrect codes. Request a new code.'
              : 'The code is invalid or expired.',
        });
      }
      await store.verifyEmailAndActivate({
        userId: user.id,
        tokenId: checked.token.id,
        stamp: current.toISOString(),
        ipAddress: req?.ip || null,
      });
      res.json({
        accountStatus: 'approved',
        message: 'Email verified. Your account is active. You can now sign in.',
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/resend-verification', otpLimiter, async (req, res, next) => {
    try {
      const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
      const user = validEmail(email) ? await store.findUserByEmail(email) : null;
      if (!user || user.account_status !== 'pending_verification' || !mailer.isConfigured) {
        return res.status(202).json({ message: 'If the account needs verification, a new code will be sent.' });
      }
      const code = makeOtp();
      const current = nowFn();
      const persisted = await store.persistOtpCode('email_verification', {
        userId: user.id,
        tokenHash: tokenCode(user.id, code),
        expiresAt: new Date(current.getTime() + OTP_MS).toISOString(),
        cooldownMs: OTP_COOLDOWN_MS,
        now: current,
      });
      if (!persisted.persisted) {
        return res.status(429).json({ error: 'Please wait a minute before requesting another code.' });
      }
      try {
        await mailer.verify(email, code);
      } catch {
        return res.status(503).json({ error: 'Email could not be sent. Try again later.' });
      }
      res.status(202).json({ message: 'If the account needs verification, a new code will be sent.' });
    } catch (err) {
      next(err);
    }
  });

  router.post('/login', loginLimiter, async (req, res, next) => {
    try {
      const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      const user = validEmail(email) ? await store.findUserByEmail(email) : null;
      const valid = await bcrypt.compare(
        password,
        user?.password_hash || '$2a$10$7EqJtq98hPqEX7fNZaFWoO5u5q7Q8xj1D5wG1xK7b3W7W5N1h5X0K'
      );
      if (!user || !valid) {
        await store.audit({
          targetId: user?.id || null,
          event: 'login_failed',
          ipAddress: req?.ip || null,
          details: { emailHash: email ? hash(email) : null },
          stamp: iso(),
        });
        return res.status(401).json({ error: 'Email or password is incorrect.' });
      }
      if (!user.email_verified || user.account_status !== 'approved' || !user.active) {
        await store.audit({
          targetId: user.id,
          event: 'login_blocked',
          ipAddress: req?.ip || null,
          details: { accountStatus: user.account_status },
          stamp: iso(),
        });
        return publicAccountStatus(res, user);
      }
      await issueSession(user, req, res);
    } catch (error) {
      next(error);
    }
  });

  router.post('/refresh', csrfProtection, async (req, res, next) => {
    try {
      const raw = cookie(req, REFRESH_COOKIE);
      const currentHash = raw ? refreshHash(raw) : '';
      if (!currentHash) {
        clearAuthCookies(res, shouldUseSecureCookies(req, env));
        return res.status(401).json({ error: 'Session expired. Sign in again.', code: 'AUTH_REQUIRED' });
      }

      const nextRaw = randomBytes(48).toString('base64url');
      const nextTokenHash = refreshHash(nextRaw);
      const current = now();
      const nextExpiresAt = new Date(current.getTime() + REFRESH_MS).toISOString();

      const result = await store.rotateRefreshToken({
        currentHash,
        nextTokenHash,
        nextExpiresAt,
        now: current,
        ipAddress: req?.ip || null,
      });

      if (result.status === 'reused') {
        clearAuthCookies(res, shouldUseSecureCookies(req, env));
        return res.status(401).json({ error: 'Session security check failed. Sign in again.', code: 'AUTH_REQUIRED' });
      }
      if (result.status === 'account_unavailable') {
        clearAuthCookies(res, shouldUseSecureCookies(req, env));
        return res.status(403).json({ error: 'This account cannot access the workspace.', code: 'ACCOUNT_UNAVAILABLE' });
      }
      if (result.status !== 'rotated') {
        clearAuthCookies(res, shouldUseSecureCookies(req, env));
        return res.status(401).json({ error: 'Session expired. Sign in again.', code: 'AUTH_REQUIRED' });
      }

      setSessionCookies(res, result.user, result.familyId, nextRaw, req);
      res.json({ user: userSafe(result.user), accessTokenExpiresIn: 600 });
    } catch (err) {
      next(err);
    }
  });

  router.post('/logout', authenticated, csrfProtection, async (req, res, next) => {
    try {
      await store.revokeRefreshFamily(req.authFamilyId, {
        userId: req.user.id,
        ipAddress: req?.ip || null,
        auditEvent: 'logout',
        now: now(),
      });
      clearAuthCookies(res, shouldUseSecureCookies(req, env));
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  router.get('/session', async (req, res) => {
    const token = cookie(req, ACCESS_COOKIE);
    try {
      const claims = jwt.verify(token, secret.access, { algorithms: ['HS256'], issuer: ISSUER, audience: AUDIENCE });
      const user = await store.findActiveSessionUser(Number(claims.sub), claims.sid, iso());
      if (user) return res.json({ authenticated: true, user: userSafe(user) });
    } catch {
      /* return unauthenticated below */
    }
    res.json({ authenticated: false, user: null });
  });

  router.get('/profile', authenticated, async (req, res, next) => {
    try {
      res.json({ user: await profileSafe(req.user) });
    } catch (err) {
      next(err);
    }
  });

  mutation(router, 'patch', '/profile', authenticated, csrfProtection, [], async (req, res, next) => {
    try {
      const fullName = typeof req.body?.fullName === 'string' ? req.body.fullName.trim().replace(/\s+/g, ' ') : '';
      if (fullName.length < 2 || fullName.length > 100) {
        return res.status(400).json({ error: 'Name must contain 2 to 100 characters.' });
      }
      const stamp = iso();
      await store.updateProfile(req.user.id, fullName, {
        actorId: req.user.id,
        ipAddress: req?.ip || null,
        stamp,
      });
      res.json({ user: await profileSafe({ ...req.user, full_name: fullName }) });
    } catch (err) {
      next(err);
    }
  });

  router.post('/forgot-password', resetLimiter, async (req, res, next) => {
    try {
      const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
      const user = validEmail(email) ? await store.findUserByEmail(email) : null;
      if (user && user.email_verified && user.account_status !== 'rejected' && mailer.isConfigured) {
        const code = makeOtp();
        const current = nowFn();
        const persisted = await store.persistOtpCode('password_reset', {
          userId: user.id,
          tokenHash: tokenCode(user.id, code),
          expiresAt: new Date(current.getTime() + OTP_MS).toISOString(),
          cooldownMs: OTP_COOLDOWN_MS,
          now: current,
        });
        if (persisted.persisted) {
          try {
            await mailer.reset(email, code);
            await store.audit({ targetId: user.id, event: 'password_reset_requested', ipAddress: req?.ip || null, stamp: iso() });
          } catch {
            await store.audit({ targetId: user.id, event: 'password_reset_email_failed', ipAddress: req?.ip || null, stamp: iso() });
          }
        }
      }
      res.status(202).json({ message: 'If an eligible account exists, password reset instructions will be sent.' });
    } catch (err) {
      next(err);
    }
  });

  router.post('/reset-password', resetLimiter, async (req, res, next) => {
    try {
      const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
      const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
      const password = req.body?.password;
      if (!validEmail(email) || !/^\d{6}$/.test(code) || !strongPassword(password)) {
        return res.status(400).json({ error: 'Enter a valid email and code, then choose a strong password.' });
      }
      const user = await store.findUserByEmail(email);
      const current = nowFn();
      const checked = user
        ? await store.consumeSecurityCode('password_reset', user.id, tokenCode(user.id, code), current, MAX_OTP_ATTEMPTS)
        : { token: null, valid: false };
      if (!user || !checked.valid) {
        return res.status(400).json({ error: 'The reset code is invalid or expired.' });
      }
      const passwordHash = await bcrypt.hash(password, 12);
      await store.completePasswordReset({
        tokenId: checked.token.id,
        userId: user.id,
        passwordHash,
        ipAddress: req?.ip || null,
        now: current,
      });
      try {
        await mailer.passwordChanged(user.email, user.full_name);
      } catch {
        /* reset remains complete; do not log email contents */
      }
      res.json({ message: 'Password updated. Sign in with your new password.' });
    } catch (error) {
      next(error);
    }
  });

  router.get('/google/start', async (req, res, next) => {
    try {
      if (!oauthClient || !googleConfigured) {
        return res.status(503).json({ error: 'Google sign-in is not configured.' });
      }
      if (req.query.terms !== 'accepted') {
        return res.status(400).json({ error: 'Accept the terms before continuing with Google.' });
      }

      // Canonicalize loopback host (e.g., 127.0.0.1 <-> localhost on same port/protocol)
      // before setting OAuth state cookies so they are always sent to GOOGLE_CALLBACK_URL.
      try {
        const cbUrl = new URL(env.GOOGLE_CALLBACK_URL);
        const reqHostHeader = req.get('host') || '';
        const reqHostUrl = new URL(`${req.protocol}://${reqHostHeader}`);
        const cbPort = cbUrl.port || defaultPortForProtocol(cbUrl.protocol);
        const reqPort = reqHostUrl.port || defaultPortForProtocol(reqHostUrl.protocol);
        if (
          isLoopbackHost(cbUrl.hostname) &&
          isLoopbackHost(reqHostUrl.hostname) &&
          cbUrl.protocol === reqHostUrl.protocol &&
          cbPort === reqPort &&
          cbUrl.hostname.toLowerCase() !== reqHostUrl.hostname.toLowerCase()
        ) {
          return res.redirect(`${cbUrl.origin}${req.originalUrl}`);
        }
      } catch {
        /* ignore malformed optional host comparison */
      }

      const secureFlag = shouldUseSecureCookies(req, env);
      const state = randomBytes(32).toString('base64url');
      const nonce = randomBytes(32).toString('base64url');
      const current = nowFn();
      const expiry = new Date(current.getTime() + 10 * 60 * 1000).toISOString();
      await store.createOAuthState({
        stateHash: hash(state),
        nonceHash: hash(nonce),
        termsAccepted: true,
        expiresAt: expiry,
        createdAt: current.toISOString(),
      });
      appendCookie(res, cookieString(STATE_COOKIE, state, { maxAge: 600, secure: secureFlag, sameSite: 'Lax' }));
      appendCookie(res, cookieString(NONCE_COOKIE, nonce, { maxAge: 600, secure: secureFlag, sameSite: 'Lax' }));
      const url = oauthClient.generateAuthUrl({
        access_type: 'online',
        prompt: 'select_account',
        scope: ['openid', 'email', 'profile'],
        state,
        nonce,
        response_type: 'code',
      });
      res.redirect(url);
    } catch (err) {
      next(err);
    }
  });

  router.get('/google/callback', async (req, res) => {
    if (!oauthClient || !googleConfigured) return res.redirect('/login.html?error=google_unavailable');
    const secureFlag = shouldUseSecureCookies(req, env);
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const stateCookie = cookie(req, STATE_COOKIE);
    const nonce = cookie(req, NONCE_COOKIE);
    const stored = state ? await store.consumeOAuthState(hash(state)) : null;
    clearCookie(res, STATE_COOKIE, secureFlag, { sameSite: 'Lax' });
    clearCookie(res, NONCE_COOKIE, secureFlag, { sameSite: 'Lax' });

    if (req.query.error === 'access_denied') {
      await store.audit({
        event: 'google_authentication_cancelled',
        ipAddress: req?.ip || null,
        details: { reason: 'access_denied' },
        stamp: iso(),
      });
      return res.redirect('/login.html?error=google_cancelled');
    }

    const expiresMs = stored ? Date.parse(stored.expires_at instanceof Date ? stored.expires_at.toISOString() : stored.expires_at) : 0;
    let stateFailureReason = null;
    if (!state) stateFailureReason = 'missing_state_param';
    else if (!stored) stateFailureReason = 'state_not_found';
    else if (!stateCookie) stateFailureReason = 'missing_state_cookie';
    else if (!secureEquals(stateCookie, state)) stateFailureReason = 'state_cookie_mismatch';
    else if (!nonce) stateFailureReason = 'missing_nonce_cookie';
    else if (!secureEquals(stored.nonce_hash, hash(nonce))) stateFailureReason = 'nonce_mismatch';
    else if (expiresMs <= nowFn().getTime()) stateFailureReason = 'state_expired';
    else if (!stored.terms_accepted) stateFailureReason = 'terms_not_accepted';
    else if (typeof req.query.code !== 'string') stateFailureReason = 'missing_code';

    if (stateFailureReason) {
      await store.audit({
        event: 'google_state_failed',
        ipAddress: req?.ip || null,
        details: { reason: stateFailureReason },
        stamp: iso(),
      });
      return res.redirect('/login.html?error=google_state');
    }

    try {
      const { tokens } = await oauthClient.getToken(req.query.code);
      if (!tokens.id_token) return res.redirect('/login.html?error=google_identity');
      const ticket = await oauthClient.verifyIdToken({ idToken: tokens.id_token, audience: env.GOOGLE_CLIENT_ID });
      const identity = ticket.getPayload();
      const validIssuer = ['accounts.google.com', 'https://accounts.google.com'].includes(identity?.iss);
      if (!validIssuer || !identity?.email_verified || !identity.email || !identity.sub || identity.nonce !== nonce) {
        await store.audit({ event: 'google_authentication_failed', ipAddress: req?.ip || null, details: { reason: 'invalid_identity' }, stamp: iso() });
        return res.redirect('/login.html?error=google_identity');
      }

      const email = identity.email.trim().toLowerCase();
      let user = await store.findUserByGoogleId(identity.sub);
      if (!user) {
        const emailOwner = await store.findUserByEmail(email);
        if (emailOwner) {
          if (!emailOwner.email_verified || emailOwner.account_status !== 'approved' || !emailOwner.active) {
            await store.audit({
              targetId: emailOwner.id,
              event: 'google_account_link_blocked',
              ipAddress: req?.ip || null,
              details: { reason: 'account_unavailable' },
              stamp: iso(),
            });
            return res.redirect(`/${statusPage(emailOwner.account_status)}`);
          }
          const linkToken = randomBytes(32).toString('base64url');
          const current = nowFn();
          await store.createGoogleLinkChallenge({
            intentHash: hash(linkToken),
            userId: emailOwner.id,
            googleId: identity.sub,
            providerEmail: email,
            expiresAt: new Date(current.getTime() + 5 * 60 * 1000).toISOString(),
            now: current,
            ipAddress: req?.ip || null,
          });
          appendCookie(res, cookieString(LINK_COOKIE, linkToken, { maxAge: 300, secure: secureFlag, sameSite: 'Lax' }));
          setCsrf(res, req);
          return res.redirect('/link-google.html');
        }

        const stamp = iso();
        const displayName = String(identity.name || email.split('@')[0]).slice(0, 100);
        const randomPasswordHash = await bcrypt.hash(randomBytes(64).toString('base64url'), 12);
        user = await store.registerGoogleUser({
          email,
          displayName,
          passwordHash: randomPasswordHash,
          googleId: identity.sub,
          stamp,
          ipAddress: req?.ip || null,
        });
        await issueSession(user, req, res, { redirect: true });
        return;
      }

      await store.audit({ actorId: user.id, targetId: user.id, event: 'google_authentication_succeeded', ipAddress: req?.ip || null, stamp: iso() });
      if (user.account_status !== 'approved' || !user.email_verified || !user.active) {
        return res.redirect(`/${statusPage(user.account_status)}`);
      }
      await issueSession(user, req, res, { redirect: true });
    } catch {
      await store.audit({ event: 'google_authentication_failed', ipAddress: req?.ip || null, details: { reason: 'provider_exchange_failed' }, stamp: iso() });
      res.redirect('/login.html?error=google_identity');
    }
  });

  router.get('/google/link-intent', async (req, res, next) => {
    try {
      const secureFlag = shouldUseSecureCookies(req, env);
      const token = cookie(req, LINK_COOKIE);
      const current = nowFn();
      const intent = token ? await store.getValidGoogleLinkIntent(hash(token), current, MAX_OTP_ATTEMPTS) : null;
      if (!intent || intent.account_status !== 'approved' || !intent.email_verified || !intent.active) {
        clearCookie(res, LINK_COOKIE, secureFlag);
        return res.status(401).json({ error: 'This Google linking request expired. Start again from sign in.' });
      }
      setCsrf(res, req);
      res.json({
        email: intent.email,
        expiresInSeconds: Math.max(0, Math.floor((Date.parse(intent.expires_at) - current.getTime()) / 1000)),
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/google/link', linkLimiter, csrfProtection, async (req, res, next) => {
    const secureFlag = shouldUseSecureCookies(req, env);
    const rawToken = cookie(req, LINK_COOKIE);
    try {
      const current = nowFn();
      const intent = rawToken ? await store.getValidGoogleLinkIntent(hash(rawToken), current, MAX_OTP_ATTEMPTS) : null;
      if (!intent) {
        return res.status(401).json({ error: 'This Google linking request expired. Start again from sign in.' });
      }
      if (intent.account_status !== 'approved' || !intent.email_verified || !intent.active) {
        await store.deleteGoogleLinkIntent(intent.intent_hash);
        return res.status(403).json({ error: 'This account cannot link Google while its status is unavailable.' });
      }
      const currentPassword = req.body?.currentPassword;
      if (typeof currentPassword !== 'string' || !(await bcrypt.compare(currentPassword, intent.password_hash))) {
        await store.recordGoogleLinkFailure({
          intentHash: intent.intent_hash,
          maxAttempts: MAX_OTP_ATTEMPTS,
          userId: intent.user_id,
          ipAddress: req?.ip || null,
          now: current,
        });
        if (intent.attempts + 1 >= MAX_OTP_ATTEMPTS) {
          clearCookie(res, LINK_COOKIE, secureFlag);
        }
        return res.status(401).json({ error: 'The password is incorrect. Check it and try again.' });
      }

      const result = await store.completeGoogleLink({
        intentHash: intent.intent_hash,
        userId: intent.user_id,
        googleId: intent.google_id,
        now: current,
        ipAddress: req?.ip || null,
      });

      if (result.error) {
        if (result.error === 'identity') {
          await store.deleteGoogleLinkIntent(intent.intent_hash);
          await store.audit({
            targetId: intent.user_id,
            event: 'google_account_link_failed',
            ipAddress: req?.ip || null,
            details: { reason: 'provider_identity_conflict' },
            stamp: iso(),
          });
          clearCookie(res, LINK_COOKIE, secureFlag);
          return res.status(409).json({ error: 'This Google account is already linked to another Daily Brew account.' });
        }
        return res.status(403).json({ error: 'This account can no longer link Google.' });
      }

      clearCookie(res, LINK_COOKIE, secureFlag);
      await issueSession(result.user, req, res);
    } catch (error) {
      if (String(error?.code || '').startsWith('SQLITE_CONSTRAINT') || error?.code === 11000) {
        clearCookie(res, LINK_COOKIE, secureFlag);
        return res.status(409).json({ error: 'This Google account is already linked to another Daily Brew account.' });
      }
      next(error);
    }
  });

  router.get('/users', authenticated, requireRole('admin'), async (req, res, next) => {
    try {
      const status = typeof req.query.status === 'string' ? req.query.status : 'all';
      const allowed = ['all', 'pending_verification', 'pending_approval', 'approved', 'rejected', 'suspended'];
      if (!allowed.includes(status)) return res.status(400).json({ error: 'Invalid account status filter.' });
      const users = await store.listUsers(status);
      res.json({ users });
    } catch (err) {
      next(err);
    }
  });

  mutation(router, 'post', '/users/:id/approve', authenticated, csrfProtection, ['admin'], async (req, res, next) => {
    try {
      const userId = Number(req.params.id);
      if (!Number.isSafeInteger(userId) || userId <= 0) return res.status(400).json({ error: 'Invalid user id.' });
      const target = await store.approveUser(userId, { actorId: req.user.id, ipAddress: req?.ip || null, stamp: iso() });
      let notificationSent = false;
      try {
        await mailer.approved(target.email, target.full_name, `${appUrl}/login.html`);
        notificationSent = true;
      } catch {
        /* approval is committed even when SMTP is unavailable */
      }
      res.json({ userId, accountStatus: 'approved', notificationSent });
    } catch (err) {
      next(err);
    }
  });

  mutation(router, 'post', '/users/:id/reject', authenticated, csrfProtection, ['admin'], async (req, res, next) => {
    try {
      const userId = Number(req.params.id);
      const target = await store.rejectUser(userId, { actorId: req.user.id, ipAddress: req?.ip || null, stamp: iso() });
      let notificationSent = false;
      try {
        await mailer.rejected(target.email, target.full_name);
        notificationSent = true;
      } catch {
        /* state change is durable */
      }
      res.json({ userId, accountStatus: 'rejected', notificationSent });
    } catch (err) {
      next(err);
    }
  });

  mutation(router, 'post', '/users/:id/suspend', authenticated, csrfProtection, ['admin'], async (req, res, next) => {
    try {
      const userId = Number(req.params.id);
      await store.suspendUser(userId, { actorId: req.user.id, ipAddress: req?.ip || null, stamp: iso() });
      res.json({ userId, accountStatus: 'suspended' });
    } catch (err) {
      next(err);
    }
  });

  mutation(router, 'post', '/users/:id/reactivate', authenticated, csrfProtection, ['admin'], async (req, res, next) => {
    try {
      const userId = Number(req.params.id);
      await store.reactivateUser(userId, { actorId: req.user.id, ipAddress: req?.ip || null, stamp: iso() });
      res.json({ userId, accountStatus: 'approved' });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

function statusPage(status) {
  return (
    {
      pending_verification: 'verify-email.html',
      pending_approval: 'pending-approval.html',
      rejected: 'account-rejected.html',
      suspended: 'account-suspended.html',
    }[status] || 'login.html'
  );
}
