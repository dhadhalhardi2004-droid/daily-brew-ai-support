import { timingSafeEqual } from 'node:crypto';

function secureEquals(left, right) {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  return a.length === b.length && timingSafeEqual(a, b);
}

function isRepositoriesBundle(candidate) {
  return Boolean(candidate && typeof candidate === 'object' && candidate.users && candidate.authTokens && candidate.auditLogs);
}

function toMs(val) {
  if (val instanceof Date) return val.getTime();
  return Date.parse(String(val));
}

function createSqliteAuthStore(db) {
  function auditSync({ actorId = null, targetId = null, event, ipAddress = null, details = {}, stamp }) {
    db.prepare(
      'INSERT INTO audit_logs (actor_user_id, target_user_id, event_type, ip_address, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(actorId, targetId, event, ipAddress, JSON.stringify(details || {}), stamp);
  }

  return {
    backend: 'sqlite',

    async findActiveSessionUser(userId, familyId, nowIso) {
      return (
        db
          .prepare(
            `SELECT u.id, u.email, u.display_name, u.full_name, u.role, u.account_status, u.email_verified, u.active
             FROM users u WHERE u.id = ? AND u.account_status = 'approved' AND u.email_verified = 1 AND u.active = 1
               AND EXISTS (SELECT 1 FROM refresh_tokens r WHERE r.family_id = ? AND r.user_id = u.id
                 AND r.used_at IS NULL AND r.revoked_at IS NULL AND r.expires_at > ?)`
          )
          .get(Number(userId), familyId, nowIso) || null
      );
    },

    async findUserById(userId) {
      return db.prepare('SELECT * FROM users WHERE id = ?').get(Number(userId)) || null;
    },

    async findUserByEmail(email) {
      return db.prepare('SELECT * FROM users WHERE email = ?').get(String(email || '').trim().toLowerCase()) || null;
    },

    async findUserByGoogleId(googleId) {
      return googleId ? db.prepare('SELECT * FROM users WHERE google_id = ?').get(googleId) || null : null;
    },

    async isGoogleConnected(userId) {
      return Boolean(
        db.prepare('SELECT 1 AS connected FROM users WHERE id = ? AND google_id IS NOT NULL').get(Number(userId))?.connected
      );
    },

    async listUsers(status = 'all') {
      return status === 'all'
        ? db
            .prepare(
              'SELECT id, full_name, email, role, account_status, email_verified, created_at, approved_at FROM users ORDER BY created_at DESC LIMIT 500'
            )
            .all()
        : db
            .prepare(
              'SELECT id, full_name, email, role, account_status, email_verified, created_at, approved_at FROM users WHERE account_status = ? ORDER BY created_at DESC LIMIT 500'
            )
            .all(status);
    },

    async registerPasswordUser({ email, fullName, passwordHash, otpTokenHash, otpExpiresAt, stamp, ipAddress }) {
      try {
        const userId = db.transaction(() => {
          const res = db
            .prepare(
              `INSERT INTO users (email, display_name, full_name, password_hash, role, created_at, updated_at,
                account_status, email_verified, terms_accepted_at) VALUES (?, ?, ?, ?, 'support_agent', ?, ?, 'pending_verification', 0, ?)`
            )
            .run(email, fullName, fullName, passwordHash, stamp, stamp, stamp);
          const id = Number(res.lastInsertRowid);
          db.prepare('UPDATE email_verification_tokens SET consumed_at = ? WHERE user_id = ? AND consumed_at IS NULL').run(stamp, id);
          db.prepare('INSERT INTO email_verification_tokens (user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?)').run(
            id,
            otpTokenHash,
            otpExpiresAt,
            stamp
          );
          auditSync({ targetId: id, event: 'registration_created', ipAddress, details: { authMethod: 'password' }, stamp });
          return id;
        })();
        return { id: userId, email };
      } catch (err) {
        if (err?.code === 'SQLITE_CONSTRAINT_UNIQUE') {
          throw Object.assign(new Error('An account with this email already exists.'), { statusCode: 409 });
        }
        throw err;
      }
    },

    async verifyEmailAndActivate({ userId, tokenId, stamp, ipAddress }) {
      db.transaction(() => {
        db.prepare('UPDATE email_verification_tokens SET consumed_at = ? WHERE id = ?').run(stamp, tokenId);
        db.prepare(
          "UPDATE users SET account_status = 'approved', email_verified = 1, active = 1, approved_at = ?, approved_by = NULL, updated_at = ? WHERE id = ?"
        ).run(stamp, stamp, userId);
        auditSync({ targetId: userId, event: 'email_verified', ipAddress, stamp });
        auditSync({ targetId: userId, event: 'account_activated', ipAddress, details: { activationMethod: 'email_verification' }, stamp });
      })();
    },

    async registerGoogleUser({ email, displayName, passwordHash, googleId, stamp, ipAddress }) {
      const inserted = db.prepare(
        `INSERT INTO users (email, display_name, full_name, password_hash, google_id, role, created_at, updated_at,
          account_status, email_verified, approved_at, terms_accepted_at) VALUES (?, ?, ?, ?, ?, 'support_agent', ?, ?, 'approved', 1, ?, ?)`
      ).run(email, displayName, displayName, passwordHash, googleId, stamp, stamp, stamp, stamp);
      const user = db.prepare('SELECT * FROM users WHERE id = ?').get(inserted.lastInsertRowid);
      auditSync({ targetId: user.id, event: 'registration_created', ipAddress, details: { authMethod: 'google' }, stamp });
      auditSync({ targetId: user.id, event: 'google_identity_verified', ipAddress, stamp });
      auditSync({ targetId: user.id, event: 'account_activated', ipAddress, details: { activationMethod: 'google_oidc' }, stamp });
      return user;
    },

    async issueRefreshSession({ userId, familyId, tokenHash, expiresAt, stamp, ipAddress }) {
      db.prepare(
        'INSERT INTO refresh_tokens (token_hash, user_id, family_id, parent_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(tokenHash, userId, familyId, null, expiresAt, stamp);
      auditSync({ actorId: userId, targetId: userId, event: 'login_succeeded', ipAddress, stamp });
    },

    async rotateRefreshToken({ currentHash, nextTokenHash, nextExpiresAt, now, ipAddress }) {
      const stamp = now.toISOString();
      const row = db.prepare('SELECT * FROM refresh_tokens WHERE token_hash = ?').get(currentHash);
      if (!row) return { status: 'missing' };
      if (row.used_at || row.revoked_at) {
        db.transaction(() => {
          db.prepare('UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE family_id = ?').run(stamp, row.family_id);
          auditSync({ actorId: row.user_id, targetId: row.user_id, event: 'refresh_token_reuse_detected', ipAddress, stamp });
        })();
        return { status: 'reused', userId: row.user_id, familyId: row.family_id };
      }
      if (toMs(row.expires_at) <= now.getTime()) return { status: 'expired' };
      const user = db
        .prepare("SELECT * FROM users WHERE id = ? AND account_status = 'approved' AND email_verified = 1 AND active = 1")
        .get(row.user_id);
      if (!user) {
        db.prepare('UPDATE refresh_tokens SET revoked_at = ? WHERE family_id = ?').run(stamp, row.family_id);
        return { status: 'account_unavailable' };
      }
      const rotated = db.transaction(() => {
        const update = db
          .prepare('UPDATE refresh_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND revoked_at IS NULL')
          .run(stamp, currentHash);
        if (update.changes !== 1) return false;
        db.prepare(
          'INSERT INTO refresh_tokens (token_hash, user_id, family_id, parent_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)'
        ).run(nextTokenHash, user.id, row.family_id, currentHash, nextExpiresAt, stamp);
        db.prepare('UPDATE refresh_tokens SET replaced_by_hash = ? WHERE token_hash = ?').run(nextTokenHash, currentHash);
        auditSync({ actorId: user.id, targetId: user.id, event: 'refresh_rotated', ipAddress, stamp });
        return true;
      })();
      if (!rotated) return { status: 'conflict' };
      return { status: 'rotated', user, familyId: row.family_id };
    },

    async revokeRefreshFamily(familyId, { userId, ipAddress, auditEvent, now }) {
      const stamp = now.toISOString();
      db.prepare('UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE family_id = ?').run(stamp, familyId);
      if (auditEvent) auditSync({ actorId: userId, targetId: userId, event: auditEvent, ipAddress, stamp });
    },

    async persistOtpCode(kind, { userId, tokenHash, expiresAt, cooldownMs, now }) {
      const table = kind === 'email_verification' ? 'email_verification_tokens' : 'password_reset_tokens';
      const prior = db.prepare(`SELECT created_at FROM ${table} WHERE user_id = ? ORDER BY created_at DESC LIMIT 1`).get(userId);
      if (prior && now.getTime() - new Date(prior.created_at).getTime() < cooldownMs) {
        return { persisted: false };
      }
      const stamp = now.toISOString();
      db.transaction(() => {
        db.prepare(`UPDATE ${table} SET consumed_at = ? WHERE user_id = ? AND consumed_at IS NULL`).run(stamp, userId);
        db.prepare(`INSERT INTO ${table} (user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?)`).run(
          userId,
          tokenHash,
          expiresAt,
          stamp
        );
      })();
      return { persisted: true };
    },

    async consumeSecurityCode(kind, userId, expectedHash, now, maxAttempts) {
      const table = kind === 'email_verification' ? 'email_verification_tokens' : 'password_reset_tokens';
      const token = db.prepare(`SELECT * FROM ${table} WHERE user_id = ? AND consumed_at IS NULL ORDER BY created_at DESC LIMIT 1`).get(userId);
      if (!token || token.attempts >= maxAttempts || toMs(token.expires_at) <= now.getTime()) {
        return { token, valid: false };
      }
      const valid = secureEquals(token.token_hash, expectedHash);
      if (!valid) {
        db.prepare(`UPDATE ${table} SET attempts = attempts + 1 WHERE id = ?`).run(token.id);
      }
      return { token, valid };
    },

    async completePasswordReset({ tokenId, userId, passwordHash, ipAddress, now }) {
      const stamp = now.toISOString();
      db.transaction(() => {
        db.prepare('UPDATE password_reset_tokens SET consumed_at = ? WHERE id = ?').run(stamp, tokenId);
        db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(passwordHash, stamp, userId);
        db.prepare('UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE user_id = ?').run(stamp, userId);
        db.prepare('DELETE FROM auth_sessions WHERE user_id = ?').run(userId);
        auditSync({ targetId: userId, event: 'password_reset_completed', ipAddress, stamp });
      })();
    },

    async updateProfile(userId, fullName, { actorId, ipAddress, stamp }) {
      db.prepare('UPDATE users SET full_name = ?, display_name = ?, updated_at = ? WHERE id = ?').run(fullName, fullName, stamp, userId);
      auditSync({ actorId, targetId: userId, event: 'profile_updated', ipAddress, stamp });
    },

    async createOAuthState({ stateHash, nonceHash, termsAccepted, expiresAt, createdAt }) {
      db.prepare('INSERT INTO oauth_states (state_hash, nonce_hash, terms_accepted, expires_at, created_at) VALUES (?, ?, ?, ?, ?)').run(
        stateHash,
        nonceHash,
        termsAccepted ? 1 : 0,
        expiresAt,
        createdAt
      );
    },

    async consumeOAuthState(stateHash) {
      const stored = db.prepare('SELECT * FROM oauth_states WHERE state_hash = ?').get(stateHash);
      if (!stored) return null;
      db.prepare('DELETE FROM oauth_states WHERE state_hash = ?').run(stateHash);
      return { ...stored, terms_accepted: Boolean(stored.terms_accepted) };
    },

    async createGoogleLinkChallenge({ intentHash, userId, googleId, providerEmail, expiresAt, now, ipAddress }) {
      const stamp = now.toISOString();
      db.transaction(() => {
        db.prepare('DELETE FROM google_link_intents WHERE google_id = ? OR expires_at <= ?').run(googleId, stamp);
        db.prepare(
          'INSERT INTO google_link_intents (intent_hash, user_id, google_id, provider_email, attempts, expires_at, created_at) VALUES (?, ?, ?, ?, 0, ?, ?)'
        ).run(intentHash, userId, googleId, providerEmail, expiresAt, stamp);
        auditSync({ targetId: userId, event: 'google_account_link_challenge_created', ipAddress, stamp });
      })();
    },

    async getValidGoogleLinkIntent(intentHash, now, maxAttempts) {
      const row = db
        .prepare(
          `SELECT i.*, u.email, u.password_hash, u.role, u.account_status, u.email_verified, u.active
           FROM google_link_intents i JOIN users u ON u.id = i.user_id
           WHERE i.intent_hash = ? AND i.expires_at > ? AND i.attempts < ?`
        )
        .get(intentHash, now.toISOString(), maxAttempts);
      return row ? { ...row, email_verified: Boolean(row.email_verified), active: Boolean(row.active) } : null;
    },

    async recordGoogleLinkFailure({ intentHash, maxAttempts, userId, ipAddress, now }) {
      const stamp = now.toISOString();
      db.transaction(() => {
        db.prepare('UPDATE google_link_intents SET attempts = attempts + 1 WHERE intent_hash = ?').run(intentHash);
        auditSync({ targetId: userId, event: 'google_account_link_failed', ipAddress, details: { reason: 'reauthentication_failed' }, stamp });
        db.prepare('DELETE FROM google_link_intents WHERE intent_hash = ? AND attempts >= ?').run(intentHash, maxAttempts);
      })();
    },

    async deleteGoogleLinkIntent(intentHash) {
      db.prepare('DELETE FROM google_link_intents WHERE intent_hash = ?').run(intentHash);
    },

    async completeGoogleLink({ intentHash, userId, googleId, now, ipAddress }) {
      const stamp = now.toISOString();
      try {
        return db.transaction(() => {
          const currentUser = db
            .prepare("SELECT * FROM users WHERE id = ? AND account_status = 'approved' AND email_verified = 1 AND active = 1")
            .get(userId);
          if (!currentUser) return { error: 'account' };
          const owner = db.prepare('SELECT id FROM users WHERE google_id = ?').get(googleId);
          if (owner && owner.id !== currentUser.id) return { error: 'identity' };
          if (!owner) {
            const update = db.prepare('UPDATE users SET google_id = ?, updated_at = ? WHERE id = ? AND google_id IS NULL').run(
              googleId,
              stamp,
              currentUser.id
            );
            if (update.changes !== 1) return { error: 'identity' };
          }
          db.prepare('DELETE FROM google_link_intents WHERE intent_hash = ?').run(intentHash);
          auditSync({ actorId: currentUser.id, targetId: currentUser.id, event: 'google_account_linked', ipAddress, details: { role: currentUser.role }, stamp });
          return { user: currentUser };
        })();
      } catch (err) {
        if (String(err?.code || '').startsWith('SQLITE_CONSTRAINT')) {
          return { error: 'identity' };
        }
        throw err;
      }
    },

    async approveUser(userId, { actorId, ipAddress, stamp }) {
      const target = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
      if (!target) throw Object.assign(new Error('User not found.'), { statusCode: 404 });
      if (target.account_status !== 'pending_approval' || !target.email_verified) {
        throw Object.assign(new Error('Only email-verified requests awaiting approval can be approved.'), { statusCode: 409 });
      }
      db.transaction(() => {
        db.prepare("UPDATE users SET account_status = 'approved', active = 1, approved_at = ?, approved_by = ?, updated_at = ? WHERE id = ?").run(
          stamp,
          actorId,
          stamp,
          userId
        );
        auditSync({ actorId, targetId: userId, event: 'user_approved', ipAddress, stamp });
      })();
      return target;
    },

    async rejectUser(userId, { actorId, ipAddress, stamp }) {
      const target = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
      if (!target) throw Object.assign(new Error('User not found.'), { statusCode: 404 });
      if (!['pending_approval', 'pending_verification'].includes(target.account_status)) {
        throw Object.assign(new Error('Only pending registration requests can be rejected.'), { statusCode: 409 });
      }
      db.transaction(() => {
        db.prepare("UPDATE users SET account_status = 'rejected', active = 0, updated_at = ? WHERE id = ?").run(stamp, userId);
        db.prepare('UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE user_id = ?').run(stamp, userId);
        auditSync({ actorId, targetId: userId, event: 'user_rejected', ipAddress, stamp });
      })();
      return target;
    },

    async suspendUser(userId, { actorId, ipAddress, stamp }) {
      const target = db.prepare('SELECT id, account_status, role FROM users WHERE id = ?').get(userId);
      if (!target) throw Object.assign(new Error('User not found.'), { statusCode: 404 });
      if (
        target.role === 'admin' &&
        db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND account_status = 'approved' AND active = 1").get().n <= 1
      ) {
        throw Object.assign(new Error('The last active administrator cannot be suspended.'), { statusCode: 409 });
      }
      if (target.account_status !== 'approved') {
        throw Object.assign(new Error('Only approved accounts can be suspended.'), { statusCode: 409 });
      }
      db.transaction(() => {
        db.prepare("UPDATE users SET account_status = 'suspended', active = 0, updated_at = ? WHERE id = ?").run(stamp, userId);
        db.prepare('UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE user_id = ?').run(stamp, userId);
        auditSync({ actorId, targetId: userId, event: 'user_suspended', ipAddress, stamp });
      })();
    },

    async reactivateUser(userId, { actorId, ipAddress, stamp }) {
      const target = db.prepare('SELECT id, account_status, email_verified FROM users WHERE id = ?').get(userId);
      if (!target) throw Object.assign(new Error('User not found.'), { statusCode: 404 });
      if (target.account_status !== 'suspended' || !target.email_verified) {
        throw Object.assign(new Error('Only a verified suspended account can be reactivated.'), { statusCode: 409 });
      }
      db.transaction(() => {
        db.prepare("UPDATE users SET account_status = 'approved', active = 1, updated_at = ? WHERE id = ?").run(stamp, userId);
        auditSync({ actorId, targetId: userId, event: 'user_reactivated', ipAddress, stamp });
      })();
    },

    async audit({ actorId = null, targetId = null, event, ipAddress = null, details = {}, stamp }) {
      auditSync({ actorId, targetId, event, ipAddress, details, stamp });
    },
  };
}

function createMongoAuthStore(repositories) {
  const { users, authTokens, auditLogs } = repositories;

  return {
    backend: 'mongo',

    async findActiveSessionUser(userId, familyId, nowIso) {
      const user = await users.findById(userId);
      if (!user || user.account_status !== 'approved' || !user.email_verified || !user.active) {
        return null;
      }
      const hasSession = await authTokens.hasActiveRefreshFamily(user.id, familyId, new Date(nowIso));
      return hasSession ? user : null;
    },

    findUserById: (id) => users.findById(id),
    findUserByEmail: (email) => users.findByEmail(email),
    findUserByGoogleId: (gid) => users.findByGoogleId(gid),

    async isGoogleConnected(userId) {
      const user = await users.findById(userId);
      return Boolean(user?.google_id);
    },

    listUsers: (status) => users.list({ status }),

    registerPasswordUser: ({ email, fullName, passwordHash, otpTokenHash, otpExpiresAt, stamp, ipAddress }) =>
      users.registerWithVerificationOtp({
        email,
        displayName: fullName,
        fullName,
        passwordHash,
        termsAcceptedAt: stamp,
        otpTokenHash,
        otpExpiresAt,
        now: stamp,
        ipAddress,
      }),

    verifyEmailAndActivate: ({ userId, tokenId, stamp, ipAddress }) =>
      users.verifyEmailAndActivate({ userId, tokenId, now: stamp, ipAddress }),

    registerGoogleUser: ({ email, displayName, passwordHash, googleId, stamp, ipAddress }) =>
      users.registerGoogleUser({ email, displayName, passwordHash, googleId, now: stamp, ipAddress }),

    issueRefreshSession: ({ userId, familyId, tokenHash, expiresAt, stamp, ipAddress }) =>
      authTokens.issueRefreshSession({ userId, familyId, tokenHash, expiresAt, now: stamp, ipAddress }),

    rotateRefreshToken: (opts) => authTokens.rotateRefreshToken(opts),
    revokeRefreshFamily: (familyId, opts) => authTokens.revokeRefreshFamily(familyId, opts),
    persistOtpCode: (kind, opts) => authTokens.persistOtpCode(kind, opts),

    async consumeSecurityCode(kind, userId, expectedHash, now, maxAttempts) {
      const token = await authTokens.findLatestActiveOtp(kind, userId);
      if (!token || token.attempts >= maxAttempts || toMs(token.expires_at) <= now.getTime()) {
        return { token, valid: false };
      }
      const valid = secureEquals(token.token_hash, expectedHash);
      if (!valid) {
        await authTokens.incrementOtpAttempts(kind, token.id);
      }
      return { token, valid };
    },

    completePasswordReset: (opts) => authTokens.completePasswordReset(opts),

    updateProfile: (userId, fullName, { actorId, ipAddress, stamp }) =>
      users.updateProfile(userId, fullName, { actorId, ipAddress, stamp }),

    createOAuthState: (opts) => authTokens.createOAuthState(opts),
    consumeOAuthState: (stateHash) => authTokens.consumeOAuthState(stateHash),
    createGoogleLinkChallenge: (opts) => authTokens.createGoogleLinkChallenge(opts),
    getValidGoogleLinkIntent: (intentHash, now, maxAttempts) =>
      authTokens.findValidGoogleLinkIntent(intentHash, now, maxAttempts),
    recordGoogleLinkFailure: (opts) => authTokens.recordGoogleLinkFailure(opts),
    deleteGoogleLinkIntent: (intentHash) => authTokens.deleteGoogleLinkIntent(intentHash),
    completeGoogleLink: ({ intentHash, now, ipAddress }) =>
      authTokens.completeGoogleLink({ intentHash, now, ipAddress }),

    async approveUser(userId, { actorId, ipAddress, stamp }) {
      const target = await users.findById(userId);
      if (!target) throw Object.assign(new Error('User not found.'), { statusCode: 404 });
      if (target.account_status !== 'pending_approval' || !target.email_verified) {
        throw Object.assign(new Error('Only email-verified requests awaiting approval can be approved.'), { statusCode: 409 });
      }
      return users.transitionAccountState(userId, {
        expectedStatuses: ['pending_approval'],
        requireEmailVerified: true,
        updates: { account_status: 'approved', active: true, approved_at: stamp, approved_by: actorId },
        actorId,
        auditEvent: 'user_approved',
        ipAddress,
        stamp,
      });
    },

    async rejectUser(userId, { actorId, ipAddress, stamp }) {
      const target = await users.findById(userId);
      if (!target) throw Object.assign(new Error('User not found.'), { statusCode: 404 });
      if (!['pending_approval', 'pending_verification'].includes(target.account_status)) {
        throw Object.assign(new Error('Only pending registration requests can be rejected.'), { statusCode: 409 });
      }
      return users.transitionAccountState(userId, {
        expectedStatuses: ['pending_approval', 'pending_verification'],
        updates: { account_status: 'rejected', active: false },
        revokeRefreshTokens: true,
        actorId,
        auditEvent: 'user_rejected',
        ipAddress,
        stamp,
      });
    },

    async suspendUser(userId, { actorId, ipAddress, stamp }) {
      const target = await users.findById(userId);
      if (!target) throw Object.assign(new Error('User not found.'), { statusCode: 404 });
      if (target.account_status !== 'approved') {
        throw Object.assign(new Error('Only approved accounts can be suspended.'), { statusCode: 409 });
      }
      return users.transitionAccountState(userId, {
        expectedStatuses: ['approved'],
        protectLastAdmin: true,
        updates: { account_status: 'suspended', active: false },
        revokeRefreshTokens: true,
        actorId,
        auditEvent: 'user_suspended',
        ipAddress,
        stamp,
      });
    },

    async reactivateUser(userId, { actorId, ipAddress, stamp }) {
      const target = await users.findById(userId);
      if (!target) throw Object.assign(new Error('User not found.'), { statusCode: 404 });
      if (target.account_status !== 'suspended' || !target.email_verified) {
        throw Object.assign(new Error('Only a verified suspended account can be reactivated.'), { statusCode: 409 });
      }
      return users.transitionAccountState(userId, {
        expectedStatuses: ['suspended'],
        requireEmailVerified: true,
        updates: { account_status: 'approved', active: true },
        actorId,
        auditEvent: 'user_reactivated',
        ipAddress,
        stamp,
      });
    },

    audit: ({ actorId = null, targetId = null, event, ipAddress = null, details = {}, stamp }) =>
      auditLogs.append({ actorUserId: actorId, targetUserId: targetId, eventType: event, ipAddress, details, createdAt: stamp }),
  };
}

export function createAuthStore(dbOrRepositories) {
  if (isRepositoriesBundle(dbOrRepositories)) {
    return createMongoAuthStore(dbOrRepositories);
  }
  if (dbOrRepositories?.repositories && isRepositoriesBundle(dbOrRepositories.repositories)) {
    return createMongoAuthStore(dbOrRepositories.repositories);
  }
  return createSqliteAuthStore(dbOrRepositories);
}
