# Daily Brew — MongoDB Atlas Migration: Phase 3 Implementation Report

## 1. Overview
This milestone finalized the Phase 2 architecture (`docs/MONGODB-DATA-MODEL.md`) and implemented the foundational MongoDB Atlas data layer, atomic counters, schema validators, indexes, async repositories, `DB_BACKEND` selection, and Vercel serverless entry-point foundation—while keeping the existing SQLite production database, backup copy, and all 51 existing tests intact.

---

## 2. Part 1 Corrections Made to `docs/MONGODB-DATA-MODEL.md`
1. **Collection count reconciled (`18` total as of Phase 5):** Originally `17` in Phase 3 (`15` SQLite/KB collections plus `2` infrastructure collections `counters`, `migration_meta`), expanded in Phase 5 to `18` (`16` operational collections adding `rate_limits` for shared Vercel rate limiting, plus `counters` and `migration_meta`).
2. **TTL retention & refresh-token reuse safety:** Clarified that `refresh_tokens` keeps a `7`-day post-expiry grace (`expireAfterSeconds: 604800` on `expires_at`), and `used_at`/`revoked_at` do not shorten TTL—preserving family reuse detection across the full session lifecycle. OTP tokens retain a `7`-day audit grace (`604800`s), `google_link_intents`/`oauth_states` retain `1` hour (`3600`s), `auth_sessions` expire immediately (`0`s), and `audit_logs`/`ticket_activity`/`ticket_replies`/`ticket_internal_notes`/`ai_feedback` have **no TTL**.
3. **Timezone semantics verified empirically:** Checked `part-c/scripts/generateCsv.js` (`formatIsoLocal`, `hoursOffset` `8..21`) and `part-c/backups/dailybrew-backup-20261211-182422Z.sqlite`:
   - `orders.created_at` (`2026-11-09T08:17:00`..`2026-12-08T21:59:00`) and `tickets.created_at` (`2026-11-26T11:00:00`..`2026-12-08T12:00:00`) represent **IST (`+05:30`)** and must be converted as `new Date(\`${raw}+05:30\`)`.
   - `schema_migrations` version 3 (`'2026-12-10 13:30:42'`) came from SQLite `datetime('now')`, matching `users.id=4` `approved_at: '2026-12-10T13:31:13.465Z'`, confirming **UTC (`Z`)**.
4. **Express 5 async error handling:** Verified `express@5.3.0` is installed, which natively forwards rejected promises from `async` route handlers to the centralized error middleware.
5. **Counter concurrency & transaction retry safety:** `nextSequence()` runs atomically outside multi-document transactions when possible to prevent write-lock contention, and `runInTransaction()` retries up to `3` times on `TransientTransactionError` / `UnknownTransactionCommitResult`.
6. **`DB_BACKEND` strictness:** `DB_BACKEND=sqlite` (default) retains existing behavior; `DB_BACKEND=mongo` fails fast on invalid config or unreachable MongoDB without silently falling back to SQLite.

---

## 3. Part 2 & 3 Implementation Summary

| Module | Purpose |
|---|---|
| `part-c/src/config/database.js` | Validates `DB_BACKEND`, `DB_PATH`, `MONGODB_URI`, `MONGODB_DB_NAME`, pool sizes, and redacts credentials (`redactMongoUri`). |
| `part-c/src/mongo/client.js` | Reusable pooled `MongoClient` lifecycle (`createMongoConnection`, `getSharedMongoConnection`, `closeSharedMongoConnection`). |
| `part-c/src/mongo/schemas.js` | Defines all `18` collection names, `$jsonSchema` validators, and idempotent index/TTL creation (`ensureCollectionsAndIndexes`). |
| `part-c/src/mongo/counters.js` | Atomic `counters` seeding (`$max`), `nextSequence` (`$inc`), `runInTransaction` with transient retries, and `migration_meta` tracking. |
| `part-c/src/repositories/mongo/*` | Separate async repositories for `orders`, `tickets`, `ticketReplies`, `ticketNotes`, `ticketActivity`, `users`, `authTokens`, `auditLogs`, `aiFeedback`, `knowledgeBase`, and `analytics`. |
| `part-c/src/repositories/sqlite/index.js` | Wraps existing SQLite services behind the identical async repository contract. |
| `part-c/src/dbBackend.js` | Unified `initializeDatabaseBackend()` selector (`sqlite` vs `mongo`, zero silent fallback). |
| `part-c/src/routes/mongoApi.js` | Express 5 async API router backed by MongoDB repositories, preserving existing JSON contracts. |
| `part-c/src/app.js` & `part-c/src/server.js` | Preserves `createApp(db, options)` SQLite compatibility while supporting `DB_BACKEND=mongo` initialization and graceful shutdown. |
| `part-c/src/serverlessApp.js` | Warm-container pooled MongoDB Express app initializer for Vercel serverless functions. |
| `part-c/tests/mongoFoundation.test.js` | Isolated tests using `MongoMemoryReplSet` and temp SQLite files. |

