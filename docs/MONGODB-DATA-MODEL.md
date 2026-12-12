# Daily Brew — MongoDB Atlas Data Model & Repository Architecture (Phase 2 Finalized)

- **Input Baseline:** [docs/MONGODB-MIGRATION-INVENTORY.md](MONGODB-MIGRATION-INVENTORY.md) (`15` SQLite tables, `1,225` rows, `0` structural anomalies, `3` timestamp formats)
- **Runtime Stack:** Node.js `v20+` (ES Modules), Express `5.3.0` (native async error forwarding), official `mongodb` driver, Vercel deployment target, MongoDB Atlas target database.
- **Scope:** Finalized MongoDB Atlas schema, TTL & retention policy, verified UTC timestamp rules, atomic counters, repository interfaces, backward-compatible `DB_BACKEND` selection, and Vercel serverless readiness foundation.

---

## 1. Collection Inventory (`18` Total Collections)

SQLite's `15` tables, the `/kb` JSON knowledge store, and shared serverless rate limiting map cleanly to **18 MongoDB collections**:
- **16 Operational Collections:** `orders`, `tickets`, `ticket_replies`, `ticket_internal_notes`, `ticket_activity`, `users`, `auth_sessions`, `refresh_tokens`, `email_verification_tokens`, `password_reset_tokens`, `google_link_intents`, `oauth_states`, `audit_logs`, `ai_feedback`, `knowledge_articles`, and `rate_limits`.
- **2 Infrastructure Collections:** `counters` (replaces `sqlite_sequence` for monotonic integer IDs) and `migration_meta` (replaces `schema_migrations` and tracks applied data-migration state).

### 1.1 `orders` (`1,000` migrated rows)
Preserves `orders.order_id` directly as `_id`.

```json
{
  "_id": "DB10231",
  "order_id": "DB10231",
  "customer_phone": "9876500011",
  "customer_name": "Asha R",
  "created_at": "ISODate('2026-11-20T04:42:00.000Z')",
  "status": "shipped",
  "courier": "Delhivery",
  "awb": "DL883201",
  "pincode": "560034",
  "items": "Cold Brew 6-pack x1",
  "total": 540
}
```

- **Validation (`$jsonSchema`):** `_id` / `order_id` (`string`), `customer_phone` (`string`), `customer_name` (`string`), `created_at` (`date`), `status` (`enum ['packed', 'shipped', 'delivered', 'returned']`), `courier` (`string`), `awb` (`string`), `pincode` (`string`), `items` (`string`), `total` (`int` / `number >= 0`).
- **Indexes:**
  - `{ customer_phone: 1, created_at: -1 }`
  - `{ awb: 1 }` with `partialFilterExpression: { awb: { $gt: "" } }` (Phase 1 verified `0` duplicates across `899` non-empty AWBs)
  - `{ status: 1, created_at: 1 }`
  - `{ created_at: -1 }`

### 1.2 `tickets` (`90` migrated rows)
Preserves `tickets.ticket_id` directly as `_id`. Replies, internal notes, and activity events live in separate collections so documents stay bounded well under 16 MB.

```json
{
  "_id": "T501",
  "ticket_id": "T501",
  "customer_phone": "9876500011",
  "customer_email": null,
  "channel": "whatsapp",
  "message": "where is my order??",
  "status": "open",
  "workflow_status": "open",
  "priority": null,
  "assigned_user_id": null,
  "sla_due_at": null,
  "sent_reply": null,
  "replied_at": null,
  "created_at": "ISODate('2026-11-26T05:30:00.000Z')",
  "updated_at": "ISODate('2026-11-26T05:30:00.000Z')"
}
```

