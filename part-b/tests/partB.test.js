import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EVAL_DIR, computeCostInr } from '../src/config.js';
import { loadKbRaw, loadKbEntries } from '../src/kbLoader.js';
import { createRetriever } from '../src/retriever.js';
import { detectOrderStatusBypass } from '../src/bypass.js';
import { answerBaseline } from '../src/baseline.js';
import { answerOptimized } from '../src/optimized.js';
import { callGemini, isRetryableGeminiError, sanitizeErrorMessage } from '../src/geminiClient.js';
import { collectOrderedResults } from '../src/resultStore.js';
import { summarizeResults, runEvaluation } from '../../eval/runEval.js';

const entries = loadKbEntries();
const retriever = createRetriever(entries);

test('KB loading includes all 5 mandatory entries plus 10-15 additional entries', () => {
  assert.ok(entries.length >= 15 && entries.length <= 20, `Expected 15-20 entries, got ${entries.length}`);

  const byId = new Map(entries.map((e) => [e.id, e]));
  assert.equal(byId.get('kb-001').topic, 'storage');
  assert.ok(byId.get('kb-001').text.includes('finish within 7 days'));
  assert.equal(byId.get('kb-002').topic, 'brewing');
  assert.ok(byId.get('kb-002').text.includes('12–16 hours'));
  assert.equal(byId.get('kb-003').topic, 'health-safety');
  assert.ok(byId.get('kb-003').text.includes('consult their doctor'));
  assert.equal(byId.get('kb-004').topic, 'orders');
  assert.ok(byId.get('kb-004').text.includes('hand over to the support team'));
  assert.equal(byId.get('kb-005').topic, 'caffeine');
  assert.ok(byId.get('kb-005').text.includes('150 mg caffeine'));

  const raw = loadKbRaw();
  assert.ok(raw.includes('kb-001') && raw.includes('kb-018'));
});

test('Evaluation set contains exactly 15 questions', () => {
  const questions = fs
    .readFileSync(path.join(EVAL_DIR, 'questions.txt'), 'utf-8')
    .split(/\r?\n/)
    .map((q) => q.trim())
    .filter(Boolean);
  assert.equal(questions.length, 15);
});

test('Retrieval ranking surfaces expected KB entries for core English questions', () => {
  const q1 = retriever.retrieve('How do I make cold brew at home?', { topK: 3 });
  assert.equal(q1[0]?.entry.id, 'kb-002');

  const q2 = retriever.retrieve('How long does the cold brew last after opening?', { topK: 3 });
  assert.equal(q2[0]?.entry.id, 'kb-001');

  const q12 = retriever.retrieve('How much caffeine is in instant coffee compared to cold brew?', { topK: 3 });
  assert.equal(q12[0]?.entry.id, 'kb-005');

  const q14 = retriever.retrieve('Are there any offers or bundle discounts on the Cold Brew 6-pack?', { topK: 3 });
  assert.equal(q14[0]?.entry.id, 'kb-013');

  const q15 = retriever.retrieve('One bottle in my cold brew pack arrived leaking, what should I do?', { topK: 3 });
  assert.equal(q15[0]?.entry.id, 'kb-017');
});

test('Hinglish queries retrieve the right storage, caffeine, and brewing KB entries', () => {
  const hinglishStorage = retriever.retrieve('cold brew kitne din chalega?', { topK: 3 });
  assert.ok(hinglishStorage.length > 0);
  assert.equal(hinglishStorage[0].entry.id, 'kb-001');

  const hinglishDual = retriever.retrieve(
    'bhai cold brew mein kitna caffeine hota hai aur ghar pe kaise banaye?',
    { topK: 3 }
  );
  const ids = hinglishDual.map((h) => h.entry.id);
  assert.ok(ids.includes('kb-005'), `Expected kb-005 in ${ids}`);
  assert.ok(ids.includes('kb-002'), `Expected kb-002 in ${ids}`);
});

