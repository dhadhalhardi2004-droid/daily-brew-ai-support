import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { BASELINE_MODEL, RESULTS_DIR, EVAL_DIR, computeCostInr } from './config.js';
import { loadKbRaw } from './kbLoader.js';
import { callGemini } from './geminiClient.js';
import {
  loadExistingResults,
  isSuccessfulResult,
  saveResultsAtomic,
  buildFailureResult,
  collectOrderedResults,
} from './resultStore.js';

// Faithful port of SYSTEM_PROMPT from baseline.py
export const BASELINE_SYSTEM_PROMPT = `You are Brew Buddy, the friendly assistant for Daily Brew coffee.
Answer ONLY using the knowledge base below. If the answer is not in it, say you are not sure and offer to connect the customer to the support team.
Never give medical advice.
KNOWLEDGE BASE:
{kb}
`;

export function buildBaselinePrompt(kbText) {
  return BASELINE_SYSTEM_PROMPT.replace('{kb}', kbText);
}

/**
 * Faithful JS port of baseline.py's answer(question).
 * Sends the entire knowledge base on every request.
 */
export async function answerBaseline(question, { callLlmImpl = callGemini, model = BASELINE_MODEL } = {}) {
  const kb = loadKbRaw();
  const systemPrompt = buildBaselinePrompt(kb);
  const startMs = performance.now();

  const { text, inputTokens, outputTokens } = await callLlmImpl({
    systemPrompt,
    userPrompt: question,
    model,
  });

  const latencyS = Number(((performance.now() - startMs) / 1000).toFixed(2));
  const costInr = Number(computeCostInr(model, inputTokens, outputTokens).toFixed(6));

  return {
    question,
    answer: text,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    latency_s: latencyS,
    model,
    cost_inr: costInr,
  };
}

async function main() {
  const fresh = process.argv.includes('--fresh');
  const questionsPath = path.join(EVAL_DIR, 'questions.txt');
  const questions = fs
    .readFileSync(questionsPath, 'utf-8')
    .split(/\r?\n/)
    .map((q) => q.trim())
    .filter(Boolean);

  const outPath = path.join(RESULTS_DIR, 'results_baseline.json');
  const resultMap = new Map();
  if (!fresh) {
    for (const row of loadExistingResults(outPath)) {
      if (isSuccessfulResult(row)) {
        resultMap.set(row.question, row);
      }
    }
  }

  let failedCount = 0;
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i];
    if (!fresh && isSuccessfulResult(resultMap.get(q))) {
      console.log(`[baseline] [${i + 1}/${questions.length}] Resumed cached result: ${q}`);
      continue;
    }

    console.log(`[baseline] [${i + 1}/${questions.length}] Answering: ${q}`);
    const startMs = performance.now();
    try {
      const res = await answerBaseline(q);
      resultMap.set(q, res);
    } catch (err) {
      failedCount++;
      const latencyS = Number(((performance.now() - startMs) / 1000).toFixed(2));
      const failure = buildFailureResult({ question: q, model: BASELINE_MODEL, err, latencyS });
      resultMap.set(q, failure);
      console.error(`[baseline] Failed on Q${i + 1}: ${failure.error}`);
    }
    saveResultsAtomic(outPath, collectOrderedResults(questions, resultMap));
  }

  console.log(`done: ${resultMap.size}/${questions.length} recorded (${failedCount} failed) -> ${outPath}`);
  if (failedCount > 0) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error('[baseline] Error:', err.message);
    process.exit(1);
  });
}
