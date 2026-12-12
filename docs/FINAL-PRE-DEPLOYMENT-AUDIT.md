# Daily Brew — Final Pre-Deployment Audit Report (Phases 1–5)

**Audit Scope:** Read-only code, schema, migration dry-run, security, and verification audit of `~/Desktop/as` prior to MongoDB Atlas provisioning and Vercel deployment.
**Safety Compliance:** Live SQLite database (`part-c/data/dailybrew.sqlite*`) and Phase 1 backup (`part-c/backups/dailybrew-backup-20261211-182422Z.sqlite`) were preserved untouched; `.env` was never read; no Atlas connection, `--apply` run, `DB_BACKEND` change, seed script, deploy, or git commit/push was executed.

**Migration-readiness follow-up (2026-12-12):** The original audit caveats below were rechecked against the current implementation. TTL indexes are deferred through migration verification, resume verification excludes documents already eligible for TTL deletion, and `rate_limits` has an active JSON Schema validator. Regression tests cover these behaviors. The old caveat descriptions are superseded by this follow-up; an Atlas staging validation is still needed before any real migration.

---

## Executive Summary & Section Ratings

| Audit Area | Rating | Summary |
|---|---|---|
| **1. Migration Compatibility** | **PASS (NEEDS LIVE VALIDATION on Atlas)** | All 18 collections (including `rate_limits`), indexes, counters, and migration metadata align; backup dry-run passes (`valid: true`, 0 errors). TTL-sweep verification race is addressed in the current migrator and covered by regression tests. |
| **2. MongoDB Correctness** | **PASS (with 1 minor suboptimal flow & NEEDS LIVE VALIDATION on Atlas)** | Zero SQLite leakage under `DB_BACKEND=mongo`, fail-fast config/connect with zero silent fallback, atomic counters, multi-doc transactions with 3× transient retries, and warm serverless pooling. Minor double-OTP insert in `/register`. |
| **3. Vercel Deployment Readiness** | **NEEDS LIVE VALIDATION (with 1 runtime timeout config caveat)** | `api/index.js`, `vercel.json`, auth-gated `/` & `/index.html`, in-process Part B execution, bundled assets, and shared MongoDB `rate_limits` pass isolated handler tests. Requires setting `GEMINI_TIMEOUT_MS` <= `9000` ms in Vercel env vars so retries stay inside `maxDuration: 30`. |
| **4. Security** | **PASS (with 1 OAuth SameSite compatibility risk & minor hardening items)** | Strong password hashing (`bcryptjs` cost 12), HMAC OTPs, HS256 JWTs, refresh-token reuse family revocation, OAuth `state`/`nonce` + ID-token `email_verified` checks, password-verified Google linking, RBAC, CSRF double-submit, secret redaction, and Vercel `trust proxy`. `setSessionCookies` uses `SameSite=Strict`, which risks dropping session cookies on cross-site Google OAuth callback redirects in strict browsers. |
| **5. Final Verification** | **PASS** | Latest follow-up: `npm test`: **70/70 passed** (`0` failed); `node --check` passed on all project JS modules (`exit 0`). Isolated `MongoMemoryReplSet` + temp SQLite only — **live Atlas & Vercel checks are NOT YET VALIDATED**. |

---

## Section 1 — Migration Compatibility (`PASS` / `NEEDS LIVE VALIDATION`)

### Verified Passing
- **Schema & `rate_limits` compatibility:** `COLLECTION_NAMES` in [part-c/src/mongo/schemas.js](../part-c/src/mongo/schemas.js) includes all **18** collections (15 operational SQLite collections + `rate_limits`, `counters`, `migration_meta`). `applyMigration()` in [part-c/src/migration/migrator.js](../part-c/src/migration/migrator.js) invokes `ensureCollectionsAndIndexes(db)` first, creating every collection and index — including empty collections (`ticket_replies`, `ticket_internal_notes`, `auth_sessions`, `password_reset_tokens`, `google_link_intents`) and `rate_limits` with its TTL index (`idx_rate_limits_ttl` on `{ resetTime: 1 }`, `expireAfterSeconds: 0`).
- **Dry-run consistency on verified backup:** Running `node part-c/scripts/migrateSqliteToMongo.js --dry-run` against `part-c/backups/dailybrew-backup-20261211-182422Z.sqlite` returned:
  - `integrity: "ok"`, `valid: true`, `0` malformed records, `0` timestamp issues, `0` duplicate IDs, `0` broken references.
  - Exact source-to-target count parity: `orders: 1000`, `tickets: 90`, `ticket_replies: 0`, `ticket_internal_notes: 0`, `ticket_activity: 90`, `users: 4`, `auth_sessions: 0`, `refresh_tokens: 5`, `email_verification_tokens: 1`, `password_reset_tokens: 0`, `google_link_intents: 0`, `oauth_states: 1`, `audit_logs: 30`, `ai_feedback: 1`, `knowledge_articles: 18` (`active: 18`, `archived: 0`), `schema_migrations: 3` -> `migration_meta`.
  - Counter seeds match actual maxima (`users: 4`, `ticket_activity: 90`, `audit_logs: 30`, `ai_feedback: 1`, `email_verification_tokens: 1`, `knowledge_articles: 18`; `0` for empty collections) and use `$max` so counters are never lowered.
