import fs from 'node:fs';
import path from 'node:path';
import { KB_DIR } from './config.js';

let kbCache = { key: null, expiresAt: 0, entries: null };

export function invalidateKbCache() {
  kbCache = { key: null, expiresAt: 0, entries: null };
}

/**
 * Faithful JS equivalent of baseline.py's load_kb():
 * reads all files in kb/ sorted by filename and joins them verbatim.
 */
export function loadKbRaw(kbDir = KB_DIR) {
  const files = fs.readdirSync(kbDir).sort();
  let text = '';
  for (const file of files) {
    const fullPath = path.join(kbDir, file);
    if (fs.statSync(fullPath).isFile()) {
      text += fs.readFileSync(fullPath, 'utf-8') + '\n';
    }
  }
  return text;
}

/**
 * Parses structured JSON KB entries for retrieval.
 */
export function loadKbEntries(kbDir = KB_DIR) {
  const files = fs.readdirSync(kbDir).filter((f) => f.endsWith('.json')).sort();
  return files.map((file) => {
    const raw = fs.readFileSync(path.join(kbDir, file), 'utf-8');
    const parsed = JSON.parse(raw);
    if (!parsed.id || !parsed.topic || !parsed.text) {
      throw new Error(`Invalid KB entry in ${file}: missing id, topic, or text`);
    }
    return {
      id: parsed.id,
      topic: parsed.topic,
      keywords: Array.isArray(parsed.keywords) ? parsed.keywords : [],
      title: typeof parsed.title === 'string' ? parsed.title : '',
      question: typeof parsed.question === 'string' ? parsed.question : '',
      text: parsed.text,
    };
  });
}

/**
 * Loads active KB entries from MongoDB (knowledge_articles) when mongoDb is supplied,
 * with a short-TTL in-memory cache and local JSON fallback for SQLite/offline runs.
 */
export async function loadKbEntriesAsync({ kbDir = KB_DIR, mongoDb = null, cacheTtlMs = 5000 } = {}) {
  if (!mongoDb) {
    return loadKbEntries(kbDir);
  }

  const cacheKey = mongoDb.databaseName || 'mongo';
  const nowMs = Date.now();
  if (kbCache.key === cacheKey && kbCache.entries && nowMs < kbCache.expiresAt) {
    return kbCache.entries;
  }

  const docs = await mongoDb
    .collection('knowledge_articles')
    .find({ status: 'active' })
    .sort({ _id: 1 })
    .toArray();

  const entries = docs.map((doc) => ({
    id: doc.id,
    topic: doc.topic,
    keywords: Array.isArray(doc.keywords) ? doc.keywords : [],
    title: typeof doc.title === 'string' ? doc.title : '',
    question: typeof doc.question === 'string' ? doc.question : '',
    text: doc.text,
  }));

  kbCache = {
    key: cacheKey,
    expiresAt: nowMs + Math.max(0, Number(cacheTtlMs) || 0),
    entries,
  };
  return entries;
}

/**
 * Formats retrieved entries compactly to minimize prompt tokens.
 */
export function formatEntriesCompact(entries) {
  if (!entries || entries.length === 0) {
    return '(No relevant knowledge-base entries found for this question.)';
  }
  return entries
    .map((e) => `[${e.id} | ${e.topic}] ${e.text}`)
    .join('\n');
}
