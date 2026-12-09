import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  BASELINE_MODEL,
  OPTIMIZED_MODEL,
  EVAL_DIR,
  RESULTS_DIR,
  USD_TO_INR,
  MODEL_PRICING_USD_PER_M,
} from '../part-b/src/config.js';
import { answerBaseline } from '../part-b/src/baseline.js';
import { answerOptimized } from '../part-b/src/optimized.js';
import { loadKbEntries } from '../part-b/src/kbLoader.js';
import {
  loadExistingResults,
  isSuccessfulResult,
  saveResultsAtomic,
  buildFailureResult,
  collectOrderedResults,
} from '../part-b/src/resultStore.js';

export function summarizeResults(label, rows) {
  const completed = rows.filter((r) => !r.failed);
  const failedCount = rows.length - completed.length;
  const n = completed.length || 1;
  const avgInput = completed.reduce((s, r) => s + r.input_tokens, 0) / n;
  const avgOutput = completed.reduce((s, r) => s + r.output_tokens, 0) / n;
  const avgLatency = completed.reduce((s, r) => s + r.latency_s, 0) / n;
  const totalCostInr = completed.reduce((s, r) => s + r.cost_inr, 0);
  const estPer1000Inr = (totalCostInr / n) * 1000;

  return {
    version: label,
    count: rows.length,
    completedCount: completed.length,
    failedCount,
    avgInputTokens: completed.length ? Number(avgInput.toFixed(1)) : 0,
    avgOutputTokens: completed.length ? Number(avgOutput.toFixed(1)) : 0,
    estCostPer1000Inr: completed.length ? Number(estPer1000Inr.toFixed(2)) : 0,
    avgLatencyS: completed.length ? Number(avgLatency.toFixed(2)) : 0,
  };
}

export function formatMarkdownTable(baselineSummary, optimizedSummary) {
  const totalQ = baselineSummary.count || 15;
  const baseStatus = baselineSummary.failedCount > 0 ? ` (${baselineSummary.completedCount}/${totalQ} ok)` : '';
  const optStatus = optimizedSummary.failedCount > 0 ? ` (${optimizedSummary.completedCount}/${totalQ} ok)` : '';

  const lines = [
    '| Version | Avg input tokens | Avg output tokens | Est. cost per 1,000 questions (₹) | Avg latency (s) | Good answers (out of 15) |',
    '|---|---:|---:|---:|---:|---:|',
    `| Baseline (${BASELINE_MODEL})${baseStatus} | ${baselineSummary.avgInputTokens} | ${baselineSummary.avgOutputTokens} | ₹${baselineSummary.estCostPer1000Inr} | ${baselineSummary.avgLatencyS} | _score vs eval/expected.md_ |`,
    `| Optimized (${OPTIMIZED_MODEL} + BM25 + Bypass)${optStatus} | ${optimizedSummary.avgInputTokens} | ${optimizedSummary.avgOutputTokens} | ₹${optimizedSummary.estCostPer1000Inr} | ${optimizedSummary.avgLatencyS} | _score vs eval/expected.md_ |`,
  ];
  return lines.join('\n');
}

/**
 * Runs baseline and optimized evaluations with incremental saves and resume support.
 */