- **TTL index safety:**
  - `refresh_tokens` expires `604800`s (7 days) **after** `expires_at`, preserving used/revoked tokens for token-family reuse detection.
  - `email_verification_tokens` and `password_reset_tokens` retain `604800`s post-expiry grace; `google_link_intents` and `oauth_states` retain `3600`s; `auth_sessions` and `rate_limits` expire at `0`s past expiry/`resetTime`.
  - Permanent records (`orders`, `tickets`, `ticket_replies`, `ticket_internal_notes`, `ticket_activity`, `users`, `audit_logs`, `ai_feedback`, `knowledge_articles`, `counters`, `migration_meta`) have no TTL.
- **Idempotency & Resumability:** Refuses if `migration_meta.status === 'completed'`, refuses overwriting non-empty conflicting target collections, checkpoints per collection (`collection_progress`), verifies `canonicalEqual` on in-progress retries, and performs post-insert count verification.

### Current Caveats / Live Checks Needed
- **Atlas validation remains outstanding:** Local `MongoMemoryReplSet` coverage validates schema enforcement, index setup, deferred TTL creation, and resume behavior. Verify collection validators and TTL indexes against the actual Atlas staging tier before a real apply.
- **TTL verification behavior:** `applyMigration()` calls `ensureCollectionsAndIndexes(db, { includeTtl: false })` before inserts and count/key verification, then activates TTL indexes. For resumes where TTL indexes already exist, `getMinimumExpectedDocs()` excludes rows whose TTL retention has elapsed. Its regression test exercises the expired `oauth_states` fixture and confirms the TTL index is installed only after verification.
- **`rate_limits` schema:** `COLLECTION_VALIDATORS.rate_limits` requires `_id`, `totalHits`, and BSON Date `resetTime`; local integration tests reject negative hit counts, invalid date types, and a missing `resetTime`, while accepting a valid record.

---

## Section 2 — MongoDB Correctness (`PASS` / `NEEDS LIVE VALIDATION`)

### Verified Passing
- **Strict MongoDB isolation:** Audit of `mongoApi.js`, `dbBackend.js`, `serverlessApp.js`, `part-b/src/kbLoader.js`, `part-b/src/apiServer.js`, and `api/index.js` confirmed zero `better-sqlite3` or `.prepare(` usage; `authStore.js` and `auth.js` route exclusively through MongoDB repositories when `DB_BACKEND=mongo`.
- **Fail-fast guarantees:** `validateDatabaseConfig()` and `initializeDatabaseBackend()` reject invalid `DB_BACKEND` or missing/unreachable `MONGODB_URI` cleanly (`500` / `503`) without silent fallback to SQLite.
- **Transactions, atomicity & concurrency:** Multi-document state transitions (`registerWithVerificationOtp`, `verifyEmailAndActivate`, `registerGoogleUser`, `rotateRefreshToken`, `revokeRefreshFamily`, `completePasswordReset`, `createGoogleLinkChallenge`, `completeGoogleLink`, `issueRefreshSession`, `transitionAccountState`, `updateProfile`, `ticketsRepo` workflow/note/reply updates, and `knowledgeBaseRepo` CRUD + audit logs) execute inside `runInTransaction` with up to 3 transient error retries. Counters (`nextSequence`) use atomic `$inc` outside transactions, and `rateLimitStore` uses a single atomic aggregation-pipeline `findOneAndUpdate`.
- **Connection pooling & cold start:** `getSharedMongoConnection()` caches a single connected client promise (`MONGODB_MAX_POOL_SIZE`, default `10`) and clears `sharedPromise` on connection errors; `getServerlessApp()` similarly clears `cachedAppPromise` on startup failure.

