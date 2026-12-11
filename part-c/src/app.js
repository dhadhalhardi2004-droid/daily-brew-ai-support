import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createOrdersRouter } from './routes/orders.js';
import { createTicketsRouter } from './routes/tickets.js';
import { createFlagsRouter } from './routes/flags.js';
import { createIntelligenceRouter } from './routes/intelligence.js';
import { createAuthRouter, ensureInitialUsers, requireAuth } from './routes/auth.js';
import { csrfProtection } from './routes/auth.js';
import helmet from 'helmet';
import cors from 'cors';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, '../public');

export function createApp(db, { getReferenceDate = () => new Date(), authDisabledForTests = false, authOptions = {}, ticketOptions = {}, env = process.env, kbDirectory } = {}) {
  const app = express();
  app.disable('x-powered-by');
  if (env.TRUST_PROXY && env.TRUST_PROXY !== '0') {
    const hops = Number(env.TRUST_PROXY);
    app.set('trust proxy', Number.isInteger(hops) && hops >= 0 ? hops : env.TRUST_PROXY);
  }
  app.use(helmet({
    crossOriginEmbedderPolicy: false,
    hsts: env.NODE_ENV === 'production' ? undefined : false,
    contentSecurityPolicy: { directives: {
      defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
      fontSrc: ["'self'", 'https://fonts.gstatic.com'], imgSrc: ["'self'", 'data:'], connectSrc: ["'self'"],
      objectSrc: ["'none'"], frameAncestors: ["'none'"], baseUri: ["'self'"], formAction: ["'self'", 'https://accounts.google.com'],
    } },
  }));
  app.use(express.json({ limit: '32kb' }));
  const frontendOrigin = env.FRONTEND_URL || 'http://localhost:3000';
  app.use('/api', cors({
    origin: (origin, callback) => callback(null, !origin || origin === frontendOrigin),
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'X-CSRF-Token'],
  }));
  if (!authDisabledForTests) ensureInitialUsers(db, env);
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

  app.use('/api/auth', createAuthRouter(db, { ...authOptions, env }));
  if (!authDisabledForTests) {
    app.use('/api', requireAuth(db, { env }));
    app.use('/api', (req, res, next) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) ? csrfProtection(req, res, next) : next());
  }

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
  const slaHours = Object.fromEntries(['low', 'medium', 'high', 'urgent'].map((priority) => {
    const fallback = { low: 48, medium: 24, high: 8, urgent: 4 }[priority];
    const configured = Number(env[`TICKET_SLA_${priority.toUpperCase()}_HOURS`]);
    return [priority, Number.isFinite(configured) && configured >= 1 && configured <= 720 ? configured : fallback];
  }));
  app.get('/api/settings', (_req, res) => res.json({
    workspace: { name: 'Daily Brew Customer Support' },
    slaHours,
    ai: { provider: 'Google Gemini', configured: Boolean(env.GEMINI_API_KEY) },
  }));
  app.use('/api/tickets', createTicketsRouter(db, { getReferenceDate, slaHours, answerUrl: env.BREW_BUDDY_URL, internalToken: env.BREW_BUDDY_INTERNAL_TOKEN, ...ticketOptions }));
  app.use('/api/flags', createFlagsRouter(db, { getReferenceDate }));
  app.use('/api', createIntelligenceRouter(db, { getReferenceDate, kbDirectory }));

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
