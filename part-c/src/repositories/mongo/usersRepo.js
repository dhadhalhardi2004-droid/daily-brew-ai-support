import { nextSequence, runInTransaction } from '../../mongo/counters.js';
import { isDuplicateKeyError, stripMongoInternalId, toDate, toIso } from './utils.js';

function serializeUser(doc) {
  if (!doc) return null;
  const clean = stripMongoInternalId(doc);
  return {
    ...clean,
    created_at: toIso(doc.created_at),
    updated_at: toIso(doc.updated_at),
    approved_at: toIso(doc.approved_at),
    terms_accepted_at: toIso(doc.terms_accepted_at),
  };
}

export function createMongoUsersRepository(client, db, { auditLogsRepo }) {
  const col = db.collection('users');
  const refreshCol = db.collection('refresh_tokens');

  async function findById(id) {
    const doc = await col.findOne({ id: Number(id) });
    return serializeUser(doc);
  }

  async function findByEmail(email) {
    const normalized = String(email || '').trim().toLowerCase();
    const doc = await col.findOne({ email: normalized });
    return serializeUser(doc);
  }

  async function findByGoogleId(googleId) {
    if (!googleId) return null;
    const doc = await col.findOne({ google_id: String(googleId) });
    return serializeUser(doc);
  }

  async function list({ status = 'all', limit = 500 } = {}) {
    const allowed = new Set(['all', 'pending_verification', 'pending_approval', 'approved', 'rejected', 'suspended']);
    if (!allowed.has(status)) {
      throw Object.assign(new Error('Invalid account status filter.'), { statusCode: 400 });
    }
    const filter = status === 'all' ? {} : { account_status: status };
    const docs = await col
      .find(filter, {
        projection: {
          _id: 0,
          id: 1,
          full_name: 1,
          email: 1,
          role: 1,
          account_status: 1,
          email_verified: 1,
          created_at: 1,
          approved_at: 1,
        },
      })
      .sort({ created_at: -1 })
      .limit(limit)
      .toArray();
    return docs.map((d) => ({
      ...d,
      created_at: toIso(d.created_at),
      approved_at: toIso(d.approved_at),
    }));
  }

  async function countActiveAdmins({ session = undefined } = {}) {
    return col.countDocuments({ role: 'admin', account_status: 'approved', active: true }, { session });
  }

  async function create(userInput, { session = undefined, auditEvent = null } = {}) {
    const id = userInput.id ?? (await nextSequence(db, 'users'));
    const stamp = toDate(userInput.created_at || new Date());
    const email = String(userInput.email || '').trim().toLowerCase();
    const doc = {
      id,
      email,
      display_name: String(userInput.display_name || userInput.full_name || '').trim(),
      full_name: String(userInput.full_name || userInput.display_name || '').trim(),
      password_hash: String(userInput.password_hash),
      google_id: userInput.google_id ?? null,
      role: userInput.role || 'support_agent',
      active: userInput.active !== undefined ? Boolean(userInput.active) : true,
      account_status: userInput.account_status || 'approved',
      email_verified: userInput.email_verified !== undefined ? Boolean(userInput.email_verified) : true,
      approved_by: userInput.approved_by ?? null,
      approved_at: userInput.approved_at ? toDate(userInput.approved_at) : null,
      terms_accepted_at: userInput.terms_accepted_at ? toDate(userInput.terms_accepted_at) : null,
      created_at: stamp,
      updated_at: userInput.updated_at ? toDate(userInput.updated_at) : stamp,
    };

    try {
      await col.insertOne(doc, { session });
    } catch (err) {
      if (isDuplicateKeyError(err)) {
        const msg = String(err.message || '').includes('google_id')
          ? 'This Google account is already linked to another Daily Brew account.'
          : 'An account with this email already exists.';
        throw Object.assign(new Error(msg), { statusCode: 409 });
      }
      throw err;
    }

    if (auditEvent) {
      await auditLogsRepo.append(
        {
          actorUserId: auditEvent.actorId ?? null,
          targetUserId: id,
          eventType: auditEvent.event,
          ipAddress: auditEvent.ipAddress ?? null,
          details: auditEvent.details || {},
          createdAt: stamp,
        },
        { session }
      );
    }

    return serializeUser(doc);
  }

  async function updateProfile(userId, fullName, { actorId = userId, ipAddress = null, stamp = new Date() } = {}) {
    const trimmed = String(fullName || '').trim().replace(/\s+/g, ' ');
    if (trimmed.length < 2 || trimmed.length > 100) {
      throw Object.assign(new Error('Name must contain 2 to 100 characters.'), { statusCode: 400 });
    }
    const now = toDate(stamp);
    await runInTransaction(client, async (session) => {
      const res = await col.updateOne(
        { id: Number(userId) },
        { $set: { full_name: trimmed, display_name: trimmed, updated_at: now } },
        { session }
      );
      if (res.matchedCount === 0) {
        throw Object.assign(new Error('User not found.'), { statusCode: 404 });
      }
      await auditLogsRepo.append(
        { actorUserId: actorId, targetUserId: Number(userId), eventType: 'profile_updated', ipAddress, createdAt: now },
        { session }
      );
    });
    return findById(userId);
  }

  async function transitionAccountState(
    userId,
    { expectedStatuses, requireEmailVerified = null, updates, revokeRefreshTokens = false, protectLastAdmin = false, actorId = null, auditEvent, ipAddress = null, stamp = new Date() }
  ) {
    const targetId = Number(userId);
    const now = toDate(stamp);

    return runInTransaction(client, async (session) => {
      const target = await col.findOne({ id: targetId }, { session });
      if (!target) {
        throw Object.assign(new Error('User not found.'), { statusCode: 404 });
      }
      if (protectLastAdmin && target.role === 'admin') {
        const adminCount = await countActiveAdmins({ session });
        if (adminCount <= 1) {
          throw Object.assign(new Error('The last active administrator cannot be suspended.'), { statusCode: 409 });
        }
      }
      if (expectedStatuses && !expectedStatuses.includes(target.account_status)) {
        throw Object.assign(new Error(`Account state transition not allowed from ${target.account_status}.`), { statusCode: 409 });
      }
      if (requireEmailVerified !== null && Boolean(target.email_verified) !== requireEmailVerified) {
        throw Object.assign(new Error('Account email verification requirement not met.'), { statusCode: 409 });
      }

      const patch = { ...updates, updated_at: now };
      if (patch.approved_at) patch.approved_at = toDate(patch.approved_at);

      await col.updateOne({ id: targetId }, { $set: patch }, { session });

      if (revokeRefreshTokens) {
        await refreshCol.updateMany(
          { user_id: targetId, revoked_at: null },
          { $set: { revoked_at: now } },
          { session }
        );
      }

      if (auditEvent) {
        await auditLogsRepo.append(
          { actorUserId: actorId, targetUserId: targetId, eventType: auditEvent, ipAddress, createdAt: now },
          { session }
        );
      }

      return serializeUser(await col.findOne({ id: targetId }, { session }));
    });
  }

  async function registerWithVerificationOtp({
    email,
    displayName,
    fullName,
    passwordHash,
    termsAcceptedAt,
    otpTokenHash,
    otpExpiresAt,
    now = new Date(),
    ipAddress = null,
  }) {
    const id = await nextSequence(db, 'users');
    const otpId = await nextSequence(db, 'email_verification_tokens');
    const stamp = toDate(now);
    const normEmail = String(email || '').trim().toLowerCase();

    try {
      return await runInTransaction(client, async (session) => {
        const doc = {
          id,
          email: normEmail,
          display_name: String(displayName || fullName).trim(),
          full_name: String(fullName || displayName).trim(),
          password_hash: String(passwordHash),
          google_id: null,
          role: 'support_agent',
          active: true,
          account_status: 'pending_verification',
          email_verified: false,
          approved_by: null,
          approved_at: null,
          terms_accepted_at: termsAcceptedAt ? toDate(termsAcceptedAt) : stamp,
          created_at: stamp,
          updated_at: stamp,
        };
        await col.insertOne(doc, { session });

        await db.collection('email_verification_tokens').insertOne(
          {
            id: otpId,
            user_id: id,
            token_hash: otpTokenHash,
            attempts: 0,
            expires_at: toDate(otpExpiresAt),
            created_at: stamp,
            consumed_at: null,
          },
          { session }
        );

        await auditLogsRepo.append(
          {
            targetUserId: id,
            eventType: 'registration_created',
            ipAddress,
            details: { authMethod: 'password' },
            createdAt: stamp,
          },
          { session }
        );

        return serializeUser(doc);
      });
    } catch (err) {
      if (isDuplicateKeyError(err)) {
        throw Object.assign(new Error('An account with this email already exists.'), { statusCode: 409 });
      }
      throw err;
    }
  }

  async function verifyEmailAndActivate({ userId, tokenId, now = new Date(), ipAddress = null }) {
    const stamp = toDate(now);
    const targetId = Number(userId);
    return runInTransaction(client, async (session) => {
      await db.collection('email_verification_tokens').updateOne(
        { id: Number(tokenId) },
        { $set: { consumed_at: stamp } },
        { session }
      );
      await col.updateOne(
        { id: targetId },
        {
          $set: {
            account_status: 'approved',
            email_verified: true,
            active: true,
            approved_at: stamp,
            approved_by: null,
            updated_at: stamp,
          },
        },
        { session }
      );
      await auditLogsRepo.append(
        { targetUserId: targetId, eventType: 'email_verified', ipAddress, createdAt: stamp },
        { session }
      );
      await auditLogsRepo.append(
        {
          targetUserId: targetId,
          eventType: 'account_activated',
          ipAddress,
          details: { activationMethod: 'email_verification' },
          createdAt: stamp,
        },
        { session }
      );
      return serializeUser(await col.findOne({ id: targetId }, { session }));
    });
  }

  async function registerGoogleUser({ email, displayName, passwordHash, googleId, now = new Date(), ipAddress = null }) {
    const id = await nextSequence(db, 'users');
    const stamp = toDate(now);
    const normEmail = String(email || '').trim().toLowerCase();

    try {
      return await runInTransaction(client, async (session) => {
        const doc = {
          id,
          email: normEmail,
          display_name: String(displayName).trim(),
          full_name: String(displayName).trim(),
          password_hash: String(passwordHash),
          google_id: String(googleId),
          role: 'support_agent',
          active: true,
          account_status: 'approved',
          email_verified: true,
          approved_by: null,
          approved_at: stamp,
          terms_accepted_at: stamp,
          created_at: stamp,
          updated_at: stamp,
        };
        await col.insertOne(doc, { session });
        await auditLogsRepo.append(
          { targetUserId: id, eventType: 'registration_created', ipAddress, details: { authMethod: 'google' }, createdAt: stamp },
          { session }
        );
        await auditLogsRepo.append(
          { targetUserId: id, eventType: 'google_identity_verified', ipAddress, createdAt: stamp },
          { session }
        );
        await auditLogsRepo.append(
          {
            targetUserId: id,
            eventType: 'account_activated',
            ipAddress,
            details: { activationMethod: 'google_oidc' },
            createdAt: stamp,
          },
          { session }
        );
        return serializeUser(doc);
      });
    } catch (err) {
      if (isDuplicateKeyError(err)) {
        throw Object.assign(new Error('An account with this email or Google ID already exists.'), { statusCode: 409 });
      }
      throw err;
    }
  }

  return {
    findById,
    findByEmail,
    findByGoogleId,
    list,
    countActiveAdmins,
    create,
    registerWithVerificationOtp,
    verifyEmailAndActivate,
    registerGoogleUser,
    updateProfile,
    transitionAccountState,
  };
}
