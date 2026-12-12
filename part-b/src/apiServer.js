import 'dotenv/config';
import express from 'express';
import { MongoClient } from 'mongodb';
import { timingSafeEqual } from 'node:crypto';
import { answerOptimized } from './optimized.js';
import { loadKbEntriesAsync } from './kbLoader.js';
import { sanitizeErrorMessage } from './geminiClient.js';

export function createBrewBuddyApp({ mongoDb = null, kbDir = undefined, callLlmImpl = undefined } = {}) {
  const app = express();
  app.use(express.json({ limit: '8kb' }));

  app.use((req, res, next) => {
    const expected = process.env.BREW_BUDDY_INTERNAL_TOKEN || '';
    const supplied = req.get('x-dailybrew-internal-token') || '';
    const authorized =
      expected.length === supplied.length &&
      expected.length > 0 &&
      timingSafeEqual(Buffer.from(expected), Buffer.from(supplied));
    if (!authorized) return res.status(401).json({ error: 'Unauthorized service request.' });
    next();
  });

  app.get('/health', (_req, res) =>
    res.json({ ok: true, service: 'brew-buddy', kbSource: mongoDb ? 'mongo' : 'filesystem' })
  );

  app.post('/answer', async (req, res) => {
    const question = typeof req.body?.question === 'string' ? req.body.question.trim() : '';
    const mode = req.body?.mode === 'ticket_reply' ? 'ticket_reply' : 'customer';
    if (!question || question.length > 1000) {
      return res.status(400).json({ error: 'Question must be between 1 and 1,000 characters.' });
    }
    try {
      const options = {
        mongoDb,
        kbDir,
        ...(callLlmImpl ? { callLlmImpl } : {}),
        ...(mode === 'ticket_reply'
          ? {
              bypassOrderStatus: false,
              systemInstructionAppend:
                '\nFor an internal support draft, you may use explicit order-record facts included in the user message as factual context. Do not add unstated facts. Never promise a refund, replacement, compensation, completed escalation, or delivery date. Keep the reply concise and editable.',
            }
          : {}),
      };
      const entries = await loadKbEntriesAsync({ mongoDb, kbDir, cacheTtlMs: 0 });
      const result = await answerOptimized(question, { ...options, entries });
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
      res.json({
        ...result,
        sources,
        relevance_label:
          count >= 2 ? 'Relevant sources retrieved' : count === 1 ? 'One relevant source retrieved' : 'No relevant source',
      });
    } catch (err) {
      res.status(502).json({ error: sanitizeErrorMessage(err) });
    }
  });

  return app;
}

async function start() {
  const backend = (process.env.DB_BACKEND || 'sqlite').trim().toLowerCase();
  let client = null;
  let mongoDb = null;

  if (backend === 'mongo') {
    const uri = (process.env.MONGODB_URI || '').trim();
    const dbName = (process.env.MONGODB_DB_NAME || 'dailybrew').trim();
    if (!uri) {
      throw new Error('MONGODB_URI is required for Brew Buddy when DB_BACKEND=mongo.');
    }
    client = new MongoClient(uri, { maxPoolSize: 5, serverSelectionTimeoutMS: 5000 });
    await client.connect();
    mongoDb = client.db(dbName);
    await mongoDb.command({ ping: 1 });
  }

  const app = createBrewBuddyApp({ mongoDb });
  const port = Number(process.env.BREW_BUDDY_PORT || 3101);
  const server = app.listen(port, '127.0.0.1', () =>
    console.log(`Brew Buddy service listening on 127.0.0.1:${port} (kb=${mongoDb ? 'mongo' : 'filesystem'})`)
  );

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () =>
      server.close(async () => {
        if (client) await client.close().catch(() => {});
        process.exit(0);
      })
    );
  }
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  start().catch((err) => {
    console.error('[brew-buddy] Failed to start:', err.message);
    process.exit(1);
  });
}
