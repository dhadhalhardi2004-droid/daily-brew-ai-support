import { nextSequence } from '../../mongo/counters.js';
import { toDate, toIso } from './utils.js';

export function createMongoTicketActivityRepository(db) {
  const col = db.collection('ticket_activity');
  const repliesCol = db.collection('ticket_replies');
  const notesCol = db.collection('ticket_internal_notes');
  const usersCol = db.collection('users');

  async function append({ ticketId, actorUserId = null, eventType, details = {}, createdAt = new Date() }, { session = undefined } = {}) {
    const id = await nextSequence(db, 'ticket_activity');
    const doc = {
      id,
      ticket_id: ticketId,
      actor_user_id: actorUserId || null,
      event_type: eventType,
      details: details && typeof details === 'object' ? details : {},
      created_at: toDate(createdAt),
    };
    await col.insertOne(doc, { session });
    return {
      id: doc.id,
      ticket_id: doc.ticket_id,
      actor_user_id: doc.actor_user_id,
      event_type: doc.event_type,
      details: doc.details,
      created_at: toIso(doc.created_at),
    };
  }

  async function getCombinedTimeline(ticketId) {
    const [activityDocs, replyDocs, noteDocs] = await Promise.all([
      col.find({ ticket_id: ticketId, event_type: { $ne: 'reply_saved' } }).toArray(),
      repliesCol.find({ ticket_id: ticketId }).toArray(),
      notesCol.find({ ticket_id: ticketId }).toArray(),
    ]);

    const userIds = new Set();
    for (const d of activityDocs) if (d.actor_user_id) userIds.add(d.actor_user_id);
    for (const d of replyDocs) if (d.actor_user_id) userIds.add(d.actor_user_id);
    for (const d of noteDocs) if (d.author_user_id) userIds.add(d.author_user_id);

    const users = userIds.size
      ? await usersCol.find({ id: { $in: [...userIds] } }, { projection: { id: 1, full_name: 1 } }).toArray()
      : [];
    const nameById = new Map(users.map((u) => [u.id, u.full_name]));

    const events = [
      ...activityDocs.map((e) => ({
        id: `a${e.id}`,
        type: e.event_type,
        created_at: toIso(e.created_at),
        actor_name: e.actor_user_id ? (nameById.get(e.actor_user_id) || null) : null,
        details: e.details || {},
      })),
      ...replyDocs.map((e) => ({
        id: `r${e.id}`,
        type: 'reply_saved',
        created_at: toIso(e.created_at),
        actor_name: e.actor_user_id ? (nameById.get(e.actor_user_id) || null) : null,
        message: e.reply_text,
        ai_assisted: Boolean(e.ai_assisted),
      })),
      ...noteDocs.map((e) => ({
        id: `n${e.id}`,
        type: 'internal_note_added',
        created_at: toIso(e.created_at),
        actor_name: e.author_user_id ? (nameById.get(e.author_user_id) || null) : null,
        message: e.note_text,
        internal: true,
      })),
    ];

    return events.sort(
      (a, b) => String(b.created_at).localeCompare(String(a.created_at)) || String(b.id).localeCompare(String(a.id))
    );
  }

  return { append, getCombinedTimeline };
}
