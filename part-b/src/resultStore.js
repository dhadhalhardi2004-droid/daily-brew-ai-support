import fs from 'node:fs';
import path from 'node:path';
import { sanitizeErrorMessage } from './geminiClient.js';

export function isSuccessfulResult(entry) {
  return Boolean(
    entry &&
      !entry.failed &&
      !entry.error &&
      typeof entry.answer === 'string' &&
      entry.answer.trim().length > 0
  );
}

/**
 * Loads an existing JSON results file if present; returns [] if missing or unreadable.
 */
export function loadExistingResults(filePath) {
  if (!fs.existsSync(filePath)) return [];
  try {
    const raw = fs.readFileSync(filePath, 'utf-8').trim();
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.warn(`[eval] Warning: could not parse ${filePath} (${err.message}); starting fresh for this file.`);
    return [];
  }
}

/**
 * Atomically writes a JSON array to disk via a temporary file + rename so crashes
 * never leave behind truncated/corrupted JSON.
 */
export function saveResultsAtomic(filePath, results) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(results, null, 2), 'utf-8');
  fs.renameSync(tmpPath, filePath);
}

export function buildFailureResult({ question, model, err, latencyS = 0 }) {
  return {
    question,
    answer: null,
    failed: true,
    error: sanitizeErrorMessage(err),
    input_tokens: 0,
    output_tokens: 0,
    latency_s: latencyS,
    model,
    cost_inr: 0,
  };
}

/**
 * Merges a Map<question, result> in the canonical order of `questions`,
 * including only questions that already have a result (success or recorded failure).
 */
export function collectOrderedResults(questions, resultMap) {
  const ordered = [];
  const seen = new Set();
  for (const q of questions) {
    if (seen.has(q)) continue;
    seen.add(q);
    if (resultMap.has(q)) {
      ordered.push(resultMap.get(q));
    }
  }
  return ordered;
}
