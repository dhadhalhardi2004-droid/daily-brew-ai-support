import fs from 'node:fs';
import path from 'node:path';
import { KB_DIR } from './config.js';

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
