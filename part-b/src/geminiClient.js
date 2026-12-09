import { GoogleGenAI } from '@google/genai';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const DEFAULT_TIMEOUT_MS = Number(process.env.GEMINI_TIMEOUT_MS || 30_000);
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_BASE_DELAY_MS = 1000;

const RETRYABLE_STATUS_CODES = new Set([408, 429, 500, 502, 503, 504]);
const NON_RETRYABLE_STATUS_CODES = new Set([400, 401, 403, 404]);

const TRANSIENT_PATTERNS = [
  'terminated',
  'abort',
  'timeout',
  'timed out',
  'etimedout',
  'econnreset',
  'econnrefused',
  'enotfound',
  'ehostunreach',
  'epipe',
  'fetch failed',
  'socket hang up',
  'other side closed',
  'premature close',
  'und_err',
  'unavailable',
  'resource_exhausted',
  'overloaded',
  'rate limit',
  'too many requests',
  '503',
  '429',
  '502',
  '504',
];

/**
 * Removes any API key or query-string secret from error strings before logging.
 */
export function sanitizeErrorMessage(err, apiKey = process.env.GEMINI_API_KEY) {
  const parts = [];
  if (err?.message) {
    parts.push(String(err.message));
  } else if (err) {
    parts.push(String(err));
  } else {
    parts.push('Unknown error');
  }

  const causeMsg = err?.cause?.message || err?.cause?.code;
  if (causeMsg && !parts[0].includes(String(causeMsg))) {
    parts.push(`cause: ${causeMsg}`);
  }

  let combined = parts.join(' | ');
  if (apiKey && apiKey.length >= 6) {
    combined = combined.split(apiKey).join('[REDACTED]');
  }
  combined = combined
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, '[REDACTED_KEY]')
    .replace(/([?&]key=)[^&\s"']+/gi, '$1[REDACTED]')
    .replace(/(x-goog-api-key["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, '$1[REDACTED]');

  return combined;
}

/**
 * Returns true if an error is transient (rate limit, 5xx, network drop, terminated stream, timeout).
 */
export function isRetryableGeminiError(err) {
  const status = Number(err?.status ?? err?.statusCode ?? err?.code);
  if (NON_RETRYABLE_STATUS_CODES.has(status)) {
    return false;
  }
  if (RETRYABLE_STATUS_CODES.has(status)) {
    return true;
  }

  const code = String(err?.code || err?.cause?.code || '').toLowerCase();
  const name = String(err?.name || '').toLowerCase();
  const message = `${err?.message || ''} ${err?.cause?.message || ''}`.toLowerCase();
  const combined = `${name} ${code} ${message}`;

  return TRANSIENT_PATTERNS.some((pattern) => combined.includes(pattern));
}

async function defaultGenerateContent({ ai, model, userPrompt, systemPrompt, temperature, timeoutMs, signal }) {
  return ai.models.generateContent({
    model,
    contents: userPrompt,
    config: {
      systemInstruction: systemPrompt,
      temperature,
      abortSignal: signal,
      httpOptions: { timeout: timeoutMs },
    },
  });
}

/**
 * Calls the Gemini API using @google/genai with request timeout and exponential-backoff retries.
 * @returns {Promise<{ text: string, inputTokens: number, outputTokens: number, model: string }>}
 */
export async function callGemini({
  systemPrompt,
  userPrompt,
  model,
  temperature = 0.2,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  baseDelayMs = DEFAULT_BASE_DELAY_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  generateContentImpl = null,
}) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!generateContentImpl && (!apiKey || apiKey === 'your_gemini_api_key_here')) {
    throw new Error(
      'GEMINI_API_KEY is missing or unset. Copy .env.example to .env and add your real Gemini API key.'
    );
  }

  const ai = generateContentImpl ? null : new GoogleGenAI({ apiKey });
  const invoke = generateContentImpl || ((opts) => defaultGenerateContent({ ai, ...opts }));

  let lastErr;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    let timerId;

    try {
      const timeoutPromise = new Promise((_, reject) => {
        timerId = setTimeout(() => {
          const timeoutErr = new Error(`Gemini request timed out after ${timeoutMs}ms`);
          timeoutErr.code = 'ETIMEDOUT';
          controller.abort(timeoutErr);
          reject(timeoutErr);
        }, timeoutMs);
      });

      const response = await Promise.race([
        invoke({
          model,
          userPrompt,
          systemPrompt,
          temperature,
          timeoutMs,
          signal: controller.signal,
        }),
        timeoutPromise,
      ]);

      const text = (response?.text || '').trim();
      const inputTokens = response?.usageMetadata?.promptTokenCount ?? 0;
      const outputTokens = response?.usageMetadata?.candidatesTokenCount ?? 0;

      return { text, inputTokens, outputTokens, model };
    } catch (err) {
      lastErr = err;
      const cleanMessage = sanitizeErrorMessage(err, apiKey);
      const retryable = isRetryableGeminiError(err);

      if (retryable && attempt < maxAttempts) {
        const delayMs = baseDelayMs * 2 ** (attempt - 1);
        console.warn(
          `[gemini] Attempt ${attempt}/${maxAttempts} failed (${model}): ${cleanMessage}. Retrying in ${delayMs}ms...`
        );
        await sleep(delayMs);
        continue;
      }

      const wrapped = new Error(cleanMessage);
      wrapped.status = err?.status;
      wrapped.code = err?.code;
      wrapped.retryable = retryable;
      throw wrapped;
    } finally {
      clearTimeout(timerId);
    }
  }

  throw new Error(sanitizeErrorMessage(lastErr, apiKey));
}
