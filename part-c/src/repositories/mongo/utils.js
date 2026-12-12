export function toIso(value) {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const parsed = Date.parse(String(value));
  return Number.isNaN(parsed) ? String(value) : new Date(parsed).toISOString();
}

export function toDate(value, fallback = new Date()) {
  if (value instanceof Date) return value;
  if (value === null || value === undefined || value === '') return fallback;
  const raw = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(raw)) {
    return new Date(`${raw}+05:30`);
  }
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(raw)) {
    return new Date(`${raw.replace(' ', 'T')}Z`);
  }
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) {
    throw Object.assign(new Error(`Invalid timestamp value: ${raw}`), { statusCode: 400 });
  }
  return d;
}

export function escapeRegex(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function stripMongoInternalId(doc) {
  if (!doc) return null;
  const { _id, ...rest } = doc;
  return rest;
}

export function isDuplicateKeyError(err) {
  return err?.code === 11000 || /E11000 duplicate key/i.test(String(err?.message || ''));
}
