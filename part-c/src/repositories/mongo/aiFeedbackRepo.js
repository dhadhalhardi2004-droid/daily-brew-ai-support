import { nextSequence } from '../../mongo/counters.js';
import { toDate, toIso } from './utils.js';

export function createMongoAiFeedbackRepository(db) {
  const col = db.collection('ai_feedback');

  async function create({ question, answer, helpful, retrievedIds = [], createdAt = new Date() }) {
    if (
      typeof question !== 'string' ||
      !question.trim() ||
      question.length > 1000 ||
      typeof answer !== 'string' ||
      !answer.trim() ||
      answer.length > 10000 ||
      typeof helpful !== 'boolean' ||
      !Array.isArray(retrievedIds) ||
      retrievedIds.length > 3 ||
      retrievedIds.some((x) => typeof x !== 'string' || x.length > 40)
    ) {
      throw Object.assign(new Error('Invalid feedback payload.'), { statusCode: 400 });
    }

    const id = await nextSequence(db, 'ai_feedback');
    const doc = {
      id,
      question: question.trim(),
      answer: answer.trim(),
      helpful,
      retrieved_ids: retrievedIds,
      created_at: toDate(createdAt),
    };
    await col.insertOne(doc);
    return {
      ok: true,
      id: doc.id,
      created_at: toIso(doc.created_at),
    };
  }

  async function getSummary() {
    const [total, helpful] = await Promise.all([
      col.countDocuments(),
      col.countDocuments({ helpful: true }),
    ]);
    return { total, helpful };
  }

  return { create, getSummary };
}
