# Daily Brew — Vercel Deployment Architecture & Guide

This guide describes how Daily Brew (Part C customer support dashboard + Part B Brew Buddy AI assistant) is structured for Vercel Serverless deployment using MongoDB Atlas. **Do not perform production cutover or commit secrets when configuring this setup.**

---

## 1. Architecture Overview on Vercel

| Concern | Local Dev (`npm start`) | Vercel Serverless (`vercel.json` -> `api/index.js`) |
|---|---|---|
| **Process Model** | `start.js` launches Part B (`3101`) + Part C (`3000`) | Single Node.js >= 20 Serverless Function (`api/index.js`) with `maxDuration: 30` |
| **Database** | `DB_BACKEND=sqlite` (default) or `mongo` | `DB_BACKEND=mongo` (required; local SQLite is not durable on serverless) |
| **MongoDB Pooling** | `getSharedMongoConnection()` (`maxPoolSize: 10`) | Warm-container reuse of pooled `MongoClient` + `getServerlessApp()` |
| **Part B ↔ Part C** | HTTP calls to `BREW_BUDDY_URL` (`127.0.0.1:3101`) | `api/index.js` bridges `part-b/src/optimized.js` + `part-b/src/kbLoader.js` directly in-process when `BREW_BUDDY_URL` is unset or localhost (zero cross-imports between `part-b/` and `part-c/`) |
| **Static Assets & Auth** | Express serves `part-c/public/`, gating `/` & `/index.html` behind `requireAuth` | `vercel.json` rewrites `/(.*)` -> `/api/index.js` so `/` and `/index.html` always execute `requireAuth` and `helmet` CSP headers (never bypassed by static CDN routing) |
| **Knowledge Base** | Local `/kb/*.json` or MongoDB `knowledge_articles` | Shared MongoDB `knowledge_articles` (`status: 'active' \| 'archived'`) with `invalidateKbCache()` on Admin KB mutations |
| **Rate Limiting** | In-memory or MongoDB `rate_limits` | Atomic MongoDB `rate_limits` TTL collection (`createMongoRateLimitStore`) shared across concurrent serverless containers |

---

## 2. Included Files (`vercel.json`)

```json
{
  "$schema": "https://openapi.vercel.sh/vercel.json",
  "version": 2,
  "functions": {
    "api/index.js": {
      "maxDuration": 30,
      "includeFiles": "{kb/**,part-b/results/**,part-c/public/**}"
    }
  },
  "rewrites": [
    {
      "source": "/(.*)",
      "destination": "/api/index.js"
    }
  ]
}
```

- `part-c/public/**` is bundled with `api/index.js` so `express.static` and authenticated `res.sendFile` for `/` and `/index.html` work without filesystem misses.
- `part-b/results/**` is bundled read-only for the `/api/analytics` evaluation benchmark table.
- `kb/**` is bundled read-only as an optional seed/fallback reference.
- `maxDuration: 30` allows Gemini API (`GEMINI_TIMEOUT_MS`) and SMTP (`8000`–`12000` ms) requests to finish within function limits. Keep `GEMINI_TIMEOUT_MS` ≤ `20000` on Vercel Hobby/Pro so clean fallback errors return before the 30 s function limit.

---

## 3. Required Vercel Environment Variables (Names Only)

Configure these in **Vercel Project Settings → Environment Variables** (never commit secrets):

### Database & Backend
- `DB_BACKEND` — set to `mongo`
- `MONGODB_URI` — MongoDB Atlas SRV connection string (`mongodb+srv://...`)
- `MONGODB_DB_NAME` — explicit database name (e.g. `dailybrew`)
- `MONGODB_MAX_POOL_SIZE` — optional pool limit (recommended `5`–`10` per function instance)
- `MONGODB_SERVER_SELECTION_TIMEOUT_MS` — optional timeout (recommended `5000`)

### Auth, Cookies, Proxy & Runtime
- `NODE_ENV` — `production` (enforces `Secure` cookies; Vercel sets `VERCEL=1` which enables `app.set('trust proxy', 1)`)
- `FRONTEND_URL` — exact HTTPS deployment origin (e.g. `https://<your-domain>`)
- `JWT_ACCESS_SECRET` — strong random secret (>= 32 chars)
- `JWT_REFRESH_SECRET` — independent strong random secret (>= 32 chars)
- `OTP_HASH_SECRET` — independent strong random secret (>= 32 chars)
- `ADMIN_BOOTSTRAP_EMAIL` — initial Admin email (bootstrapped once if no approved Admin exists)
- `ADMIN_BOOTSTRAP_PASSWORD` — strong initial Admin password (>= 12 chars)

### Google OAuth 2.0
- `GOOGLE_CLIENT_ID`
- `GOOGLE_CLIENT_SECRET`
- `GOOGLE_CALLBACK_URL` — exact HTTPS URL: `https://<your-domain>/api/auth/google/callback`

### Email (SMTP) & AI (Gemini)
- `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`
- `GEMINI_API_KEY`
- `GEMINI_OPTIMIZED_MODEL` (optional override)
- `GEMINI_TIMEOUT_MS` (recommended `15000`–`20000` on Vercel)

### Optional Service Overrides
- `BREW_BUDDY_URL` — omit or keep unset on Vercel to use the in-process Part B handler in `api/index.js`; set only if deploying Part B to a separate remote HTTPS URL (along with `BREW_BUDDY_INTERNAL_TOKEN`)
- `TICKET_SLA_LOW_HOURS`, `TICKET_SLA_MEDIUM_HOURS`, `TICKET_SLA_HIGH_HOURS`, `TICKET_SLA_URGENT_HOURS`

---

## 4. Proxy, Cookies & CSRF on Vercel

1. **Trusted Proxy:** `part-c/src/app.js` enables `app.set('trust proxy', 1)` automatically when `VERCEL === '1'` (or `TRUST_PROXY=1`), ensuring `req.ip` reflects `X-Forwarded-For` for `rate_limits` and `req.secure` reflects HTTPS termination.
2. **Cookies & CSRF:**
   - Access token cookie (`dailybrew_access`), refresh token cookie (`dailybrew_refresh` scoped to `/api/auth`), and double-submit CSRF cookie (`dailybrew_csrf`) use `SameSite=Lax` and `Secure` in `NODE_ENV=production`.
   - `csrfProtection` checks the `X-CSRF-Token` header against the `dailybrew_csrf` cookie using constant-time comparison and validates `Origin` / `Referer` against `FRONTEND_URL` / request host.
3. **Google OAuth Configuration:**
   - Register `https://<your-domain>/api/auth/google/callback` in Google Cloud Console under Authorized Redirect URIs.
   - `oauth_states` and `google_link_intents` are stored in MongoDB TTL collections (`expires_at`), so OAuth redirects remain stateless across serverless instances.

---

## 5. MongoDB Atlas Network & Connection Notes

- Configure Atlas **Network Access** cleanly for Vercel (either Vercel Atlas integration / VPC peering on M10+ or controlled IP access list per your Atlas setup).
- Do not rely on `part-c/data/dailybrew.sqlite` or writable `/kb` JSON files on Vercel — all reads/writes in `DB_BACKEND=mongo` target MongoDB Atlas collections.
- Local development remains unchanged: `DB_BACKEND=sqlite npm start` runs SQLite + local HTTP servers cleanly.