- **Validation (`$jsonSchema`):** `_id` / `ticket_id` (`string`), `customer_phone` (`string`), `customer_email` (`string | null`), `channel` (`enum ['whatsapp', 'email', 'chat', 'phone']`), `message` (`string`), `status` (`enum ['open', 'resolved']`), `workflow_status` (`enum ['open', 'in_progress', 'pending_customer', 'resolved']`), `priority` (`enum [null, 'low', 'medium', 'high', 'urgent']`), `assigned_user_id` (`int | null`), `sla_due_at` / `replied_at` (`date | null`), `sent_reply` (`string | null`), `created_at` / `updated_at` (`date`).
- **Indexes:**
  - `{ customer_phone: 1, status: 1 }`
  - `{ status: 1, created_at: -1 }`
  - `{ workflow_status: 1, updated_at: -1 }`
  - `{ priority: 1, sla_due_at: 1 }`
  - `{ assigned_user_id: 1, workflow_status: 1 }`
  - `{ customer_email: 1 }` (`partialFilterExpression: { customer_email: { $type: 'string' } }`)

### 1.3 `ticket_replies` (`0` migrated rows)
```json
{
  "_id": "ObjectId('...')",
  "id": 1,
  "ticket_id": "T501",
  "actor_user_id": 1,
  "reply_text": "Hi Asha, ...",
  "status_after": "resolved",
  "ai_assisted": false,
  "created_at": "ISODate('2026-12-10T10:00:00.000Z')"
}
```
- **Validation & Indexes:** `id` (`int >= 1`, unique `{ id: 1 }`), `ticket_id` (`string`), `actor_user_id` (`int | null`), `reply_text` (`string`), `status_after` (`enum ['open', 'resolved']`), `ai_assisted` (`bool`), `created_at` (`date`). Compound index `{ ticket_id: 1, created_at: -1, id: -1 }`. **No TTL.**

### 1.4 `ticket_internal_notes` (`0` migrated rows)
```json
{
  "_id": "ObjectId('...')",
  "id": 1,
  "ticket_id": "T501",
  "author_user_id": 1,
  "note_text": "Escalated with Delhivery hub",
  "created_at": "ISODate('2026-12-10T10:05:00.000Z')"
}
```
- **Validation & Indexes:** `id` (`int >= 1`, unique `{ id: 1 }`), `ticket_id` (`string`), `author_user_id` (`int | null`), `note_text` (`string`), `created_at` (`date`). Compound index `{ ticket_id: 1, created_at: -1, id: -1 }`. **No TTL.**

### 1.5 `ticket_activity` (`90` migrated rows)
```json
{
  "_id": "ObjectId('...')",
  "id": 1,
  "ticket_id": "T501",
  "actor_user_id": null,
  "event_type": "ticket_created",
  "details": {},
  "created_at": "ISODate('2026-11-26T05:30:00.000Z')"
}
```
- **Validation & Indexes:** `id` (`int >= 1`, unique `{ id: 1 }`), `ticket_id` (`string`), `actor_user_id` (`int | null`), `event_type` (`string`), `details` (`object`, parsed from SQLite `details_json`), `created_at` (`date`). Compound index `{ ticket_id: 1, created_at: -1, id: -1 }`. **No TTL.**

### 1.6 `users` (`4` migrated rows)
```json
{
  "_id": "ObjectId('...')",
  "id": 1,
  "email": "admin@dailybrew.in",
  "display_name": "Daily Brew Admin",
  "full_name": "Daily Brew Admin",
  "password_hash": "$2b$12$...",
  "google_id": null,
  "role": "admin",
  "active": true,
  "account_status": "approved",
  "email_verified": true,
  "approved_by": null,
  "approved_at": "ISODate('2026-12-10T06:15:31.630Z')",
  "terms_accepted_at": null,
  "created_at": "ISODate('2026-12-10T05:59:31.609Z')",
  "updated_at": "ISODate('2026-12-10T06:15:31.630Z')"
}
```
- **Validation (`$jsonSchema`):** `id` (`int >= 1`), `email` (`string`, stored trimmed & lowercased), `display_name` / `full_name` / `password_hash` (`string`), `google_id` (`string | null`), `role` (`enum ['admin', 'support_agent']`), `active` & `email_verified` (`bool`), `account_status` (`enum ['pending_verification', 'pending_approval', 'approved', 'rejected', 'suspended']`), `approved_by` (`int | null`), `created_at` / `updated_at` (`date`).
- **Indexes:**
  - `{ id: 1 }` (`unique: true`)
  - `{ email: 1 }` (`unique: true`)
  - `{ google_id: 1 }` (`unique: true`, `partialFilterExpression: { google_id: { $type: 'string' } }`)
  - `{ account_status: 1, created_at: -1 }`

