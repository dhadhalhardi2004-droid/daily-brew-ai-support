import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../../..');

export const SUPPORTED_BACKENDS = new Set(['sqlite', 'mongo']);

export function redactMongoUri(uri) {
  if (typeof uri !== 'string') return '';
  return uri.replace(/(mongodb(?:\+srv)?:\/\/)([^:@\s]+):([^@\s]+)@/gi, '$1[REDACTED]:[REDACTED]@');
}

function parsePositiveInt(raw, fallback, name, { min = 0, max = 120_000 } = {}) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw Object.assign(new Error(`Invalid ${name}: expected integer between ${min} and ${max}.`), {
      statusCode: 500,
      code: 'DB_CONFIG_INVALID',
    });
  }
  return n;
}

/**
 * Validates database configuration from an explicit env object without reading .env directly.
 * Fails fast on invalid MongoDB configuration and never silently falls back to SQLite.
 */
export function validateDatabaseConfig(env = process.env) {
  const rawBackend = env.DB_BACKEND === undefined ? 'sqlite' : String(env.DB_BACKEND).trim().toLowerCase();
  if (!SUPPORTED_BACKENDS.has(rawBackend)) {
    throw Object.assign(
      new Error(`Invalid DB_BACKEND "${env.DB_BACKEND}". Supported backends: sqlite, mongo.`),
      { statusCode: 500, code: 'DB_CONFIG_INVALID' }
    );
  }

  if (rawBackend === 'sqlite') {
    const dbPath = env.DB_PATH
      ? path.resolve(ROOT_DIR, String(env.DB_PATH).trim())
      : path.resolve(__dirname, '../../data/dailybrew.sqlite');
    return { backend: 'sqlite', dbPath };
  }

  const uri = typeof env.MONGODB_URI === 'string' ? env.MONGODB_URI.trim() : '';
  if (!uri) {
    throw Object.assign(
      new Error('MONGODB_URI is required when DB_BACKEND=mongo.'),
      { statusCode: 500, code: 'DB_CONFIG_INVALID' }
    );
  }

  if (!/^mongodb(\+srv)?:\/\/.+/.test(uri)) {
    throw Object.assign(
      new Error('MONGODB_URI must begin with mongodb:// or mongodb+srv://.'),
      { statusCode: 500, code: 'DB_CONFIG_INVALID' }
    );
  }

  if (/<username>|<password>|your_mongodb|placeholder/i.test(uri)) {
    throw Object.assign(
      new Error('MONGODB_URI appears to contain placeholder credentials. Set a real connection string.'),
      { statusCode: 500, code: 'DB_CONFIG_INVALID' }
    );
  }

  const dbName =
    typeof env.MONGODB_DB_NAME === 'string' && env.MONGODB_DB_NAME.trim()
      ? env.MONGODB_DB_NAME.trim()
      : 'dailybrew';

  if (!/^[A-Za-z0-9_-]{1,64}$/.test(dbName)) {
    throw Object.assign(
      new Error('MONGODB_DB_NAME must be 1 to 64 alphanumeric, underscore, or hyphen characters.'),
      { statusCode: 500, code: 'DB_CONFIG_INVALID' }
    );
  }

  return {
    backend: 'mongo',
    uri,
    redactedUri: redactMongoUri(uri),
    dbName,
    maxPoolSize: parsePositiveInt(env.MONGODB_MAX_POOL_SIZE, 10, 'MONGODB_MAX_POOL_SIZE', { min: 1, max: 100 }),
    minPoolSize: parsePositiveInt(env.MONGODB_MIN_POOL_SIZE, 0, 'MONGODB_MIN_POOL_SIZE', { min: 0, max: 50 }),
    serverSelectionTimeoutMS: parsePositiveInt(
      env.MONGODB_SERVER_SELECTION_TIMEOUT_MS,
      5000,
      'MONGODB_SERVER_SELECTION_TIMEOUT_MS',
      { min: 200, max: 60_000 }
    ),
  };
}
