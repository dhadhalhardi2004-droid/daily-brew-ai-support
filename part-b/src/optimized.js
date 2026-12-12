import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { OPTIMIZED_MODEL, RESULTS_DIR, EVAL_DIR, computeCostInr } from './config.js';
import { loadKbEntries, loadKbEntriesAsync, formatEntriesCompact } from './kbLoader.js';
import { createRetriever } from './retriever.js';
import { detectOrderStatusBypass } from './bypass.js';
import { callGemini } from './geminiClient.js';
import {
  loadExistingResults,
  isSuccessfulResult,
  saveResultsAtomic,
  buildFailureResult,
  collectOrderedResults,
} from './resultStore.js';

export const OPTIMIZED_SYSTEM_PROMPT = `You are Brew Buddy, the friendly assistant for Daily Brew coffee.
Answer ONLY using the relevant knowledge-base snippets below. Be concise and helpful.
If the answer is not in the snippets, say you are not sure and offer to connect the customer to the support team.
If the user writes in Hinglish, you may reply in simple English (or clear Hinglish) using only the facts below.
Never give medical advice; for pregnancy, heart conditions, or medication questions, advise consulting a doctor.
KNOWLEDGE BASE SNIPPETS:
{kb}
`;

export function buildOptimizedPrompt(entries) {
  return OPTIMIZED_SYSTEM_PROMPT.replace('{kb}', formatEntriesCompact(entries));
}

/**
 * Optimized Brew Buddy:
 * 1. Deterministic order-status bypass (0 LLM tokens).
 * 2. Top-3 BM25 + Hinglish synonym KB retrieval.
 * 3. Smaller/faster Gemini model configured via GEMINI_OPTIMIZED_MODEL.
 */
export async function answerOptimized(
  question,
  {
    callLlmImpl = callGemini,
    model = OPTIMIZED_MODEL,
    entries = null,
    mongoDb = null,
    kbDir = undefined,
    topK = 3,
    bypassOrderStatus = true,
    systemInstructionAppend = '',
  } = {}
) {
  const startMs = performance.now();

  // Step 1: Safe order-status bypass
  const bypass = detectOrderStatusBypass(question);
  if (bypass.matched && bypassOrderStatus) {
    const latencyS = Number(((performance.now() - startMs) / 1000).toFixed(4));
    return {
      question,
      answer: bypass.answer,
      input_tokens: 0,
      output_tokens: 0,
      latency_s: latencyS,
      model: 'bypass',
      retrieved_ids: [],
      bypassed: true,
      cost_inr: 0,
    };
  }

  // Step 2: Top-K retrieval from structured KB (MongoDB when mongoDb provided, else local JSON)
  const kbEntries = entries || (mongoDb ? await loadKbEntriesAsync({ mongoDb, kbDir }) : loadKbEntries(kbDir));
  const retriever = createRetriever(kbEntries);
  const hits = retriever.retrieve(question, { topK });
  const selectedEntries = hits.map((h) => h.entry);
  const retrievedIds = selectedEntries.map((e) => e.id);

  // Do not ask a general-purpose model to answer outside the supported KB.
  // This deterministic fallback covers off-topic and unsupported questions.
  if (selectedEntries.length === 0) {
    const latencyS = Number(((performance.now() - startMs) / 1000).toFixed(4));
    return {
      question,
      answer: "I'm not sure based on Daily Brew's available information. I can help with Daily Brew coffee, products, or orders, or connect you with the support team.",
      input_tokens: 0,
      output_tokens: 0,
      latency_s: latencyS,
      model: 'fallback',
      retrieved_ids: [],
      bypassed: true,
      cost_inr: 0,
    };
  }

  // Step 3: Call Gemini with compact retrieved snippets
  const systemPrompt = `${buildOptimizedPrompt(selectedEntries)}${systemInstructionAppend}`;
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
    retrieved_ids: retrievedIds,
    bypassed: false,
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

  const outPath = path.join(RESULTS_DIR, 'results_optimized.json');
  const resultMap = new Map();
  if (!fresh) {
    for (const row of loadExistingResults(outPath)) {
      if (isSuccessfulResult(row)) {
        resultMap.set(row.question, row);
      }
    }
  }

  const kbEntries = loadKbEntries();
  let failedCount = 0;
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i];
    if (!fresh && isSuccessfulResult(resultMap.get(q))) {
      console.log(`[optimized] [${i + 1}/${questions.length}] Resumed cached result: ${q}`);
      continue;
    }

    console.log(`[optimized] [${i + 1}/${questions.length}] Answering: ${q}`);
    const startMs = performance.now();
    try {
      const res = await answerOptimized(q, { entries: kbEntries });
      resultMap.set(q, res);
    } catch (err) {
      failedCount++;
      const latencyS = Number(((performance.now() - startMs) / 1000).toFixed(2));
      const failure = buildFailureResult({ question: q, model: OPTIMIZED_MODEL, err, latencyS });
      resultMap.set(q, failure);
      console.error(`[optimized] Failed on Q${i + 1}: ${failure.error}`);
    }
    saveResultsAtomic(outPath, collectOrderedResults(questions, resultMap));
  }

  console.log(`done: ${resultMap.size}/${questions.length} recorded (${failedCount} failed) -> ${outPath}`);
  if (failedCount > 0) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error('[optimized] Error:', err.message);
    process.exit(1);
  });
}