---

## 4. Vercel Readiness Assessment (Part 5)

| Area | Current State & Blocker on Vercel | Foundational Readiness Implemented / Required Next |
|---|---|---|
| **Serverless Entry-Point** | `start.js` spawns two child HTTP servers; `server.js` binds port `3000`. | Implemented `part-c/src/serverlessApp.js` (`getServerlessApp`) reusing a warm pooled `MongoClient`. Before deploy: add `api/index.js` + `vercel.json` exporting the handler. |
| **Filesystem Dependencies** | SQLite (`dailybrew.sqlite`), `/kb/kb-*.json` writes, and `.kb-archive/` fail on Vercel's read-only `/var/task` (and `/tmp` is ephemeral). | MongoDB `knowledge_articles` replaces disk KB mutations (`status: 'active' \| 'archived'`). Bundled `part-b/results/*.json` can stay read-only for analytics display. |
| **Part B / Part C Coupling** | `part-c` calls `BREW_BUDDY_URL` (`127.0.0.1:3101` spawned by `start.js`) with `BREW_BUDDY_INTERNAL_TOKEN`. | On Vercel, either deploy Part B as its own Vercel project/function URL (`BREW_BUDDY_URL=https://...`) or mount a direct Part B handler inside the serverless API with `kbLoader` reading `knowledge_articles`. |
| **Static Asset Routing** | Express serves `part-c/public/*` while gating `/` and `/index.html` behind `requireAuth`. | Configure `vercel.json` so `/` and `/index.html` route through the auth-checked Node function (rather than static CDN bypass), while `/login.html`, `/styles.css`, and `/app.js` can be served cleanly. |
| **Shared Rate Limiting** | `express-rate-limit` in `auth.js` and `tickets.js` uses the default in-memory `MemoryStore`, which resets per serverless instance. | Before production Vercel launch, plug a shared store (e.g., `@upstash/ratelimit` Redis or `rate-limit-mongo`) into `loginLimiter`, `registrationLimiter`, `otpLimiter`, `resetLimiter`, `linkLimiter`, and `draftLimiter`. |

---

## 5. Next Steps for Actual MongoDB Atlas Connection & Data Migration (Phases 4–5)

1. **Configure `.env` (never commit):**
   ```env
   DB_BACKEND=mongo
   MONGODB_URI=mongodb+srv://<user>:<password>@<cluster>.mongodb.net/?retryWrites=true&w=majority
   MONGODB_DB_NAME=dailybrew
   ```
   *(Ensure Vercel / Atlas IP access list and SRV credentials are configured in Atlas.)*
2. **Migrate remaining auth/admin SQLite queries in `auth.js`:** Wire `auth.js` routes to `repositories.users` and `repositories.authTokens` so full cookie/JWT/OAuth auth runs on `DB_BACKEND=mongo` (currently `mongoApi.js` covers orders, tickets, replies, notes, activity, flags, overview, customers, analytics, KB read/search, and AI feedback).
3. **Run Phase 4 Idempotent Data Migrator (from backup copy only):**
   - Build `part-c/scripts/migrateSqliteToMongo.js` reading `part-c/backups/dailybrew-backup-20261211-182422Z.sqlite` (read-only).
   - Convert `orders`/`tickets` `iso_local_no_tz` timestamps with `+05:30`, `schema_migrations` space datetimes with `Z`, booleans `0/1` → `Boolean`, JSON strings → objects/arrays, seed `counters` with `MAX(id)`, import `/kb/kb-*.json` into `knowledge_articles`, and record `migration_meta`.
   - Verify `--dry-run` and post-migration counts (`1,225` SQLite rows + `18` KB articles).
4. **Add `api/index.js` + `vercel.json` + shared rate-limit store** and verify against a staging Atlas cluster before switching `DB_BACKEND=mongo` in production.
