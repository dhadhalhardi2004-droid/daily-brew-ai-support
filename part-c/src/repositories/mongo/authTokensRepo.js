import { nextSequence, runInTransaction } from '../../mongo/counters.js';
import { isDuplicateKeyError, stripMongoInternalId, toDate, toIso } from './utils.js';

export function createMongoAuthTokensRepository(client, db, { auditLogsRepo }) {
  const refreshCol = db.collection('refresh_tokens');
  const sessionsCol = db.collection('auth_sessions');
  const emailOtpCol = db.collection('email_verification_tokens');
  const resetOtpCol = db.collection('password_reset_tokens');
  const linkCol = db.collection('google_link_intents');
  const oauthCol = db.collection('oauth_states');
  const usersCol = db.collection('users');

  function otpCollection(kind) {
    if (kind === 'email_verification') return { col: emailOtpCol, seq: 'email_verification_tokens' };
    if (kind === 'password_reset') return { col: resetOtpCol, seq: 'password_reset_tokens' };
    throw new Error(`Unknown OTP kind: ${kind}`);
  }

  async function createRefreshToken({ tokenHash, userId, familyId, parentHash = null, expiresAt, createdAt = new Date() }, { session = undefined } = {}) {
    const doc = {
      _id: tokenHash,
      token_hash: tokenHash,
      user_id: Number(userId),
      family_id: familyId,
      parent_hash: parentHash,
      replaced_by_hash: null,
      used_at: null,
      revoked_at: null,
      expires_at: toDate(expiresAt),
      created_at: toDate(createdAt),
    };
    await refreshCol.insertOne(doc, { session });
    return { ...stripMongoInternalId(doc), expires_at: toIso(doc.expires_at), created_at: toIso(doc.created_at) };
  }

  async function findRefreshToken(tokenHash) {
    const doc = await refreshCol.findOne({ _id: tokenHash });
    if (!doc) return null;
    return {
      ...stripMongoInternalId(doc),
      expires_at: toIso(doc.expires_at),
      created_at: toIso(doc.created_at),
      used_at: toIso(doc.used_at),
      revoked_at: toIso(doc.revoked_at),
    };
  }

  async function hasActiveRefreshFamily(userId, familyId, now = new Date()) {
    const doc = await refreshCol.findOne(
      {
        user_id: Number(userId),
        family_id: familyId,
        used_at: null,
        revoked_at: null,
        expires_at: { $gt: toDate(now) },
      },
      { projection: { _id: 1 } }
    );
    return Boolean(doc);
  }

  async function rotateRefreshToken({ currentHash, nextTokenHash, nextExpiresAt, now = new Date(), ipAddress = null }) {
    const stamp = toDate(now);
    return runInTransaction(client, async (session) => {
      const existing = await refreshCol.findOne({ _id: currentHash }, { session });
      if (!existing) return { status: 'missing' };

      if (existing.used_at || existing.revoked_at) {
        await refreshCol.updateMany(
          { family_id: existing.family_id, revoked_at: null },
          { $set: { revoked_at: stamp } },
          { session }
        );
        await auditLogsRepo.append(
          {
            actorUserId: existing.user_id,
            targetUserId: existing.user_id,
            eventType: 'refresh_token_reuse_detected',
            ipAddress,
            createdAt: stamp,
          },
          { session }
        );
        return { status: 'reused', userId: existing.user_id, familyId: existing.family_id };
      }

      if (existing.expires_at <= stamp) {
        return { status: 'expired' };
      }

      const user = await usersCol.findOne(
        { id: existing.user_id, account_status: 'approved', email_verified: true, active: true },
        { session }
      );
      if (!user) {
        await refreshCol.updateMany(
          { family_id: existing.family_id, revoked_at: null },
          { $set: { revoked_at: stamp } },
          { session }
        );
        return { status: 'account_unavailable' };
      }

      const marked = await refreshCol.updateOne(
        { _id: currentHash, used_at: null, revoked_at: null },
        { $set: { used_at: stamp, replaced_by_hash: nextTokenHash } },
        { session }
      );
      if (marked.modifiedCount !== 1) {
        return { status: 'conflict' };
      }

      await createRefreshToken(
        {
          tokenHash: nextTokenHash,
          userId: user.id,
          familyId: existing.family_id,
          parentHash: currentHash,
          expiresAt: nextExpiresAt,
          createdAt: stamp,
        },
        { session }
      );

      await auditLogsRepo.append(
        { actorUserId: user.id, targetUserId: user.id, eventType: 'refresh_rotated', ipAddress, createdAt: stamp },
        { session }
      );

      return { status: 'rotated', user, familyId: existing.family_id };
    });
  }

  async function revokeRefreshFamily(familyId, { userId = null, ipAddress = null, auditEvent = 'logout', now = new Date() } = {}) {
    const stamp = toDate(now);
    await runInTransaction(client, async (session) => {
      await refreshCol.updateMany(
        { family_id: familyId, revoked_at: null },
        { $set: { revoked_at: stamp } },
        { session }
      );
      if (auditEvent) {
        await auditLogsRepo.append(
          { actorUserId: userId, targetUserId: userId, eventType: auditEvent, ipAddress, createdAt: stamp },
          { session }
        );
      }
    });
  }

  async function persistOtpCode(kind, { userId, tokenHash, expiresAt, cooldownMs = 60_000, now = new Date() }) {
    const { col, seq } = otpCollection(kind);
    const stamp = toDate(now);
    const prior = await col.findOne({ user_id: Number(userId) }, { sort: { created_at: -1 } });
    if (prior && stamp.getTime() - toDate(prior.created_at).getTime() < cooldownMs) {
      return { persisted: false };
    }

    const id = await nextSequence(db, seq);
    await runInTransaction(client, async (session) => {
      await col.updateMany(
        { user_id: Number(userId), consumed_at: null },
        { $set: { consumed_at: stamp } },
        { session }
      );
      await col.insertOne(
        {
          id,
          user_id: Number(userId),
          token_hash: tokenHash,
          attempts: 0,
          expires_at: toDate(expiresAt),
          created_at: stamp,
          consumed_at: null,
        },
        { session }
      );
    });
    return { persisted: true, id };
  }

  async function findLatestActiveOtp(kind, userId) {
    const { col } = otpCollection(kind);
    return col.findOne({ user_id: Number(userId), consumed_at: null }, { sort: { created_at: -1 } });
  }

  async function incrementOtpAttempts(kind, id) {
    const { col } = otpCollection(kind);
    await col.updateOne({ id: Number(id) }, { $inc: { attempts: 1 } });
  }

  async function completePasswordReset({ tokenId, userId, passwordHash, ipAddress = null, now = new Date() }) {
    const stamp = toDate(now);
    await runInTransaction(client, async (session) => {
      await resetOtpCol.updateOne({ id: Number(tokenId) }, { $set: { consumed_at: stamp } }, { session });
      await usersCol.updateOne(
        { id: Number(userId) },
        { $set: { password_hash: passwordHash, updated_at: stamp } },
        { session }
      );
      await refreshCol.updateMany(
        { user_id: Number(userId), revoked_at: null },
        { $set: { revoked_at: stamp } },
        { session }
      );
      await sessionsCol.deleteMany({ user_id: Number(userId) }, { session });
      await auditLogsRepo.append(
        { targetUserId: Number(userId), eventType: 'password_reset_completed', ipAddress, createdAt: stamp },
        { session }
      );
    });
  }

  async function createAuthSession({ tokenHash, userId, expiresAt, createdAt = new Date() }) {
    const doc = {
      _id: tokenHash,
      token_hash: tokenHash,
      user_id: Number(userId),
      expires_at: toDate(expiresAt),
      created_at: toDate(createdAt),
    };
    await sessionsCol.insertOne(doc);
    return stripMongoInternalId(doc);
  }

  async function createOAuthState({ stateHash, nonceHash, termsAccepted = true, expiresAt, createdAt = new Date() }) {
    const doc = {
      _id: stateHash,
      state_hash: stateHash,
      nonce_hash: nonceHash,
      terms_accepted: Boolean(termsAccepted),
      expires_at: toDate(expiresAt),
      created_at: toDate(createdAt),
    };
    await oauthCol.insertOne(doc);
    return stripMongoInternalId(doc);
  }

  async function consumeOAuthState(stateHash) {
    return oauthCol.findOneAndDelete({ _id: stateHash });
  }

  async function createGoogleLinkChallenge({ intentHash, userId, googleId, providerEmail, expiresAt, now = new Date(), ipAddress = null }) {
    const stamp = toDate(now);
    await runInTransaction(client, async (session) => {
      await linkCol.deleteMany(
        { $or: [{ google_id: googleId }, { expires_at: { $lte: stamp } }] },
        { session }
      );
      await linkCol.insertOne(
        {
          _id: intentHash,
          intent_hash: intentHash,
          user_id: Number(userId),
          google_id: googleId,
          provider_email: providerEmail,
          attempts: 0,
          expires_at: toDate(expiresAt),
          created_at: stamp,
        },
        { session }
      );
      await auditLogsRepo.append(
        { targetUserId: Number(userId), eventType: 'google_account_link_challenge_created', ipAddress, createdAt: stamp },
        { session }
      );
    });
  }

  async function completeGoogleLink({ intentHash, now = new Date(), ipAddress = null }) {
    const stamp = toDate(now);
    try {
      return await runInTransaction(client, async (session) => {
        const intent = await linkCol.findOne({ _id: intentHash }, { session });
        if (!intent) return { error: 'expired' };
        const user = await usersCol.findOne(
          { id: intent.user_id, account_status: 'approved', email_verified: true, active: true },
          { session }
        );
        if (!user) return { error: 'account' };

        const existingOwner = await usersCol.findOne({ google_id: intent.google_id }, { session });
        if (existingOwner && existingOwner.id !== user.id) {
          await linkCol.deleteOne({ _id: intentHash }, { session });
          await auditLogsRepo.append(
            {
              targetUserId: intent.user_id,
              eventType: 'google_account_link_failed',
              ipAddress,
              details: { reason: 'provider_identity_conflict' },
              createdAt: stamp,
            },
            { session }
          );
          return { error: 'identity' };
        }

        if (!existingOwner) {
          const upd = await usersCol.updateOne(
            { id: user.id, google_id: null },
            { $set: { google_id: intent.google_id, updated_at: stamp } },
            { session }
          );
          if (upd.modifiedCount !== 1) return { error: 'identity' };
        }

        await linkCol.deleteOne({ _id: intentHash }, { session });
        await auditLogsRepo.append(
          {
            actorUserId: user.id,
            targetUserId: user.id,
            eventType: 'google_account_linked',
            ipAddress,
            details: { role: user.role },
            createdAt: stamp,
          },
          { session }
        );

        return { user: await usersCol.findOne({ id: user.id }, { session }) };
      });
    } catch (err) {
      if (isDuplicateKeyError(err)) {
        return { error: 'identity' };
      }
      throw err;
    }
  }

  async function issueRefreshSession({ userId, familyId, tokenHash, expiresAt, now = new Date(), ipAddress = null }) {
    const stamp = toDate(now);
    await runInTransaction(client, async (session) => {
      await createRefreshToken(
        { tokenHash, userId, familyId, parentHash: null, expiresAt, createdAt: stamp },
        { session }
      );
      await auditLogsRepo.append(
        { actorUserId: Number(userId), targetUserId: Number(userId), eventType: 'login_succeeded', ipAddress, createdAt: stamp },
        { session }
      );
    });
  }

  async function findValidGoogleLinkIntent(intentHash, now = new Date(), maxAttempts = 5) {
    const stamp = toDate(now);
    const intent = await linkCol.findOne({
      _id: intentHash,
      expires_at: { $gt: stamp },
      attempts: { $lt: maxAttempts },
    });
    if (!intent) return null;
    const user = await usersCol.findOne({ id: intent.user_id });
    if (!user) return null;
    return {
      ...stripMongoInternalId(intent),
      expires_at: toIso(intent.expires_at),
      created_at: toIso(intent.created_at),
      email: user.email,
      password_hash: user.password_hash,
      role: user.role,
      account_status: user.account_status,
      email_verified: Boolean(user.email_verified),
      active: Boolean(user.active),
    };
  }

  async function recordGoogleLinkFailure({ intentHash, maxAttempts = 5, userId, ipAddress = null, now = new Date() }) {
    const stamp = toDate(now);
    await runInTransaction(client, async (session) => {
      await linkCol.updateOne({ _id: intentHash }, { $inc: { attempts: 1 } }, { session });
      await auditLogsRepo.append(
        {
          targetUserId: Number(userId),
          eventType: 'google_account_link_failed',
          ipAddress,
          details: { reason: 'reauthentication_failed' },
          createdAt: stamp,
        },
        { session }
      );
      await linkCol.deleteMany({ _id: intentHash, attempts: { $gte: maxAttempts } }, { session });
    });
  }

  async function deleteGoogleLinkIntent(intentHash) {
    await linkCol.deleteOne({ _id: intentHash });
  }

  return {
    createRefreshToken,
    findRefreshToken,
    hasActiveRefreshFamily,
    issueRefreshSession,
    rotateRefreshToken,
    revokeRefreshFamily,
    persistOtpCode,
    findLatestActiveOtp,
    incrementOtpAttempts,
    completePasswordReset,
    createAuthSession,
    createOAuthState,
    consumeOAuthState,
    createGoogleLinkChallenge,
    findValidGoogleLinkIntent,
    recordGoogleLinkFailure,
    deleteGoogleLinkIntent,
    completeGoogleLink,
  };
}
