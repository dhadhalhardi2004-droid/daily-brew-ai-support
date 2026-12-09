import 'dotenv/config';
import { openDatabase, DEFAULT_DB_PATH } from './db.js';
import { createApp } from './app.js';

const PORT = Number(process.env.PORT || 3000);
const db = openDatabase(DEFAULT_DB_PATH);
const app = createApp(db);

const server = app.listen(PORT, '127.0.0.1', () => {
  console.log(`Daily Brew Support Tool listening at http://localhost:${PORT}`);
});

function shutdown() {
  server.close(() => {
    db.close();
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
