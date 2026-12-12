import { validateDatabaseConfig } from './config/database.js';
import { getSharedMongoConnection } from './mongo/client.js';
import { ensureCollectionsAndIndexes } from './mongo/schemas.js';
import { createMongoRateLimitStore } from './mongo/rateLimitStore.js';
import { createMongoRepositories } from './repositories/mongo/index.js';
import { ensureInitialUsersMongo } from './routes/auth.js';
import { createApp } from './app.js';

let cachedAppPromise = null;

/**
 * Serverless-safe Express app initializer for Vercel / cloud functions.
 * Reuses a single pooled MongoDB connection across warm container invocations
 * and avoids spawning local child processes or writing to the local filesystem.
 */
export async function getServerlessApp({
  env = process.env,
  brewBuddyAnswerFn = null,
  onKbMutated = null,
  skipBootstrap = false,
  ...appOptions
} = {}) {
  if (!cachedAppPromise) {
    cachedAppPromise = (async () => {
      const config = validateDatabaseConfig({ ...env, DB_BACKEND: 'mongo' });
      const conn = await getSharedMongoConnection({
        ...env,
        DB_BACKEND: 'mongo',
        MONGODB_DB_NAME: config.dbName,
      });
      await ensureCollectionsAndIndexes(conn.db);
      const repositories = createMongoRepositories(conn.client, conn.db);
      if (!skipBootstrap && !appOptions.authDisabledForTests) {
        await ensureInitialUsersMongo(repositories, env);
      }

      const resolvedAnswerFn =
        typeof brewBuddyAnswerFn === 'function'
          ? (opts) => brewBuddyAnswerFn({ ...opts, mongoDb: conn.db })
          : null;

      return createApp(
        {
          backend: 'mongo',
          client: conn.client,
          mongoDb: conn.db,
          repositories,
          rateLimitStoreFactory: (prefix) => createMongoRateLimitStore(conn.db, prefix),
        },
        {
          env,
          brewBuddyAnswerFn: resolvedAnswerFn,
          onKbMutated,
          ...appOptions,
        }
      );
    })().catch((err) => {
      cachedAppPromise = null;
      throw err;
    });
  }
  return cachedAppPromise;
}

export function resetServerlessAppCache() {
  cachedAppPromise = null;
}