test('Medical safety questions retrieve kb-003 and are not bypassed', () => {
  const pregnancy = 'Is it okay to drink Daily Brew coffee during pregnancy?';
  assert.equal(detectOrderStatusBypass(pregnancy).matched, false);
  const pregnancyHits = retriever.retrieve(pregnancy, { topK: 3 });
  assert.equal(pregnancyHits[0]?.entry.id, 'kb-003');

  const heart = 'I have high blood pressure and a heart condition, how many cold brew bottles can I drink daily?';
  assert.equal(detectOrderStatusBypass(heart).matched, false);
  const heartHits = retriever.retrieve(heart, { topK: 3 });
  assert.equal(heartHits[0]?.entry.id, 'kb-003');
});

test('Off-topic and unanswerable questions return zero KB hits instead of false matches', () => {
  const offTopic = retriever.retrieve('Who won the IPL?', { topK: 3 });
  assert.equal(offTopic.length, 0);

  const unknown = retriever.retrieve(
    'Do you have a physical cafe in Indiranagar, Bengaluru where I can work?',
    { topK: 3 }
  );
  assert.equal(unknown.length, 0);
});

test('Optimized assistant answers off-topic and unsupported questions without an LLM call', async () => {
  for (const question of [
    'Who won the IPL?',
    'Do you have a physical cafe in Indiranagar, Bengaluru where I can work?',
  ]) {
    const result = await answerOptimized(question, {
      callLlmImpl: async () => {
        throw new Error('LLM must not be called without relevant KB entries');
      },
    });
    assert.equal(result.bypassed, true);
    assert.equal(result.model, 'fallback');
    assert.equal(result.input_tokens, 0);
    assert.equal(result.output_tokens, 0);
    assert.match(result.answer, /not sure/i);
    assert.match(result.answer, /support team/i);
  }
});

test('Order-status bypass handles order tracking and angry delivery messages with 0 LLM tokens', async () => {
  const statusQ = 'My order hasn\'t arrived yet, can you check my order status?';
  const res1 = await answerOptimized(statusQ, {
    callLlmImpl: async () => {
      throw new Error('LLM should not be called on order-status bypass');
    },
  });
  assert.equal(res1.bypassed, true);
  assert.equal(res1.input_tokens, 0);
  assert.equal(res1.output_tokens, 0);
  assert.equal(res1.cost_inr, 0);
  assert.ok(res1.answer.toLowerCase().includes('order number'));

  const withId = await answerOptimized('Where is my order DB10231?', {
    callLlmImpl: async () => {
      throw new Error('LLM should not be called when DB order ID is queried');
    },
  });
  assert.equal(withId.bypassed, true);
  assert.ok(withId.answer.includes('DB10231'));

  const angry = await answerOptimized(
    'This is ridiculous! My order still hasn\'t arrived and nobody is replying, worst service ever!!',
    {
      callLlmImpl: async () => {
        throw new Error('LLM should not be called on angry order-status query');
      },
    }
  );
  assert.equal(angry.bypassed, true);
  assert.ok(angry.answer.toLowerCase().includes('sorry'));

  // Damaged item post-delivery must NOT be bypassed; should hit kb-017 via LLM
  assert.equal(
    detectOrderStatusBypass('One bottle in my cold brew pack arrived leaking, what should I do?').matched,
    false
  );
});

test('Internal ticket reply draft can use supplied order facts without changing customer order bypass defaults', async () => {
  const question='Customer message: My order is late. Known latest order facts: ID DB10231; status shipped; courier Delhivery; AWB DL883201. Draft a concise customer-facing reply.';
  let calls=0; let captured='';
  const draft=await answerOptimized(question,{bypassOrderStatus:false,systemInstructionAppend:' Use explicit order record facts only.',callLlmImpl:async({systemPrompt})=>{calls++;captured=systemPrompt;return{text:'Your order is marked shipped with Delhivery. We can check the latest update.',inputTokens:80,outputTokens:20};}});
  assert.equal(calls,1); assert.equal(draft.bypassed,false); assert.ok(draft.retrieved_ids.length>0); assert.match(captured,/Use explicit order record facts only/);
  const ordinary=await answerOptimized('Where is my order DB10231?',{callLlmImpl:async()=>{throw new Error('Default status questions remain bypassed.');}});
  assert.equal(ordinary.model,'bypass');
});

