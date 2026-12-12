import { nextSequence } from '../../mongo/counters.js';
import { stripMongoInternalId, toDate, toIso } from './utils.js';

export function createMongoTicketRepliesRepository(db) {
  const col = db.collection('ticket_replies');
  const usersCol = db.collection('users');

  async function create({ ticketId, actorUserId = null, replyText, statusAfter, aiAssisted = false, createdAt = new Date() }, { session = undefined } = {}) {
    const id = await nextSequence(db, 'ticket_replies');
    const doc = {
      id,
      ticket_id: ticketId,
      actor_user_id: actorUserId || null,
      reply_text: replyText,
      status_after: statusAfter,
      ai_assisted: Boolean(aiAssisted),
      created_at: toDate(createdAt),
    };
    await col.insertOne(doc, { session });
    return { ...stripMongoInternalId(doc), created_at: toIso(doc.created_at) };
  }

  async function listByTicketId(ticketId) {
    const docs = await col.find({ ticket_id: ticketId }).sort({ created_at: -1, id: -1 }).toArray();
    const actorIds = [...new Set(docs.map((d) => d.actor_user_id).filter((x) => x !== null && x !== undefined))];
    const actors = actorIds.length
      ? await usersCol.find({ id: { $in: actorIds } }, { projection: { id: 1, full_name: 1 } }).toArray()
      : [];
    const nameById = new Map(actors.map((u) => [u.id, u.full_name]));

    return docs.map((d) => ({
      id: d.id,
      ticket_id: d.ticket_id,
      reply_text: d.reply_text,
      created_at: toIso(d.created_at),
      status_after: d.status_after,
      ai_assisted: Boolean(d.ai_assisted),
      actor_name: d.actor_user_id ? (nameById.get(d.actor_user_id) || null) : null,
    }));
  }

  return { create, listByTicketId };
}
