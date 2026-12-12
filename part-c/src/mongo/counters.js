/**
 * Seeds counter documents safely using $max so existing sequences are never lowered.
 */
export async function seedCounters(db, initialValues = {}, { session = undefined } = {}) {
  const col = db.collection('counters');
  for (const [name, value] of Object.entries(initialValues)) {
    const seq = Number(value);
    if (!Number.isInteger(seq) || seq < 0) {
      throw new Error(`Invalid counter seed for "${name}": ${value}`);
    }
    await col.updateOne(
      { _id: name },
      { $max: { seq } },
      { upsert: true, session }
    );
  }
}

/**
 * Atomically allocates the next positive integer sequence for a collection.
 */
export async function nextSequence(db, name, { session = undefined } = {}) {
  const res = await db.collection('counters').findOneAndUpdate(
    { _id: name },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: 'after', session }
  );
  const seq = res?.seq ?? res?.value?.seq;
  if (!Number.isInteger(seq) || seq <= 0) {
    throw new Error(`Failed to allocate counter sequence for "${name}".`);
  }
  return seq;
}

function isTransientMongoError(err) {
  if (!err) return false;
  if (typeof err.hasErrorLabel === 'function') {
    if (err.hasErrorLabel('TransientTransactionError') || err.hasErrorLabel('UnknownTransactionCommitResult')) {
      return true;
    }
  }
  const labels = Array.isArray(err.errorLabels) ? err.errorLabels : [];
  if (labels.includes('TransientTransactionError') || labels.includes('UnknownTransactionCommitResult')) {
    return true;
  }
  return err.code === 112 || /WriteConflict|TransientTransactionError/i.test(String(err.message || ''));
}

/**
 * Runs a callback inside a MongoDB multi-document transaction with transient-error retries.
 */
export async function runInTransaction(client, fn, { maxRetries = 3 } = {}) {
  let attempt = 0;
  while (true) {
    attempt++;
    const session = client.startSession();
    try {
      let result;
      await session.withTransaction(async () => {
        result = await fn(session);
      });
      return result;
    } catch (err) {
      if (attempt < maxRetries && isTransientMongoError(err)) {
        continue;
      }
      throw err;
    } finally {
      await session.endSession();
    }
  }
}

export async function recordMigrationMeta(
  db,
  {
    id = 'sqlite_migration',
    dataVersion = 1,
    sourceSchemaVersions = [1, 2, 3],
    status = 'completed',
    counts = {},
    notes = '',
  } = {}
) {
  const migratedAt = new Date();
  await db.collection('migration_meta').updateOne(
    { _id: id },
    {
      $set: {
        data_version: dataVersion,
        source_schema_versions: sourceSchemaVersions,
        status,
        counts,
        notes,
        migrated_at: migratedAt,
      },
    },
    { upsert: true }
  );
  return getMigrationMeta(db, id);
}

export async function getMigrationMeta(db, id = 'sqlite_migration') {
  return db.collection('migration_meta').findOne({ _id: id });
}