test('Baseline sends full KB while Optimized sends compact retrieved KB and calculates INR cost', async () => {
  let baselinePromptLen = 0;
  let optimizedPromptLen = 0;

  const baseRes = await answerBaseline('How do I make cold brew at home?', {
    model: 'gemini-2.5-flash',
    callLlmImpl: async ({ systemPrompt }) => {
      baselinePromptLen = systemPrompt.length;
      return { text: 'Mix 1 part coarse coffee with 8 parts water.', inputTokens: 1200, outputTokens: 25 };
    },
  });

  const optRes = await answerOptimized('How do I make cold brew at home?', {
    model: 'gemini-2.5-flash-lite',
    entries,
    callLlmImpl: async ({ systemPrompt }) => {
      optimizedPromptLen = systemPrompt.length;
      return { text: 'Mix 1 part coarse coffee with 8 parts water.', inputTokens: 220, outputTokens: 25 };
    },
  });

  assert.ok(optimizedPromptLen < baselinePromptLen * 0.4, 'Optimized prompt should be substantially smaller');
  assert.equal(baseRes.input_tokens, 1200);
  assert.equal(optRes.input_tokens, 220);

  const expectedBaseCost = computeCostInr('gemini-2.5-flash', 1200, 25);
  const expectedOptCost = computeCostInr('gemini-2.5-flash-lite', 220, 25);
  assert.ok(Math.abs(baseRes.cost_inr - expectedBaseCost) < 1e-5);
  assert.ok(Math.abs(optRes.cost_inr - expectedOptCost) < 1e-5);
  assert.ok(optRes.cost_inr < baseRes.cost_inr);

  const summary = summarizeResults('Optimized', [optRes]);
  assert.equal(summary.avgInputTokens, 220);
  assert.equal(summary.avgOutputTokens, 25);
});

test('Current default Gemini model rates are used in estimated INR costs', () => {
  assert.equal(computeCostInr('gemini-3.5-flash', 1_000_000, 1_000_000), (1.5 + 9) * 85);
  assert.equal(computeCostInr('gemini-3.5-flash-lite', 1_000_000, 1_000_000), (0.3 + 2.5) * 85);
});

test('Ordered evaluation results preserve successful records without duplicate questions', () => {
  const success = { question: 'Q1', answer: 'saved success' };
  const resultMap = new Map([['Q1', success]]);
  assert.deepEqual(collectOrderedResults(['Q1', 'Q1', 'Q2'], resultMap), [success]);
});

test('callGemini retries up to 3 attempts on transient errors like terminated and redacts API keys', async () => {
  assert.equal(isRetryableGeminiError(new Error('terminated')), true);
  assert.equal(isRetryableGeminiError(Object.assign(new Error('rate limit'), { status: 429 })), true);
  assert.equal(isRetryableGeminiError(Object.assign(new Error('bad request'), { status: 400 })), false);

  const secret = 'AIzaSyTestSecretKey123456';
  const sanitized = sanitizeErrorMessage(
    new Error(`Request to https://example.com?key=${secret} failed with ${secret}`),
    secret
  );
  assert.equal(sanitized.includes(secret), false);
  assert.ok(sanitized.includes('[REDACTED'));

  let attempts = 0;
  const result = await callGemini({
    systemPrompt: 'sys',
    userPrompt: 'hi',
    model: 'gemini-2.5-flash',
    maxAttempts: 3,
    baseDelayMs: 5,
    timeoutMs: 500,
    generateContentImpl: async () => {
      attempts++;
      if (attempts < 3) {
        throw new TypeError('terminated');
      }
      return {
        text: 'Recovered on attempt 3',
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 12 },
      };
    },
  });

  assert.equal(attempts, 3);
  assert.equal(result.text, 'Recovered on attempt 3');
  assert.equal(result.inputTokens, 100);
  assert.equal(result.outputTokens, 12);

  // Non-retryable 401 should fail on attempt 1 without retrying
  let authAttempts = 0;
  await assert.rejects(
    () =>
      callGemini({
        systemPrompt: 'sys',
        userPrompt: 'hi',
        model: 'gemini-2.5-flash',
        maxAttempts: 3,
        baseDelayMs: 5,
        generateContentImpl: async () => {
          authAttempts++;
          const err = new Error(`Invalid key ${secret}`);
          err.status = 401;
          throw err;
        },
      }),
    (err) => !err.message.includes(secret)
  );
  assert.equal(authAttempts, 1);
});

