import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createOrdersRouter } from './routes/orders.js';
import { createTicketsRouter } from './routes/tickets.js';
import { createFlagsRouter } from './routes/flags.js';
import { createIntelligenceRouter } from './routes/intelligence.js';
import { createAuthRouter, ensureInitialUsers, requireAuth, csrfProtection } from './routes/auth.js';
import { createMongoApiRouter } from './routes/mongoApi.js';
import { createSqliteRepositories } from './repositories/sqlite/index.js';
import helmet from 'helmet';
import cors from 'cors';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, '../public');

function isBackendContext(candidate) {
  return Boolean(candidate && typeof candidate === 'object' && typeof candidate.backend === 'string' && candidate.repositories);
}

export function createApp(
  dbOrBackend,
  {
    getReferenceDate = () => new Date(),
    authDisabledForTests = false,
    authOptions = {},
    ticketOptions = {},
    env = process.env,
    kbDirectory,
    brewBuddyAnswerFn = null,
    onKbMutated = null,
  } = {}
) {
  const backendContext = isBackendContext(dbOrBackend)
    ? dbOrBackend
    : {
        backend: 'sqlite',
        db: dbOrBackend,
        repositories: createSqliteRepositories(dbOrBackend, { kbDirectory }),
        rateLimitStoreFactory: null,
      };

  const { backend, db, repositories, rateLimitStoreFactory = null } = backendContext;
  const app = express();
  app.locals.backend = backend;
  app.locals.repositories = repositories;

  app.disable('x-powered-by');
  if (env.TRUST_PROXY !== undefined && env.TRUST_PROXY !== '0') {
    const hops = Number(env.TRUST_PROXY);
    app.set('trust proxy', Number.isInteger(hops) && hops >= 0 ? hops : env.TRUST_PROXY);
  } else if (env.VERCEL === '1') {
    // Vercel terminates TLS and passes client IP in X-Forwarded-For across 1 proxy hop
    app.set('trust proxy', 1);
  }

  app.use(
    helmet({
      crossOriginEmbedderPolicy: false,
      hsts: env.NODE_ENV === 'production' ? undefined : false,
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
          fontSrc: ["'self'", 'https://fonts.gstatic.com'],
          imgSrc: ["'self'", 'data:'],
          connectSrc: ["'self'"],
          objectSrc: ["'none'"],
          frameAncestors: ["'none'"],
          baseUri: ["'self'"],
          formAction: ["'self'", 'https://accounts.google.com'],
        },
      },
    })
  );
  app.use(express.json({ limit: '32kb' }));
  const frontendOrigin = env.FRONTEND_URL || 'http://localhost:3000';
  app.use(
    '/api',
    cors({
      origin: (origin, callback) => callback(null, !origin || origin === frontendOrigin),
      credentials: true,
      methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'X-CSRF-Token'],
    })
  );

  const slaHours = Object.fromEntries(
    ['low', 'medium', 'high', 'urgent'].map((priority) => {
      const fallback = { low: 48, medium: 24, high: 8, urgent: 4 }[priority];
      const configured = Number(env[`TICKET_SLA_${priority.toUpperCase()}_HOURS`]);
      return [priority, Number.isFinite(configured) && configured >= 1 && configured <= 720 ? configured : fallback];
    })
  );

  const authSubject = backend === 'mongo' ? repositories : db;
  const authGuard = requireAuth(authSubject, { env });

  if (backend === 'sqlite' && !authDisabledForTests) {
    ensureInitialUsers(db, env);
  }

  app.get('/login', (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'login.html')));
  app.get('/login.html', (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'login.html')));
  app.get('/', (req, res, next) => {
    if (authDisabledForTests) return res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
    return authGuard(req, res, (err) => (err ? next(err) : res.sendFile(path.join(PUBLIC_DIR, 'index.html'))));
  });
  app.get('/index.html', (req, res, next) => {
    if (authDisabledForTests) return res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
    return authGuard(req, res, (err) => (err ? next(err) : res.sendFile(path.join(PUBLIC_DIR, 'index.html'))));
  });
  app.use(express.static(PUBLIC_DIR, { index: false }));

  app.use(
    '/api/auth',
    createAuthRouter(authSubject, {
      ...authOptions,
      env,
      rateLimitStoreFactory,
    })
  );

  if (!authDisabledForTests) {
    app.use('/api', authGuard);
    app.use('/api', (req, res, next) =>
      ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) ? csrfProtection(req, res, next) : next()
    );
  }

  app.get('/api/settings', (_req, res) =>
    res.json({
      workspace: { name: 'Daily Brew Customer Support' },
      ...(backend === 'mongo' ? { backend: 'mongo' } : {}),
      slaHours,
      ai: { provider: 'Google Gemini', configured: Boolean(env.GEMINI_API_KEY) },
    })
  );

  if (backend === 'mongo') {
    app.use(
      '/api',
      createMongoApiRouter(repositories, {
        getReferenceDate,
        slaHours,
        answerUrl: env.BREW_BUDDY_URL,
        internalToken: env.BREW_BUDDY_INTERNAL_TOKEN,
        brewBuddyAnswerFn,
        onKbMutated,
        rateLimitStoreFactory,
        authDisabledForTests,
        ...ticketOptions,
      })
    );
  } else {
    app.get('/api/health', (_req, res) => {
      const ordersCount = db.prepare('SELECT COUNT(*) AS cnt FROM orders').get().cnt;
      const ticketsCount = db.prepare('SELECT COUNT(*) AS cnt FROM tickets').get().cnt;
      const openTicketsCount = db.prepare("SELECT COUNT(*) AS cnt FROM tickets WHERE status = 'open'").get().cnt;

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
    app.use(
      '/api/tickets',
      createTicketsRouter(db, {
        getReferenceDate,
        slaHours,
        answerUrl: env.BREW_BUDDY_URL,
        internalToken: env.BREW_BUDDY_INTERNAL_TOKEN,
        ...ticketOptions,
      })
    );
    app.use('/api/flags', createFlagsRouter(db, { getReferenceDate }));
    app.use('/api', createIntelligenceRouter(db, { getReferenceDate, kbDirectory }));
  }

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
