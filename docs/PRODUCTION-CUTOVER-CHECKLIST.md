# Daily Brew — Production Cutover Checklist (Atlas + Vercel)

Use this checklist **only when you are ready for live Atlas migration and Vercel deployment**. None of these production cutover actions have been executed in this repository yet.

---

## Phase A — Pre-Cutover Local Verification
- [ ] Confirm `git status` contains only intended application changes and **no `.env` secrets**.
- [ ] Run full automated test suite locally:
  ```bash
  npm test
  ```
- [ ] Verify the production SQLite database passes read-only integrity check and create a fresh pre-cutover backup using SQLite's backup API:
  ```bash
  node part-c/scripts/backupSqlite.js
  ```
- [ ] Run the SQLite-to-MongoDB migrator in offline `--dry-run` mode against the verified backup and review counts/warnings:
  ```bash
  node part-c/scripts/migrateSqliteToMongo.js --dry-run --backup <path-to-verified-backup.sqlite>
  ```

---

## Phase B — MongoDB Atlas Setup & Data Migration
- [ ] Provision MongoDB Atlas replica-set cluster and create a scoped `readWrite` database user.
- [ ] Configure Atlas Network Access for your migration workstation and Vercel runtime.
- [ ] Temporarily supply Atlas credentials locally (via environment variables, never committed) and apply migration to an **empty** target database (`--target-db` must match `MONGODB_DB_NAME`):
  ```bash
  node part-c/scripts/migrateSqliteToMongo.js --apply --backup <path-to-verified-backup.sqlite> --target-db dailybrew
  ```
- [ ] Confirm migrator verification output reports **0 mismatches** across all 15 SQLite collections, Knowledge Base articles (including archived records), and `counters` maximum IDs (`users`, `ticket_replies`, `ticket_internal_notes`, `ticket_activity`, `auth_sessions`, `refresh_tokens`, `email_verification_tokens`, `password_reset_tokens`, `audit_logs`, `ai_feedback`).
- [ ] Smoke-test locally against Atlas staging DB with `DB_BACKEND=mongo` before routing live traffic.

---

## Phase C — Vercel Configuration & Google OAuth
- [ ] Confirm `vercel.json` and `api/index.js` are present at repository root.
- [ ] Configure all required environment variables (names listed in [docs/VERCEL-DEPLOYMENT-GUIDE.md](VERCEL-DEPLOYMENT-GUIDE.md)) in Vercel Production/Preview environments:
  - `DB_BACKEND=mongo`, `MONGODB_URI`, `MONGODB_DB_NAME`
  - `NODE_ENV=production`, `FRONTEND_URL`
  - `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `OTP_HASH_SECRET`
  - `ADMIN_BOOTSTRAP_EMAIL`, `ADMIN_BOOTSTRAP_PASSWORD`
  - `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_CALLBACK_URL`
  - `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`
  - `GEMINI_API_KEY`, `GEMINI_TIMEOUT_MS`
- [ ] Add exact `https://<your-domain>/api/auth/google/callback` redirect URI in Google Cloud Console.
- [ ] Deploy preview build first (`vercel`), verify Preview URL, then promote to production (`vercel --prod`).

---

## Phase D — Post-Deploy Smoke Checks
- [ ] `GET https://<your-domain>/` redirects unauthenticated users or returns `401` (dashboard HTML is never served anonymously), while `GET /login` loads login page.
- [ ] `POST /api/auth/login` sets `HttpOnly`, `Secure`, `SameSite=Lax` cookies and CSRF token; reload dashboard and verify `/api/health` shows `ok: true` and `backend: "mongo"`.
- [ ] Test order search (by phone, order ID, AWB), flags, ticket workflow update, editable reply + `ai-draft`, Admin KB CRUD -> immediate Brew Buddy answer reflection, and Google OAuth login/link flow.
- [ ] Verify rate limiting persists across requests (`rate_limits` collection populated in Atlas).

---

## Phase E — Rollback Plan
1. **Vercel application rollback:** Revert immediately to the previous healthy Vercel deployment via the Vercel dashboard or CLI (`vercel rollback`).
2. **Database fallback:** Keep the verified SQLite backup copy intact and read-only (`part-c/backups/dailybrew-backup-20261211-182422Z.sqlite`). Never delete source SQLite files until MongoDB Atlas has run cleanly in production through your retention window.
3. **Partial migration recovery:** If `--apply` is interrupted before completion, inspect `migration_meta` in Atlas or target a clean database before re-running `--apply`.