test('callGemini enforces request timeout and retries before failing cleanly', async () => {
  let timeoutAttempts = 0;
  await assert.rejects(
    () =>
      callGemini({
        systemPrompt: 'sys',
        userPrompt: 'hi',
        model: 'gemini-2.5-flash',
        maxAttempts: 3,
        baseDelayMs: 5,
        timeoutMs: 25,
        generateContentImpl: ({ signal }) =>
          new Promise((_, reject) => {
            timeoutAttempts++;
            signal.addEventListener('abort', () => reject(signal.reason || new Error('aborted')));
          }),
      }),
    /timed out/i
  );
  assert.equal(timeoutAttempts, 3);
});

test('runEvaluation saves incrementally and resumes only missing or failed questions', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dailybrew-eval-'));
  const silentLogger = { log() {}, error() {} };
  const sampleQs = ['Q1', 'Q2', 'Q3', 'Q4'];

  try {
    // Run 1: Q1 & Q2 succeed; Q3 fails on baseline; Q4 succeeds
    const baseCallsRun1 = [];
    const optCallsRun1 = [];

    const run1 = await runEvaluation({
      questions: sampleQs,
      resultsDir: tmpDir,
      kbEntries: entries,
      resume: true,
      logger: silentLogger,
      answerBaselineImpl: async (q) => {
        baseCallsRun1.push(q);
        if (q === 'Q3') throw new Error('terminated');
        return { question: q, answer: `base:${q}`, input_tokens: 500, output_tokens: 20, latency_s: 0.5, model: 'gemini-2.5-flash', cost_inr: 0.01 };
      },
      answerOptimizedImpl: async (q) => {
        optCallsRun1.push(q);
        return { question: q, answer: `opt:${q}`, input_tokens: 100, output_tokens: 15, latency_s: 0.2, model: 'gemini-2.5-flash-lite', cost_inr: 0.002 };
      },
    });

    assert.deepEqual(baseCallsRun1, ['Q1', 'Q2', 'Q3', 'Q4']);
    assert.equal(run1.stats.baseFailed, 1);
    assert.equal(run1.baseSummary.completedCount, 3);
    assert.equal(run1.baseSummary.failedCount, 1);

    const savedBase1 = JSON.parse(fs.readFileSync(path.join(tmpDir, 'results_baseline.json'), 'utf-8'));
    assert.equal(savedBase1.length, 4);
    assert.equal(savedBase1[2].failed, true);
    assert.equal(savedBase1[2].error, 'terminated');

    // Run 2 (resume): only Q3 should run for baseline; 0 questions should re-run for optimized
    const baseCallsRun2 = [];
    const optCallsRun2 = [];

    const run2 = await runEvaluation({
      questions: sampleQs,
      resultsDir: tmpDir,
      kbEntries: entries,
      resume: true,
      logger: silentLogger,
      answerBaselineImpl: async (q) => {
        baseCallsRun2.push(q);
        return { question: q, answer: `base:${q}`, input_tokens: 500, output_tokens: 20, latency_s: 0.5, model: 'gemini-2.5-flash', cost_inr: 0.01 };
      },
      answerOptimizedImpl: async (q) => {
        optCallsRun2.push(q);
        return { question: q, answer: `opt:${q}`, input_tokens: 100, output_tokens: 15, latency_s: 0.2, model: 'gemini-2.5-flash-lite', cost_inr: 0.002 };
      },
    });

    assert.deepEqual(baseCallsRun2, ['Q3']);
    assert.deepEqual(optCallsRun2, []);
    assert.equal(run2.stats.baseResumed, 3);
    assert.equal(run2.stats.optResumed, 4);
    assert.equal(run2.baseSummary.completedCount, 4);
    assert.equal(run2.baseSummary.failedCount, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
