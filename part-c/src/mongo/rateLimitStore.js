/**
 * Shared MongoDB-backed Store for express-rate-limit v8.
 * Uses a single atomic aggregation-pipeline findOneAndUpdate so hit counting
 * and expired-window resets remain race-free across Vercel serverless instances.
 */
export function createMongoRateLimitStore(db, prefix = 'rl:') {
  const col = db.collection('rate_limits');
  let windowMs = 15 * 60 * 1000;

  return {
    localKeys: false,
    prefix,

    init(options) {
      if (options?.windowMs) {
        windowMs = Number(options.windowMs);
      }
    },

    async increment(key) {
      const now = new Date();
      const nextReset = new Date(now.getTime() + windowMs);
      const scopedKey = `${prefix}${key}`;

      const doc = await col.findOneAndUpdate(
        { _id: scopedKey },
        [
          {
            $set: {
              totalHits: {
                $cond: [
                  {
                    $or: [
                      { $eq: [{ $ifNull: ['$resetTime', null] }, null] },
                      { $lte: ['$resetTime', now] },
                    ],
                  },
                  1,
                  { $add: ['$totalHits', 1] },
                ],
              },
              resetTime: {
                $cond: [
                  {
                    $or: [
                      { $eq: [{ $ifNull: ['$resetTime', null] }, null] },
                      { $lte: ['$resetTime', now] },
                    ],
                  },
                  nextReset,
                  '$resetTime',
                ],
              },
            },
          },
        ],
        { upsert: true, returnDocument: 'after' }
      );

      const record = doc?.value ?? doc;
      return {
        totalHits: record.totalHits,
        resetTime: record.resetTime instanceof Date ? record.resetTime : new Date(record.resetTime),
      };
    },

    async decrement(key) {
      const scopedKey = `${prefix}${key}`;
      await col.updateOne(
        { _id: scopedKey, totalHits: { $gt: 0 } },
        { $inc: { totalHits: -1 } }
      );
    },

    async resetKey(key) {
      const scopedKey = `${prefix}${key}`;
      await col.deleteOne({ _id: scopedKey });
    },
  };
}