export async function runEvaluation({
  questions,
  resultsDir = RESULTS_DIR,
  kbEntries = null,
  resume = true,
  answerBaselineImpl = answerBaseline,
  answerOptimizedImpl = answerOptimized,
  logger = console,
} = {}) {
  const entries = kbEntries || loadKbEntries();
  const baseOut = path.join(resultsDir, 'results_baseline.json');
  const optOut = path.join(resultsDir, 'results_optimized.json');

  const baselineMap = new Map();
  const optimizedMap = new Map();

  if (resume) {
    for (const row of loadExistingResults(baseOut)) {
      if (isSuccessfulResult(row)) {
        baselineMap.set(row.question, row);
      }
    }
    for (const row of loadExistingResults(optOut)) {
      if (isSuccessfulResult(row)) {
        optimizedMap.set(row.question, row);
      }
    }
  }

  let baseResumed = 0;
  let optResumed = 0;
  let baseFailed = 0;
  let optFailed = 0;

  for (let i = 0; i < questions.length; i++) {
    const q = questions[i];
    logger.log(`\n[${i + 1}/${questions.length}] ${q}`);

    // 1. Baseline
    let baseResult;
    if (resume && isSuccessfulResult(baselineMap.get(q))) {
      baseResult = baselineMap.get(q);
      baseResumed++;
      logger.log(`  Baseline: [resumed] in=${baseResult.input_tokens}, out=${baseResult.output_tokens}`);
    } else {
      const startMs = performance.now();
      try {
        baseResult = await answerBaselineImpl(q);
        baselineMap.set(q, baseResult);
        logger.log(
          `  Baseline: in=${baseResult.input_tokens}, out=${baseResult.output_tokens}, ${baseResult.latency_s}s`
        );
      } catch (err) {
        baseFailed++;
        const latencyS = Number(((performance.now() - startMs) / 1000).toFixed(2));
        baseResult = buildFailureResult({ question: q, model: BASELINE_MODEL, err, latencyS });
        baselineMap.set(q, baseResult);
        logger.error(`  Baseline FAILED on Q${i + 1}: ${baseResult.error}`);
      }
      saveResultsAtomic(baseOut, collectOrderedResults(questions, baselineMap));
    }

    // 2. Optimized
    let optResult;
    if (resume && isSuccessfulResult(optimizedMap.get(q))) {
      optResult = optimizedMap.get(q);
      optResumed++;
      logger.log(`  Optimized: [resumed] in=${optResult.input_tokens}, out=${optResult.output_tokens} (${optResult.model})`);
    } else {
      const startMs = performance.now();
      try {
        optResult = await answerOptimizedImpl(q, { entries });
        optimizedMap.set(q, optResult);
        logger.log(
          `  Optimized: in=${optResult.input_tokens}, out=${optResult.output_tokens}, ${optResult.latency_s}s (${optResult.model})`
        );
      } catch (err) {
        optFailed++;
        const latencyS = Number(((performance.now() - startMs) / 1000).toFixed(2));
        optResult = buildFailureResult({ question: q, model: OPTIMIZED_MODEL, err, latencyS });
        optimizedMap.set(q, optResult);
        logger.error(`  Optimized FAILED on Q${i + 1}: ${optResult.error}`);
      }
      saveResultsAtomic(optOut, collectOrderedResults(questions, optimizedMap));
    }
  }

  const baselineResults = collectOrderedResults(questions, baselineMap);
  const optimizedResults = collectOrderedResults(questions, optimizedMap);
  saveResultsAtomic(baseOut, baselineResults);
  saveResultsAtomic(optOut, optimizedResults);

  const baseSummary = summarizeResults('Baseline', baselineResults);
  const optSummary = summarizeResults('Optimized', optimizedResults);

  return {
    baselineResults,
    optimizedResults,
    baseSummary,
    optSummary,
    stats: { baseResumed, optResumed, baseFailed, optFailed },
    paths: { baseOut, optOut },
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

  console.log(`Running Part B evaluation across ${questions.length} questions (resume=${!fresh})...`);
  console.log(`Baseline model: ${BASELINE_MODEL} | Optimized model: ${OPTIMIZED_MODEL} | USD->INR: ${USD_TO_INR}`);

  const { baseSummary, optSummary, stats, paths } = await runEvaluation({
    questions,
    resume: !fresh,
  });

  console.log('\n=== Comparison Summary ===');
  console.log(formatMarkdownTable(baseSummary, optSummary));
  console.log('\nPricing rates used (USD per 1M tokens):', MODEL_PRICING_USD_PER_M);
  console.log(
    `Resumed: baseline=${stats.baseResumed}, optimized=${stats.optResumed} | ` +
      `Failed: baseline=${stats.baseFailed}, optimized=${stats.optFailed}`
  );
  console.log(`Saved:\n- ${paths.baseOut}\n- ${paths.optOut}`);

  if (stats.baseFailed > 0 || stats.optFailed > 0) {
    console.warn('\nSome questions failed. Re-run `npm run eval` to resume only failed/missing questions.');
    process.exitCode = 1;
  } else {
    console.log('All questions completed! Review answers against eval/expected.md to score quality.');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error('[eval] Error:', err.message);
    process.exit(1);
  });
}
