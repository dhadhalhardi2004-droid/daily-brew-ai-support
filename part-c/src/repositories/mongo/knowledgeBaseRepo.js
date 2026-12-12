import { nextSequence, runInTransaction } from '../../mongo/counters.js';
import { toDate, toIso } from './utils.js';

function normalizeArticleInput(input) {
  const title = typeof input?.title === 'string' ? input.title.trim() : '';
  const topic = typeof input?.topic === 'string' ? input.topic.trim().toLowerCase().replace(/\s+/g, '-') : '';
  const question = typeof input?.question === 'string' ? input.question.trim() : '';
  const text = typeof input?.text === 'string' ? input.text.trim() : '';
  const keywords = Array.isArray(input?.keywords)
    ? [...new Set(input.keywords.filter((w) => typeof w === 'string').map((w) => w.trim().toLowerCase()).filter(Boolean))]
    : [];

  if (!title || title.length > 120) {
    throw Object.assign(new Error('Title must contain 1 to 120 characters.'), { statusCode: 400 });
  }
  if (!/^[a-z0-9][a-z0-9-]{1,39}$/.test(topic)) {
    throw Object.assign(new Error('Category must use 2 to 40 letters, numbers, or hyphens.'), { statusCode: 400 });
  }
  if (question.length > 300) {
    throw Object.assign(new Error('Customer question must be 300 characters or fewer.'), { statusCode: 400 });
  }
  if (!text || text.length > 6000) {
    throw Object.assign(new Error('Answer must contain 1 to 6,000 characters.'), { statusCode: 400 });
  }
  if (keywords.length > 30 || keywords.some((w) => w.length > 50)) {
    throw Object.assign(new Error('Use up to 30 search keywords, each 50 characters or fewer.'), { statusCode: 400 });
  }

  return { title, topic, question, keywords, text };
}

function serializeArticle(doc) {
  if (!doc) return null;
  return {
    id: doc.id,
    topic: doc.topic,
    keywords: doc.keywords || [],
    text: doc.text,
    title: doc.title || doc.text.split(/[.!?]/)[0].slice(0, 96),
    question: doc.question || '',
    updated_at: toIso(doc.updated_at) || '',
    used_by_brew_buddy: doc.status === 'active',
  };
}

export function createMongoKnowledgeBaseRepository(client, db, { auditLogsRepo }) {
  const col = db.collection('knowledge_articles');

  async function listActive() {
    const docs = await col.find({ status: 'active' }).sort({ _id: 1 }).toArray();
    return docs.map(serializeArticle);
  }

  async function search({ q = '', category = '' } = {}) {
    const query = String(q).trim().toLowerCase().slice(0, 200);
    const topic = String(category).trim().toLowerCase();
    const docs = await col.find({ status: 'active' }).sort({ _id: 1 }).toArray();

    return docs
      .filter(
        (entry) =>
          (!topic || entry.topic.toLowerCase() === topic) &&
          (!query ||
            `${entry.id} ${entry.title || ''} ${entry.question || ''} ${entry.topic} ${(entry.keywords || []).join(' ')} ${entry.text}`
              .toLowerCase()
              .includes(query))
      )
      .map(serializeArticle);
  }

  async function findById(id) {
    if (!/^kb-\d{3,}$/.test(id)) return null;
    const doc = await col.findOne({ _id: id, status: 'active' });
    return serializeArticle(doc);
  }

  async function create(input, { actorId = null, ipAddress = null, now = new Date() } = {}) {
    const normalized = normalizeArticleInput(input);
    const seq = await nextSequence(db, 'knowledge_articles');
    const id = `kb-${String(seq).padStart(3, '0')}`;
    const stamp = toDate(now);

    const doc = {
      _id: id,
      id,
      ...normalized,
      status: 'active',
      archived_at: null,
      created_at: stamp,
      updated_at: stamp,
    };

    await runInTransaction(client, async (session) => {
      await col.insertOne(doc, { session });
      await auditLogsRepo.append(
        {
          actorUserId: actorId,
          eventType: 'knowledge_article_created',
          ipAddress,
          details: { id },
          createdAt: stamp,
        },
        { session }
      );
    });

    return serializeArticle(doc);
  }

  async function update(id, input, { actorId = null, ipAddress = null, now = new Date() } = {}) {
    if (!/^kb-\d{3,}$/.test(id)) return null;
    const normalized = normalizeArticleInput(input);
    const stamp = toDate(now);

    return runInTransaction(client, async (session) => {
      const existing = await col.findOne({ _id: id, status: 'active' }, { session });
      if (!existing) return null;

      await col.updateOne(
        { _id: id },
        { $set: { ...normalized, updated_at: stamp } },
        { session }
      );
      await auditLogsRepo.append(
        {
          actorUserId: actorId,
          eventType: 'knowledge_article_updated',
          ipAddress,
          details: { id },
          createdAt: stamp,
        },
        { session }
      );
      const updated = await col.findOne({ _id: id }, { session });
      return serializeArticle(updated);
    });
  }

  async function archiveDelete(id, { actorId = null, ipAddress = null, now = new Date() } = {}) {
    if (!/^kb-\d{3,}$/.test(id)) return false;
    const stamp = toDate(now);

    return runInTransaction(client, async (session) => {
      const res = await col.updateOne(
        { _id: id, status: 'active' },
        { $set: { status: 'archived', archived_at: stamp, updated_at: stamp } },
        { session }
      );
      if (res.matchedCount === 0) return false;
      await auditLogsRepo.append(
        {
          actorUserId: actorId,
          eventType: 'knowledge_article_deleted',
          ipAddress,
          details: { id },
          createdAt: stamp,
        },
        { session }
      );
      return true;
    });
  }

  return { listActive, search, findById, create, update, archiveDelete };
}