### Discovered Minor Issue
- **Double OTP insertion during password registration (`part-c/src/routes/auth.js:383-424`):** `/register` calls `registerPasswordUser` with placeholder `otpTokenHash: 'pending'` (allocating OTP sequence #1) and then immediately calls `persistOtpCode` (marking #1 consumed and allocating OTP sequence #2 with the real HMAC code). Behavior is correct in tests (`findLatestActiveOtp` filters `consumed_at: null`), but creates unnecessary document/counter churn and splits registration + OTP persistence across two transactions.

---

## Section 3 — Vercel Deployment Readiness (`NEEDS LIVE VALIDATION`)

### Verified Passing
- **Routing & protected HTML boundary:** `vercel.json` routes `/(.*)` -> `/api/index.js` (`version: 2`, `maxDuration: 30`, `includeFiles: "{kb/**,part-b/results/**,part-c/public/**}"`). Requests to `/` and `/index.html` execute Express `requireAuth` (never bypassed by CDN static serving), while public auth pages (`login.html`, `register.html`, `verify-email.html`, etc.) and frontend JS/CSS stay accessible via `express.static(..., { index: false })`.
- **In-process Part B + shared KB:** `api/index.js` bridges `part-b/src/optimized.js` + `part-b/src/kbLoader.js` directly in-process when `BREW_BUDDY_URL` is unset or localhost (zero cross-imports between `part-b/` and `part-c/`). Admin KB edits/deletes trigger `invalidateKbCache()`, verified by `mongoPhase5.test.js`.
- **Shared persistent rate limiting:** `createMongoRateLimitStore` shares fixed windows across separate Express instances via MongoDB `rate_limits`.

### Discovered Runtime Risk
- **Gemini retry budget vs Vercel `maxDuration: 30` (`part-b/src/geminiClient.js` + `vercel.json` + `docs/VERCEL-DEPLOYMENT-GUIDE.md`):** `geminiClient.js` defaults `DEFAULT_TIMEOUT_MS` (`GEMINI_TIMEOUT_MS`) to `30000` ms and performs up to `3` attempts with `1000` ms + `2000` ms backoff (~`93` s worst case). Leaving `GEMINI_TIMEOUT_MS` at `30000` (or even `20000`, as noted in `VERCEL-DEPLOYMENT-GUIDE.md`) can hit Vercel's `30` s `maxDuration` timeout if Gemini stalls across 2+ attempts. Set `GEMINI_TIMEOUT_MS=8000` (or `9000`) on Vercel so all 3 attempts fit inside 30s. (SMTP timeouts in `authMailer.js` are `8000`/`8000`/`12000` ms, safely within limits.)

---

## Section 4 — Security Audit (`PASS` — 1 OAuth SameSite Caveat + Minor Hardening)

### Verified Passing
- **Auth & Tokens:** Strong password validation, `bcryptjs` (`12` rounds), HMAC-SHA256 verification/reset OTPs (`10` min TTL, max `5` attempts, `60` s resend cooldown), `HS256` access JWTs (`10` min, strict `iss`/`aud`), single-use `refresh_tokens` with reuse detection revoking the entire `family_id`, single-use `password_reset_tokens` revoking all sessions/refresh families.
- **Google OAuth & Account Linking:** Verifies `iss`, `email_verified`, `nonce`, and `oauth_states` (`findOneAndDelete`); linking requires an active approved account, verified email, current password verification (`google/link`), and enforces unique partial `google_id` constraint.
- **RBAC, Privacy, Secrets & Proxy:** Strict `admin` vs `support_agent` checks on `/api/auth/users*`, `/api/knowledge-base` mutations, and ticket assignment filters; strict `customer_phone` ownership check + PII scrubbing on `/ai-draft`; `redactMongoUri()` + `sanitizeErrorMessage()` prevent secret leaks in tested error paths; `VERCEL === '1'` enables `app.set('trust proxy', 1)`; `cors()` restricts cross-origin access to `FRONTEND_URL`.

### Discovered Security / Compatibility Caveats
1. **`SameSite=Strict` on Session Cookies May Break Cross-Site Google OAuth Redirect (`part-c/src/routes/auth.js:59, 314-316, 816, 824`):**
   - `cookieString()` defaults to `sameSite = 'Strict'`. While `STATE_COOKIE` and `NONCE_COOKIE` explicitly use `SameSite=Lax`, `setSessionCookies()` sets `dailybrew_access`, `dailybrew_refresh`, and `dailybrew_csrf` with **`SameSite=Strict`**.
   - On `GET /api/auth/google/callback`, Google redirects back cross-site and the handler immediately responds `302 /` with `SameSite=Strict` cookies. Strict browsers may withhold `SameSite=Strict` cookies across that redirect chain, bouncing users back to `/login.html` after Google sign-in. Changing session cookies (or OAuth-issued session cookies) to `SameSite=Lax` is recommended and requires re-testing before enabling Google OAuth in production. *(Also note `docs/VERCEL-DEPLOYMENT-GUIDE.md` inaccurately described session/CSRF cookies as `SameSite=Lax` and described `csrfProtection` as checking `Origin`/`Referer`, whereas `csrfProtection` in `auth.js:78-88` performs double-submit cookie/header verification while `cors()` enforces `FRONTEND_URL` `Origin` checks.)*
2. **Production 500 Error Messages (`part-c/src/app.js:193-198`):** Unexpected `500` errors currently serialize `err.message` directly rather than masking unknown internal errors in `NODE_ENV=production`.
3. **CSS Inline Style Policy (`part-c/src/app.js:66`):** Helmet CSP allows `'unsafe-inline'` in `styleSrc` while keeping `scriptSrc` locked to `'self'`.

---

## Section 5 — Verification Results (Isolated Only)

- **`npm test`:** **67 passed, 0 failed** across `part-b/tests/*.test.js` and `part-c/tests/*.test.js` using `MongoMemoryReplSet` and isolated temp SQLite files.
- **`node --check`:** Passed (`exit 0`) on `api/index.js`, `start.js`, `part-b/src/*.js`, `part-c/src/*.js`, `part-c/src/**/*.js`, and `part-c/scripts/*.js`.
- **Source Integrity:** Live SQLite (`part-c/data/dailybrew.sqlite*`) and backup (`part-c/backups/dailybrew-backup-20261211-182422Z.sqlite`) confirmed untouched.

> Isolated tests confirm application and migrator logic locally against `MongoMemoryReplSet`, **not** live Atlas connectivity, real Google OAuth browser redirects, real SMTP delivery, or real Vercel edge routing.

---

## Exact Blockers Before Actions

### Blockers Before MongoDB Atlas Migration (`--apply`)
1. Provision an Atlas replica-set cluster, create a scoped `readWrite` database user, and allowlist the migration host IP.
2. Supply real `MONGODB_URI` and explicit empty `--target-db` / `MONGODB_DB_NAME` at runtime.
3. Create a fresh verified backup and run a dry-run against that exact backup before migration.
4. Validate `ensureCollectionsAndIndexes` and all `$jsonSchema` / TTL indexes against an Atlas staging DB before production cutover.

### Blockers Before Live Vercel Production Deployment
1. Complete Atlas migration and verify `DB_BACKEND=mongo` works cleanly against the Atlas staging/production DB.
2. Configure all required Vercel environment variables: `DB_BACKEND=mongo`, `MONGODB_URI`, `MONGODB_DB_NAME`, `NODE_ENV=production`, `FRONTEND_URL`, `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `OTP_HASH_SECRET`, `ADMIN_BOOTSTRAP_EMAIL`, `ADMIN_BOOTSTRAP_PASSWORD`, `SMTP_*`, `GEMINI_API_KEY`, `GOOGLE_CLIENT_*`, `GOOGLE_CALLBACK_URL`, and **`GEMINI_TIMEOUT_MS=8000`** (to fit 3 retry attempts inside `maxDuration: 30`).
3. Configure Google Cloud Console Authorized Redirect URI (`https://<your-domain>/api/auth/google/callback`) and Atlas Network Access for Vercel.
4. Resolve or live-test the `SameSite=Strict` Google OAuth callback cookie behavior (`auth.js:59, 314-316`) across real browsers on Preview URL before enabling Google OAuth for production users.

---

## Final Recommendation

**READY FOR A FRESH BACKUP AND MIGRATION DRY-RUN.** The code review and regression coverage address the identified TTL race and confirm the `rate_limits` validator. Create a fresh SQLite backup, verify its integrity, and run `--dry-run` against that exact file. Atlas schema/index behavior still needs staging validation before any `--apply`; the separate Vercel and OAuth checks above also remain open before production deployment.
