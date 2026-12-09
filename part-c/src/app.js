import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createOrdersRouter } from './routes/orders.js';
import { createTicketsRouter } from './routes/tickets.js';
import { createFlagsRouter } from './routes/flags.js';
import { createIntelligenceRouter } from './routes/intelligence.js';
import { createAuthRouter, ensureInitialUsers, requireAuth } from './routes/auth.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, '../public');

export function createApp(db, { getReferenceDate = () => new Date(), authDisabledForTests = false } = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '32kb' }));
  if (!authDisabledForTests) ensureInitialUsers(db);
  app.get('/login', (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'login.html')));
  app.get('/login.html', (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'login.html')));
  app.get('/', (req, res, next) => {
    if (authDisabledForTests) return res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
    return requireAuth(db)(req, res, (err) => err ? next(err) : res.sendFile(path.join(PUBLIC_DIR, 'index.html')));
  });
  app.get('/index.html', (req, res) => {
    if (authDisabledForTests) return res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
    return requireAuth(db)(req, res, (err) => err ? res.status(500).end() : res.sendFile(path.join(PUBLIC_DIR, 'index.html')));
  });
  app.use(express.static(PUBLIC_DIR, { index: false }));

  app.use('/api/auth', createAuthRouter(db));
  if (!authDisabledForTests) app.use('/api', requireAuth(db));

  app.get('/api/health', (_req, res) => {
    const ordersCount = db.prepare('SELECT COUNT(*) AS cnt FROM orders').get().cnt;
    const ticketsCount = db.prepare('SELECT COUNT(*) AS cnt FROM tickets').get().cnt;
    const openTicketsCount = db
      .prepare("SELECT COUNT(*) AS cnt FROM tickets WHERE status = 'open'")
      .get().cnt;

    res.json({
      ok: true,
      counts: {
        orders: ordersCount,
        tickets: ticketsCount,
        openTickets: openTicketsCount,
      },
    });
  });

  app.use('/api/orders', createOrdersRouter(db, { getReferenceDate }));
  app.use('/api/tickets', createTicketsRouter(db, { getReferenceDate }));
  app.use('/api/flags', createFlagsRouter(db, { getReferenceDate }));
  app.use('/api', createIntelligenceRouter(db, { getReferenceDate }));

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API route not found.' });
  });

  // Centralized JSON error handler
  app.use((err, _req, res, _next) => {
    const status = err.statusCode || 500;
    res.status(status).json({
      error: err.message || 'Internal server error.',
    });
  });

  return app;
}