### 1.7 `auth_sessions` (`0` migrated rows)
- **Schema:** `{ _id: token_hash, token_hash: string, user_id: int, expires_at: date, created_at: date }`.
- **Indexes:** `{ user_id: 1 }`, TTL `{ expires_at: 1 }` (`expireAfterSeconds: 0`).

### 1.8 `refresh_tokens` (`5` migrated rows)
- **Schema:** `{ _id: token_hash, token_hash: string, user_id: int, family_id: string, parent_hash: string|null, replaced_by_hash: string|null, used_at: date|null, revoked_at: date|null, expires_at: date, created_at: date }`.
- **Indexes:** `{ family_id: 1, expires_at: 1 }`, `{ user_id: 1, revoked_at: 1 }`, TTL `{ expires_at: 1 }` (`expireAfterSeconds: 604800` — 7-day post-expiry grace window).

### 1.9 `email_verification_tokens` (`1` migrated row)
- **Schema:** `{ _id: ObjectId, id: int, user_id: int, token_hash: string, attempts: int, expires_at: date, created_at: date, consumed_at: date|null }`.
- **Indexes:** `{ id: 1 }` (unique), `{ user_id: 1, created_at: -1 }`, TTL `{ expires_at: 1 }` (`expireAfterSeconds: 604800` — 7-day audit grace after 10-min expiry).

### 1.10 `password_reset_tokens` (`0` migrated rows)
- **Schema:** `{ _id: ObjectId, id: int, user_id: int, token_hash: string, attempts: int, expires_at: date, created_at: date, consumed_at: date|null }`.
- **Indexes:** `{ id: 1 }` (unique), `{ user_id: 1, created_at: -1 }`, TTL `{ expires_at: 1 }` (`expireAfterSeconds: 604800` — 7-day audit grace after 10-min expiry).

### 1.11 `google_link_intents` (`0` migrated rows)
- **Schema:** `{ _id: intent_hash, intent_hash: string, user_id: int, google_id: string, provider_email: string, attempts: int, expires_at: date, created_at: date }`.
- **Indexes:** `{ google_id: 1 }` (unique), `{ user_id: 1, expires_at: 1 }`, TTL `{ expires_at: 1 }` (`expireAfterSeconds: 3600` — 1-hour grace after 5-min expiry).

### 1.12 `oauth_states` (`1` migrated row)
- **Schema:** `{ _id: state_hash, state_hash: string, nonce_hash: string, terms_accepted: bool, expires_at: date, created_at: date }`.
- **Indexes:** TTL `{ expires_at: 1 }` (`expireAfterSeconds: 3600` — 1-hour grace after 10-min expiry).

### 1.13 `audit_logs` (`30` migrated rows)
- **Schema:** `{ _id: ObjectId, id: int, actor_user_id: int|null, target_user_id: int|null, event_type: string, ip_address: string|null, details: object, created_at: date }`.
- **Indexes:** `{ id: 1 }` (unique), `{ created_at: -1 }`, `{ target_user_id: 1, created_at: -1 }`. **No TTL (permanent audit trail).**

### 1.14 `ai_feedback` (`1` migrated row)
- **Schema:** `{ _id: ObjectId, id: int, question: string, answer: string, helpful: bool, retrieved_ids: string[], created_at: date }`.
- **Indexes:** `{ id: 1 }` (unique), `{ created_at: -1 }`. **No TTL.**

