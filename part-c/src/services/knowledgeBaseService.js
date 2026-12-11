import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_KB_DIRECTORY = path.resolve(HERE, '../../../kb');

export function readKnowledgeArticles(directory = DEFAULT_KB_DIRECTORY) {
  return fs.readdirSync(directory).filter((file) => /^kb-\d{3,}\.json$/.test(file)).sort()
    .map((file) => JSON.parse(fs.readFileSync(path.join(directory, file), 'utf8')));
}

function normalizeArticle(input, previous = {}) {
  const title = typeof input?.title === 'string' ? input.title.trim() : '';
  const topic = typeof input?.topic === 'string' ? input.topic.trim().toLowerCase().replace(/\s+/g, '-') : '';
  const question = typeof input?.question === 'string' ? input.question.trim() : '';
  const text = typeof input?.text === 'string' ? input.text.trim() : '';
  const keywords = Array.isArray(input?.keywords)
    ? [...new Set(input.keywords.filter((word) => typeof word === 'string').map((word) => word.trim().toLowerCase()).filter(Boolean))]
    : [];
  if (!title || title.length > 120) throw Object.assign(new Error('Title must contain 1 to 120 characters.'), { statusCode: 400 });
  if (!/^[a-z0-9][a-z0-9-]{1,39}$/.test(topic)) throw Object.assign(new Error('Category must use 2 to 40 letters, numbers, or hyphens.'), { statusCode: 400 });
  if (question.length > 300) throw Object.assign(new Error('Customer question must be 300 characters or fewer.'), { statusCode: 400 });
  if (!text || text.length > 6000) throw Object.assign(new Error('Answer must contain 1 to 6,000 characters.'), { statusCode: 400 });
  if (keywords.length > 30 || keywords.some((word) => word.length > 50)) throw Object.assign(new Error('Use up to 30 search keywords, each 50 characters or fewer.'), { statusCode: 400 });
  const stamp = new Date().toISOString();
  return { ...previous, topic, title, question, keywords, text, updated_at: stamp };
}

function writeArticle(directory, article) {
  const destination = path.join(directory, `${article.id}.json`);
  const temporary = path.join(directory, `.${article.id}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(article, null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, destination);
  } catch (error) {
    try { fs.rmSync(temporary, { force: true }); } catch { /* preserve the original write error */ }
    throw error;
  }
}

export function searchKnowledgeArticles({ directory = DEFAULT_KB_DIRECTORY, q = '', category = '' } = {}) {
  const query = String(q).trim().toLowerCase().slice(0, 200);
  const topic = String(category).trim().toLowerCase();
  return readKnowledgeArticles(directory)
    .filter((entry) => (!topic || entry.topic.toLowerCase() === topic)
      && (!query || `${entry.id} ${entry.title || ''} ${entry.question || ''} ${entry.topic} ${entry.keywords?.join(' ') || ''} ${entry.text}`.toLowerCase().includes(query)))
    .map((entry) => ({
      id: entry.id, topic: entry.topic, keywords: entry.keywords || [], text: entry.text,
      title: entry.title || entry.text.split(/[.!?]/)[0].slice(0, 96),
      question: entry.question || '', updated_at: entry.updated_at || '', used_by_brew_buddy: true,
    }));
}

export function createKnowledgeArticle(directory = DEFAULT_KB_DIRECTORY, input) {
  const existing = readKnowledgeArticles(directory);
  const archive = path.join(path.dirname(directory), '.kb-archive');
  const archivedIds = fs.existsSync(archive) ? fs.readdirSync(archive).map((file) => Number(file.match(/^kb-(\d+)\.json$/)?.[1] || 0)) : [];
  const highest = Math.max(0, ...existing.map((item) => Number(item.id.match(/^kb-(\d+)$/)?.[1] || 0)), ...archivedIds);
  const id = `kb-${String(highest + 1).padStart(3, '0')}`;
  const article = normalizeArticle(input, { id, created_at: new Date().toISOString() });
  writeArticle(directory, article);
  return article;
}

export function updateKnowledgeArticle(directory = DEFAULT_KB_DIRECTORY, id, input) {
  if (!/^kb-\d{3,}$/.test(id)) return null;
  const file = path.join(directory, `${id}.json`);
  if (!fs.existsSync(file)) return null;
  const previous = JSON.parse(fs.readFileSync(file, 'utf8'));
  const article = normalizeArticle(input, { ...previous, id });
  writeArticle(directory, article);
  return article;
}

export function deleteKnowledgeArticle(directory = DEFAULT_KB_DIRECTORY, id) {
  if (!/^kb-\d{3,}$/.test(id)) return false;
  const file = path.join(directory, `${id}.json`);
  if (!fs.existsSync(file)) return false;
  const archive = path.join(path.dirname(directory), '.kb-archive');
  fs.mkdirSync(archive, { recursive: true, mode: 0o700 });
  fs.renameSync(file, path.join(archive, `${id}.json`));
  return true;
}
