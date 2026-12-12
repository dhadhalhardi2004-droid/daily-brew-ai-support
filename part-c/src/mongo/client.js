import { MongoClient } from 'mongodb';
import { redactMongoUri, validateDatabaseConfig } from '../config/database.js';

let sharedPromise = null;
let sharedConnection = null;

/**
 * Creates a pooled MongoDB client connection and verifies connectivity via ping.
 * Never exposes credentials in error messages and never falls back to SQLite.
 */
export async function createMongoConnection(
  {
    uri,
    dbName = 'dailybrew',
    maxPoolSize = 10,
    minPoolSize = 0,
    serverSelectionTimeoutMS = 5000,
  },
  { MongoClientClass = MongoClient } = {}
) {
  if (!uri || !/^mongodb(\+srv)?:\/\/.+/.test(uri)) {
    throw Object.assign(new Error('Invalid MongoDB connection URI.'), {
      statusCode: 500,
      code: 'DB_CONFIG_INVALID',
    });
  }

  const client = new MongoClientClass(uri, {
    maxPoolSize,
    minPoolSize,
    serverSelectionTimeoutMS,
  });

  try {
    await client.connect();
    const db = client.db(dbName);
    await db.command({ ping: 1 });

    return {
      client,
      db,
      dbName,
      redactedUri: redactMongoUri(uri),
      async ping() {
        await db.command({ ping: 1 });
        return true;
      },
      async close() {
        await client.close();
      },
    };
  } catch (err) {
    try {
      await client.close();
    } catch {
      /* ignore close errors after failed connect */
    }
    const safeMsg = redactMongoUri(err?.message || 'MongoDB connection failed');
    const wrapped = new Error(`MongoDB connection failed (${redactMongoUri(uri)}): ${safeMsg}`);
    wrapped.code = err?.code || 'MONGO_CONNECT_ERROR';
    wrapped.statusCode = 503;
    throw wrapped;
  }
}

/**
 * Reuses a single pooled MongoDB connection across warm serverless invocations.
 */
export async function getSharedMongoConnection(env = process.env, opts = {}) {
  if (sharedConnection) {
    return sharedConnection;
  }
  if (!sharedPromise) {
    const config = validateDatabaseConfig({ ...env, DB_BACKEND: 'mongo' });
    sharedPromise = createMongoConnection(config, opts)
      .then((conn) => {
        sharedConnection = conn;
        return conn;
      })
      .catch((err) => {
        sharedPromise = null;
        throw err;
      });
  }
  return sharedPromise;
}

export async function closeSharedMongoConnection() {
  const pending = sharedPromise;
  sharedPromise = null;
  const conn = sharedConnection || (pending ? await pending.catch(() => null) : null);
  sharedConnection = null;
  if (conn) {
    await conn.close();
  }
}