### 1.15 `knowledge_articles` (`18` entries from `/kb/kb-*.json`)
- **Schema:** `{ _id: "kb-001", id: "kb-001", topic: string, title: string, question: string, keywords: string[], text: string, status: "active"|"archived", archived_at: date|null, created_at: date, updated_at: date }`.
- **Indexes:** `{ status: 1, topic: 1, _id: 1 }`. **No TTL.**

### 1.16 `counters` (Infrastructure)
- **Schema:** `{ _id: "<sequence_name>", seq: int }`.
- **Purpose:** Atomic sequence generation for future numeric IDs (`users`, `ticket_replies`, `ticket_internal_notes`, `ticket_activity`, `audit_logs`, `ai_feedback`, `email_verification_tokens`, `password_reset_tokens`, `knowledge_articles`).

### 1.17 `migration_meta` (Infrastructure)
- **Schema:** `{ _id: "sqlite_migration", source_schema_versions: [1, 2, 3], data_version: int, migrated_at: date, status: string, counts: object }`.
- **Purpose:** Tracks SQLite `schema_migrations` lineage and Phase 4 migration progress idempotently.

### 1.18 `rate_limits` (Operational — Shared Serverless Rate Limiting)
- **Schema:** `{ _id: "<prefix><key>", totalHits: int|long|double (>= 0), resetTime: date }`.
- **Indexes:** `{ resetTime: 1 }` with `expireAfterSeconds: 0` (`idx_rate_limits_ttl`).
- **Purpose:** Atomic fixed-window rate-limit store shared across concurrent Vercel serverless instances via `createMongoRateLimitStore`.

---

## 2. TTL Retention Policy & Refresh-Token Reuse Detection

MongoDB's TTL monitor deletes documents **only** when `now > indexField + expireAfterSeconds`. Application logic **always** checks `expires_at > now` at query time rather than relying on TTL background sweeps.

| Collection | TTL Index Field | `expireAfterSeconds` | Effective Retention & Security Rationale |
|---|---|---:|---|
| `refresh_tokens` | `expires_at` | `604800` (7 days) | Active refresh tokens expire 7 days after creation. Setting `used_at` or `revoked_at` **does not** alter `expires_at`, so rotated tokens stay in the DB across the full 7-day session lifetime (plus 7-day forensic grace) to guarantee **refresh-token reuse detection** (`refresh_token_reuse_detected` revokes the whole `family_id`). |
| `email_verification_tokens` | `expires_at` | `604800` (7 days) | OTP expires after 10 minutes (`expires_at <= now`), but retaining rows for 7 days preserves brute-force attempt history and support diagnostics. |
| `password_reset_tokens` | `expires_at` | `604800` (7 days) | Same as verification tokens: 10-minute validity enforced in queries, 7-day retention for auditability. |
| `google_link_intents` | `expires_at` | `3600` (1 hour) | 5-minute link window enforced in queries; 1-hour buffer aids debugging without long-term storage of link intents. |
| `oauth_states` | `expires_at` | `3600` (1 hour) | 10-minute OAuth callback window enforced in queries; deleted automatically 1 hour after expiry. |
| `auth_sessions` | `expires_at` | `0` | Purged immediately once session expiry passes. |
| `rate_limits` | `resetTime` | `0` | Purged once the shared rate-limit window resets. |
| `audit_logs`, `ticket_activity`, `ticket_replies`, `ticket_internal_notes`, `ai_feedback`, `orders`, `tickets`, `users`, `knowledge_articles`, `counters`, `migration_meta` | _None_ | — | **Permanent retention** — never auto-expired. |

---

## 3. Verified UTC Timestamp Conversion Rules

Direct inspection of `part-c/scripts/generateCsv.js` and `part-c/backups/dailybrew-backup-20261211-182422Z.sqlite` confirmed the exact origin and timezone of all `3` observed timestamp formats:

