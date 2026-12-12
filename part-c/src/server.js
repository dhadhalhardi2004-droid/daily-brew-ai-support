import 'dotenv/config';
import { initializeDatabaseBackend } from './dbBackend.js';
import { createApp } from './app.js';

const PORT = Number(process.env.PORT || 3000);

async function start() {
  const backend = await initializeDatabaseBackend({ env: process.env });
  const app = createApp(backend);

  const server = app.listen(PORT, '127.0.0.1', () => {
    console.log(`Daily Brew Support Tool (${backend.backend}) listening at http://localhost:${PORT}`);
  });

  let shuttingDown = false;
  function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    server.close(async () => {
      try {
        await backend.close();
      } finally {
        process.exit(0);
      }
    });
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

start().catch((err) => {
  console.error('[part-c] Failed to start server:', err?.message || err);
  process.exit(1);
});
