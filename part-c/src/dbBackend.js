import { validateDatabaseConfig } from './config/database.js';
import { openDatabase } from './db.js';
import { createMongoConnection } from './mongo/client.js';
import { ensureCollectionsAndIndexes } from './mongo/schemas.js';
import { createMongoRateLimitStore } from './mongo/rateLimitStore.js';
import { createMongoRepositories } from './repositories/mongo/index.js';
import { createSqliteRepositories } from './repositories/sqlite/index.js';
import { ensureInitialUsersMongo } from './routes/auth.js';

/**
 * Initializes either the SQLite or MongoDB database backend according to DB_BACKEND.
 * Never silently falls back to SQLite when DB_BACKEND=mongo fails.
 */
export async function initializeDatabaseBackend({
  env = process.env,
  db = null,
  kbDirectory = undefined,
  mongoConnectionFactory = createMongoConnection,
  skipBootstrap = false,
} = {}) {
  const config = validateDatabaseConfig(env);

  if (config.backend === 'sqlite') {
    const sqliteDb = db || openDatabase(config.dbPath);
    const ownsDb = !db;
    return {
      backend: 'sqlite',
      config,
      db: sqliteDb,
      client: null,
      mongoDb: null,
      repositories: createSqliteRepositories(sqliteDb, { kbDirectory }),
      rateLimitStoreFactory: null,
      async close() {
        if (ownsDb && sqliteDb && typeof sqliteDb.close === 'function') {
          sqliteDb.close();
        }
      },
    };
  }

  const conn = await mongoConnectionFactory(config);
  try {
    await ensureCollectionsAndIndexes(conn.db);
    const repositories = createMongoRepositories(conn.client, conn.db);
    if (!skipBootstrap) {
      await ensureInitialUsersMongo(repositories, env);
    }
    return {
      backend: 'mongo',
      config,
      db: null,
      client: conn.client,
      mongoDb: conn.db,
      repositories,
      rateLimitStoreFactory: (prefix) => createMongoRateLimitStore(conn.db, prefix),
      async close() {
        await conn.close();
      },
    };
  } catch (err) {
    await conn.close().catch(() => {});
    throw err;
  }
}