1. **Timezone-less ISO strings (`iso_local_no_tz`, `1,271` values in `orders.created_at`, `tickets.created_at`, `tickets.updated_at`, `ticket_activity.created_at`):**
   - Verified in `generateCsv.js`: generated via `Date.parse('2026-12-08T12:00:00')` + `hoursOffset` (`08:00`–`21:59`) and `formatIsoLocal(ms)` using local `getHours()` on an `Asia/Kolkata` (`+05:30`) host (`orders` min/max: `2026-11-09T08:17:00` to `2026-12-08T21:59:00`). `orderService.js` also parses them with local `Date.parse()`.
   - **Rule:** Convert explicitly as IST: `new Date(`${raw}+05:30`)` so migration produces the exact same UTC epoch whether executed in IST or UTC cloud environments.
2. **SQLite space-separated datetime (`sqlite_space_datetime`, `1` value in `schema_migrations` version 3: `'2026-12-10 13:30:42'`):**
   - Verified against `users.id = 4` (`approved_at: '2026-12-10T13:31:13.465Z'`), proving SQLite's `datetime('now')` wrote **UTC**.
   - **Rule:** Convert explicitly as UTC: `new Date(`${raw.replace(' ', 'T')}Z`)`.
3. **Explicit UTC/offset ISO strings (`iso_utc_z`, `62` values across `users`, `refresh_tokens`, `audit_logs`, `oauth_states`, `email_verification_tokens`, `ai_feedback`):**
   - **Rule:** Parse directly with `new Date(raw)`.

At the API boundary, repository read methods convert `Date` fields back to UTC ISO strings (`.toISOString()`) so frontend `Date.parse()` and existing API assertions behave identically across timezones.

---

## 4. Express Version, Async Error Handling, Counters & Transaction Safety

- **Express `5.3.0` (`node_modules/express/package.json`):** Express 5 natively awaits route handlers and forwards rejected promises from `async` routes/middleware directly to `(err, req, res, next)`. No `express-async-handler` wrapper is required.
- **ID Preservation & Counter Concurrency:**
  - Natural string keys (`orders.order_id`, `tickets.ticket_id`, `knowledge_articles.id`, and auth hashes) remain `_id`.
  - Integer-PK tables (`users`, `ticket_replies`, `ticket_internal_notes`, `ticket_activity`, `audit_logs`, `ai_feedback`, `email_verification_tokens`, `password_reset_tokens`) preserve exact SQLite integers in `id` with unique `{ id: 1 }` indexes.
  - Future IDs use `counters` (`findOneAndUpdate` with `$inc: { seq: 1 }`) **outside** multi-document transactions when possible to avoid hot-document lock contention between concurrent writers, while critical multi-collection operations wrap in `runInTransaction(client, fn)` with up to `3` automatic retries on MongoDB `TransientTransactionError` / `UnknownTransactionCommitResult` error labels.
- **`DB_BACKEND` Abstraction:**
  - `DB_BACKEND=sqlite` (default) retains the synchronous `better-sqlite3` path unchanged.
  - `DB_BACKEND=mongo` validates `MONGODB_URI` / `MONGODB_DB_NAME`, initializes connection pooling + schema validators + indexes + MongoDB repositories, and **never** silently falls back to SQLite on misconfiguration or connection failure.

---

## 5. Repository Interfaces & Transaction Boundaries

