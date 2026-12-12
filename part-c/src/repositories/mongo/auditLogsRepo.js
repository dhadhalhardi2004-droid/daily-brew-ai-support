import { nextSequence } from '../../mongo/counters.js';
import { toDate, toIso } from './utils.js';

export function createMongoAuditLogsRepository(db) {
  const col = db.collection('audit_logs');

  async function append(
    { actorUserId = null, targetUserId = null, eventType, ipAddress = null, details = {}, createdAt = new Date() },
    { session = undefined } = {}
  ) {
    const id = await nextSequence(db, 'audit_logs');
    const doc = {
      id,
      actor_user_id: actorUserId ?? null,
      target_user_id: targetUserId ?? null,
      event_type: String(eventType),
      ip_address: ipAddress ?? null,
      details: details && typeof details === 'object' ? details : {},
      created_at: toDate(createdAt),
    };
    await col.insertOne(doc, { session });
    return {
      id: doc.id,
      actor_user_id: doc.actor_user_id,
      target_user_id: doc.target_user_id,
      event_type: doc.event_type,
      ip_address: doc.ip_address,
      details: doc.details,
      created_at: toIso(doc.created_at),
    };
  }

  async function listRecent({ limit = 100 } = {}) {
    const docs = await col.find({}).sort({ created_at: -1, id: -1 }).limit(limit).toArray();
    return docs.map((d) => ({ ...d, _id: undefined, created_at: toIso(d.created_at) }));
  }

  async function listByTargetUser(targetUserId, { limit = 50 } = {}) {
    const docs = await col.find({ target_user_id: Number(targetUserId) }).sort({ created_at: -1 }).limit(limit).toArray();
    return docs.map((d) => ({ ...d, _id: undefined, created_at: toIso(d.created_at) }));
  }

  return { append, listRecent, listByTargetUser };
}
