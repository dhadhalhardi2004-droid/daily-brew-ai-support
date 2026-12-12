import { getServerlessApp } from '../part-c/src/serverlessApp.js';
import { answerOptimized } from '../part-b/src/optimized.js';
import { loadKbEntriesAsync, invalidateKbCache } from '../part-b/src/kbLoader.js';

function shouldUseInProcessBrewBuddy(env = process.env) {
  const configuredUrl = String(env.BREW_BUDDY_URL || '').trim();
  if (!configuredUrl) return true;
  // On Vercel/serverless, localhost/127.0.0.1 sidecars do not exist
  return /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/i.test(configuredUrl);
}

/**
 * Root deployment boundary bridging Part B (Brew Buddy) and Part C (Express Dashboard)
 * for Vercel Serverless Functions without introducing cross-imports between part-b/ and part-c/.
 */
export async function createVercelHandler({ env = process.env, callLlmImpl = undefined, ...options } = {}) {
  const inProcess = shouldUseInProcessBrewBuddy(env);

  const brewBuddyAnswerFn = inProcess
    ? async ({ question, mode, mongoDb }) => {
        const entries = await loadKbEntriesAsync({ mongoDb });
        const result = await answerOptimized(question, {
          entries,
          ...(callLlmImpl ? { callLlmImpl } : {}),
          ...(mode === 'ticket_reply'
            ? {
                bypassOrderStatus: false,
                systemInstructionAppend:
                  '\nFor an internal support draft, you may use explicit order-record facts included in the user message as factual context. Do not add unstated facts. Never promise a refund, replacement, compensation, completed escalation, or delivery date. Keep the reply concise and editable.',
              }
            : {}),
        });
        const sources = (result.retrieved_ids || [])
          .map((id) => entries.find((e) => e.id === id))
          .filter(Boolean)
          .map((e) => ({
            id: e.id,
            title: e.title || e.text.split(/[.!?]/)[0].slice(0, 96),
            topic: e.topic,
            excerpt: e.text,
          }));
        const count = sources.length;
        return {
          ...result,
          sources,
          relevance_label:
            count >= 2
              ? 'Relevant sources retrieved'
              : count === 1
                ? 'One relevant source retrieved'
                : 'No relevant source',
        };
      }
    : null;

  return getServerlessApp({
    env,
    brewBuddyAnswerFn,
    onKbMutated: () => invalidateKbCache(),
    ...options,
  });
}

export default async function handler(req, res) {
  const app = await createVercelHandler({ env: process.env });
  return app(req, res);
}