Repositories live under `part-c/src/repositories/` cleanly separated from `part-c/src/routes/`:
- `orders`, `tickets`, `ticketReplies`, `ticketNotes`, `ticketActivity`, `users`, `authTokens`, `auditLogs`, `aiFeedback`, `knowledgeBase`, `analytics`.
- **Multi-document transaction boundaries (`session.withTransaction`):**
  1. Registration (`users` + `email_verification_tokens` + `audit_logs`)
  2. Email verification (`email_verification_tokens` + `users` + `audit_logs`)
  3. Password reset (`password_reset_tokens` + `users` + `refresh_tokens` + `auth_sessions` + `audit_logs`)
  4. Refresh token rotation (`refresh_tokens` conditional update + insert child + `replaced_by_hash` + `audit_logs`) and reuse revocation
  5. Google link challenge & confirmation (`google_link_intents` + `users` + `audit_logs`)
  6. Admin user status transitions (`users` + `refresh_tokens` + `audit_logs`)
  7. Ticket reply (`ticket_replies` + `tickets` + `ticket_activity`), workflow update (`tickets` + `ticket_activity`), internal note (`ticket_internal_notes` + `tickets` + `ticket_activity`)
  8. Admin KB mutations (`knowledge_articles` + `audit_logs`)

---

## 6. Shared Knowledge Base Between Part B & Part C

- In SQLite/local mode, Part C edits `/kb/kb-*.json` (`knowledgeBaseService.js`, archiving deletions to `.kb-archive/`), and Part B reads `/kb/kb-*.json` (`kbLoader.js`).
- Under MongoDB Atlas, `knowledge_articles` becomes the single source of truth (`status: 'active' | 'archived'`), eliminating ephemeral disk writes on Vercel while keeping Part B and Part C decoupled (zero cross-imports):
  - Part C's `KnowledgeBaseRepository` writes to `knowledge_articles`.
  - Part B's `kbLoader.js` reads active articles from `knowledge_articles` (with short-TTL in-memory cache) when configured with MongoDB, and falls back to `/kb/*.json` for offline CLI/eval (`npm run eval`, `partB.test.js`).

---

## 7. Vercel Serverless Readiness Assessment

1. **Serverless entry-point:** Current `start.js` spawns two long-lived HTTP processes (`part-b/src/apiServer.js` on `127.0.0.1:3101` + `part-c/src/server.js` on `3000`). Vercel Functions do not support spawning persistent sidecar child processes; export Express `app` via a serverless adapter (`api/index.js`) with warm-container cached MongoDB connection (`getSharedMongoConnection()`), and run Part B `answerOptimized()` directly inside the serverless handler or as an independent Vercel deployment URL (`BREW_BUDDY_URL`).
2. **Filesystem dependencies:** Serverless `/var/task` is read-only (and `/tmp` is ephemeral per invocation). Replace SQLite (`dailybrew.sqlite`), `/kb` writes, and `.kb-archive/` with MongoDB Atlas (`orders`, `tickets`, `knowledge_articles`, etc.).
3. **Static asset routing:** Serve `part-c/public/*` via Vercel's CDN (`outputDirectory` / `routes` or Express static fallback) while enforcing auth gate on `/` and `/index.html`.
4. **Shared rate limiting:** In-memory `express-rate-limit` stores reset across serverless cold starts/instances. For production Vercel traffic on `/api/auth/*` and `/ai-draft`, configure a shared store (e.g., Upstash Redis or MongoDB-backed rate-limit store).

---

## 8. Implementation Sequence

- **Phase 3 (This Milestone):** Implement `config/database.js`, `mongo/client.js`, `mongo/schemas.js`, `mongo/counters.js`, `repositories/mongo/*`, `repositories/sqlite/*`, `dbBackend.js`, `DB_BACKEND` wiring in `app.js`/`server.js`, and isolated MongoDB + SQLite regression tests.
- **Phase 4:** Implement idempotent `migrateSqliteToMongo.js` reading from the verified SQLite backup copy (`--dry-run`, UTC Date conversion, counter seeding, row/checksum verification) and execute against Atlas.
- **Phase 5:** Complete route-by-route async repository wiring for full `DB_BACKEND=mongo` serving, shared KB adapter in Part B, Vercel `api/` entrypoint + `vercel.json`, and end-to-end Atlas smoke tests.
