import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const ROOT_DIR = path.resolve(__dirname, '../..');
export const KB_DIR = path.join(ROOT_DIR, 'kb');
export const EVAL_DIR = path.join(ROOT_DIR, 'eval');
export const RESULTS_DIR = path.join(ROOT_DIR, 'part-b', 'results');

export const BASELINE_MODEL = process.env.GEMINI_BASELINE_MODEL || 'gemini-3.5-flash';
export const OPTIMIZED_MODEL = process.env.GEMINI_OPTIMIZED_MODEL || 'gemini-3.5-flash-lite';
export const USD_TO_INR = Number(process.env.USD_TO_INR || 85);

/**
 * Gemini Developer API pricing (USD per 1,000,000 tokens).
 * Source: https://ai.google.dev/gemini-api/docs/pricing
 */
export const MODEL_PRICING_USD_PER_M = {
  'gemini-3.5-flash-lite': { input: 0.30, output: 2.50 },
  'gemini-3.5-flash': { input: 1.50, output: 9.00 },
  'gemini-2.5-flash-lite': { input: 0.10, output: 0.40 },
  'gemini-2.5-flash': { input: 0.30, output: 2.50 },
  'gemini-2.5-pro': { input: 1.25, output: 10.00 },
};

/**
 * Compute estimated API cost in INR for a single call or aggregate token counts.
 */
export function computeCostInr(model, inputTokens, outputTokens, usdToInr = USD_TO_INR) {
  if (!model || model === 'bypass' || (inputTokens === 0 && outputTokens === 0)) {
    return 0;
  }
  const rates = MODEL_PRICING_USD_PER_M[model] || MODEL_PRICING_USD_PER_M['gemini-2.5-flash'];
  const usd = (inputTokens / 1_000_000) * rates.input + (outputTokens / 1_000_000) * rates.output;
  return usd * usdToInr;
}
