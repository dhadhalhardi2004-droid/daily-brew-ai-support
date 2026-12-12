import { nextSequence } from '../../mongo/counters.js';
import { toDate, toIso } from './utils.js';

export function createMongoTicketNotesRepository(db) {
  const col = db.collection('ticket_internal_notes');
  const usersCol = db.collection('users');

  async function create({ ticketId, authorUserId = null, noteText, createdAt = new Date() }, { session = undefined } = {}) {
    const id = await nextSequence(db, 'ticket_internal_notes');
    const doc = {
      id,
      ticket_id: ticketId,
      author_user_id: authorUserId || null,
      note_text: noteText,
      created_at: toDate(createdAt),
    };
    await col.insertOne(doc, { session });
    let authorName = null;
    if (authorUserId) {
      const author = await usersCol.findOne({ id: authorUserId }, { projection: { full_name: 1 } });
      authorName = author?.full_name || null;
    }
    return {
      id: doc.id,
      ticket_id: doc.ticket_id,
      note_text: doc.note_text,
      created_at: toIso(doc.created_at),
      author_name: authorName,
    };
  }

  async function listByTicketId(ticketId) {
    const docs = await col.find({ ticket_id: ticketId }).sort({ created_at: -1, id: -1 }).toArray();
    const authorIds = [...new Set(docs.map((d) => d.author_user_id).filter((x) => x !== null && x !== undefined))];
    const authors = authorIds.length
      ? await usersCol.find({ id: { $in: authorIds } }, { projection: { id: 1, full_name: 1 } }).toArray()
      : [];
    const nameById = new Map(authors.map((u) => [u.id, u.full_name]));

    return docs.map((d) => ({
      id: d.id,
      ticket_id: d.ticket_id,
      note_text: d.note_text,
      created_at: toIso(d.created_at),
      author_name: d.author_user_id ? (nameById.get(d.author_user_id) || null) : null,
    }));
  }

  return { create, listByTicketId };
}
