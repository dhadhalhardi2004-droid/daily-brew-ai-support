# Daily Brew — Tech Intern Assignment (Part B + Part C)

JavaScript / Node.js implementation of the Daily Brew assignment covering:
- **Part B (Mandatory):** *Brew Buddy* AI assistant cost & quality optimization using Gemini API (`@google/genai`), BM25 + Hinglish retrieval, and safe order-status bypass.
- **Part C:** *"Where is my order?"* internal customer support dashboard using Express, SQLite (`better-sqlite3`), and vanilla HTML/CSS/JS.

### Product workspace upgrade

Part C now includes **Overview, Orders, Customers, Support Inbox, Brew Buddy AI, Analytics, Knowledge Base, and Settings**. It preserves the assignment workflows and adds SQLite-backed metrics, bounded order pagination, customer profiles, transparent rule-based ticket priority, saved reply history, AI source excerpts, and persisted answer feedback. Analytics includes monthly revenue and ticket volume, status breakdowns, and rule-based ticket categories. Ticket reply suggestions use a constrained AI draft mode and remain editable. The interface uses a responsive warm coffee palette and works as an internal operations prototype. Brew Buddy also offers optional browser-native English-India voice dictation and read-aloud, plus an Overview audio briefing built from the latest loaded dashboard metrics; these controls gracefully disable when browser speech features are unavailable.

The order detail timeline shows only the actual creation date and current recorded status; no shipment events are fabricated. Charts use database aggregations, while evaluation analytics read the saved result JSON and label incomplete runs as partial. The Knowledge Base reads the root `/kb` JSON entries directly; Admins can add, edit, and archive-delete articles, while Support Agents have read-only access. Article IDs are retained, archived IDs are not reused, and retrieval reads the current files so edits are reflected without a second KB copy or SQLite migration. Feedback informs analytics only and does not train the model. Accounts use bcrypt password hashes, email verification, automatic activation after verified email or Google OIDC, short-lived signed access JWT cookies, rotating opaque refresh cookies, CSRF checks, and Admin / Support Agent authorization. All business APIs validate current account status and role on the server. Registration and password reset email require SMTP configuration; Google sign-in requires a configured OAuth web client. Neither provider was verified against live credentials as part of the offline test suite.

`npm start` launches the Part B Brew Buddy API on loopback port 3101 and Part C on port 3000. The two code trees remain decoupled and communicate over HTTP using a random per-launch internal token. Gemini is called only by the server. Live courier connections and sending through WhatsApp/email are out of scope.

---

## 1. Run It in Under 5 Minutes

### Prerequisites
- **Node.js 20+** (verified on `v20.20.2`) and **npm**

### Setup
```bash
# 1. Install dependencies
npm install

# 2. Configure environment variables (for live Part B Gemini evaluation)
test -f .env || cp .env.example .env
# Set ADMIN_BOOTSTRAP_EMAIL and a unique ADMIN_BOOTSTRAP_PASSWORD (12+ characters).
# For registration and password reset, configure SMTP variables below.
# Set GEMINI_API_KEY only if you want live Brew Buddy answers/evaluation.

# 3. Generate ~1,000 orders + tickets CSVs and seed SQLite database (Part C)
npm run setup:part-c

# 4. Run all automated tests (offline, no API key needed)
npm test

# 5. Start the operations workspace and local Brew Buddy service
npm start
# Open http://localhost:3000
```

Environment variables are documented in [.env.example](.env.example). `ADMIN_BOOTSTRAP_EMAIL` and `ADMIN_BOOTSTRAP_PASSWORD` create the first administrator when no approved active administrator exists; they are not public registration fields. Choose a unique password that meets the 12-character mixed-case, digit, and symbol policy. Bootstrap runs automatically when the Part C server starts. It only inserts a new Admin for an unused email; it never promotes an existing user or changes an existing Admin's password. If bootstrap credentials are partially configured or invalid, startup fails with a credential-safe error. If the configured email belongs to a non-Admin account, startup also fails without changing that account. `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, and `OTP_HASH_SECRET` must each be independently generated random values of at least 32 characters in production; local development uses ephemeral process-only fallback secrets when blank. SMTP fields enable registration verification and password reset mail. Google OAuth fields enable the official authorization-code flow. `GEMINI_API_KEY` is required only for live Brew Buddy answers/evaluation. `GEMINI_BASELINE_MODEL` and `GEMINI_OPTIMIZED_MODEL` optionally override model IDs; `USD_TO_INR` sets the estimate conversion rate; `GEMINI_TIMEOUT_MS` sets the per-request timeout; `PORT` sets the Part C server port; `BREW_BUDDY_PORT` sets the local AI service port; `BREW_BUDDY_URL` configures the Part C proxy target; `FRONTEND_URL` sets the allowed browser origin; and `DB_PATH` optionally overrides the SQLite file location. `npm start` generates the internal Part B service token at runtime. Do not set or commit that token.

No demo credentials are hardcoded. To bootstrap a local Admin, set a valid `ADMIN_BOOTSTRAP_EMAIL` and strong `ADMIN_BOOTSTRAP_PASSWORD` in the ignored `.env`, then run `npm start`; login is at `http://localhost:3000/login.html`. Bootstrap is create-only: changing the environment password later does not reset an existing account. Public email accounts become active after OTP verification, and first-time Google accounts become active after server-verified OIDC identity. Existing verified active `pending_approval` accounts are safely migrated to `approved`; suspended, rejected, unverified, and inactive records are not activated by this migration. Admins can still view users, reject pending unverified requests, suspend active users, and reactivate suspended users via **User Management**. Support Agents cannot access user-management APIs or choose their own role. New email accounts are blocked only until OTP verification. Access JWTs live for 10 minutes; refresh tokens live for 7 days, rotate on use, and are stored only as hashes. Cookies are HttpOnly (the separate CSRF token is intentionally readable by same-origin frontend JavaScript), SameSite=Strict, and Secure in production. Revocation is checked against SQLite on every protected request.

### Configure SMTP (registration and password reset)

Obtain SMTP host, port, username, password/app password, and verified sender address from your mail provider. Put them in the ignored `.env` as `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, and `SMTP_FROM`. Port 465 uses implicit TLS; port 587 uses STARTTLS. Do not commit credentials. If these values are absent, registration and reset emails cannot be sent; password login for an already bootstrapped Admin remains available.

### Configure Google OAuth (optional)

In Google Cloud Console, create or select a project. Configure the OAuth consent screen (choose **External** for eligible accounts outside one Google Workspace organization; use **Internal** only when all users belong to the owning Workspace organization) and add test users while the app is in Testing. Under Google Auth Platform → Clients, create an OAuth Client ID of type **Web application**. Set Authorized JavaScript origins to `http://localhost:3000` for local use (Google’s local-development guidance also lists `http://localhost`); for production, add the exact public origin such as `https://support.example.com` with no path. Add the redirect URI exactly as `http://localhost:3000/api/auth/google/callback` locally. The code’s actual handler is `GET /api/auth/google/callback`, configured by `GOOGLE_CALLBACK_URL` (the `.env.example` default matches). For production, set that variable and the client’s Authorized redirect URI to the same full HTTPS URL, including path and port if any. Redirect URIs must exactly match the configured value. Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `GOOGLE_CALLBACK_URL` in `.env`; keep the Client Secret server-side. The server validates Google’s signed ID token, issuer, audience, expiration, verified email, nonce, and state. New Google identities activate immediately as Support Agents. If the verified Google email belongs to an existing verified, active account, the user is sent to a short-lived linking page and must re-enter that account’s current password; password, role, and user ID are preserved. Suspended, rejected, or unverified accounts cannot link. Live OAuth and SMTP delivery require provider credentials and have not been represented as verified by automated tests. See Google’s [web-server OAuth guide](https://developers.google.com/identity/protocols/oauth2/web-server?csw=1) and [web client ID setup](https://developers.google.com/identity/oauth2/web/guides/get-google-api-clientid).

To run **Part B** live evaluation against the Gemini API (requires a valid `GEMINI_API_KEY` in `.env`):
```bash
# Runs evaluation (automatically saves incrementally after each question and resumes missing/failed items)
npm run eval

# Force a clean rerun from scratch (ignores prior saved JSON results)
node eval/runEval.js --fresh
```

---

## 2. Project Architecture

Part B and Part C are cleanly separated with zero cross-imports:

```text
/
├── kb/                      # 5 mandatory + 13 custom structured JSON KB entries
├── eval/                    # 15 test questions, expected.md, and runEval.js
├── start.js                 # Launches Part B + Part C without source-tree cross-imports
├── part-b/                  # Brew Buddy API, baseline.js, optimized.js, retriever.js, bypass.js
├── part-c/                  # Order Support Tool (CSV generator, SQLite DB, Express API, UI)
│   ├── data/                # orders.csv (1,000 rows), tickets.csv (90 rows), dailybrew.sqlite
│   ├── scripts/             # generateCsv.js, seedDb.js
│   ├── src/                 # db.js, services/, routes/, app.js, server.js
│   └── public/              # Vanilla HTML/CSS/JS support dashboard
├── ai-logs/                 # Log instructions; no historical transcript was supplied
├── AGENTS.md                # AI coding instructions & guardrails
└── AI_NOTES.md              # Evidence-based review notes and history limitation
```

### Part B Architecture (`baseline.js` vs `optimized.js`)
- **`part-b/src/baseline.js`**: Direct JavaScript port of the supplied `baseline.py`. Concatenates every file in `kb/` into the system prompt on every request and calls `GEMINI_BASELINE_MODEL` (`gemini-3.5-flash` by default).
- **`part-b/src/optimized.js`**: Reduces token use and estimated cost while answer quality is evaluated against the same question set via:
  1. **Order-Status Bypass (`bypass.js`)**: Detects order tracking / `"where is my order"` queries (while excluding damaged-item or policy questions) and replies with the `kb-004` support handoff using **0 LLM tokens**.
  2. **BM25 + Hinglish Retrieval (`retriever.js`)**: Scores KB entries with BM25, expands common Hinglish terms (`kitne din`, `chalega`, `kaise banaye`, `garbhvati`, `dava`), applies a medical-safety guard so `kb-003` is always included on health questions, and injects only the **top 3** matching entries. When no entries match, a fixed fallback answers without calling the LLM.
  3. **Cheaper Model Tier**: Routes remaining retrieval-augmented calls to `GEMINI_OPTIMIZED_MODEL` (`gemini-3.5-flash-lite` by default).

---

## 3. Part B: Baseline vs. Optimized Results & Cost Formula

### Cost Formula & Model Pricing
Token counts are taken directly from Gemini's `usageMetadata.promptTokenCount` and `usageMetadata.candidatesTokenCount`.

Using Google's published Gemini Developer API standard rates ([pricing](https://ai.google.dev/gemini-api/docs/pricing), checked 8 Dec 2026) and `1 USD = ₹85`:
- **`gemini-3.5-flash`** (Baseline): `$1.50` / 1M input tokens, `$9.00` / 1M output tokens
- **`gemini-3.5-flash-lite`** (Optimized): `$0.30` / 1M input tokens, `$2.50` / 1M output tokens

$$\text{Cost per question (₹)} = \left(\frac{\text{input\_tokens}}{1{,}000{,}000} \times P_{\text{in}} + \frac{\text{output\_tokens}}{1{,}000{,}000} \times P_{\text{out}}\right) \times 85$$

$$\text{Est. cost per 1,000 questions (₹)} = \left(\frac{\sum \text{Cost per successful question}}{N_{successful}}\right) \times 1{,}000$$

### Latest Evaluation Run (9 Dec 2026)

Both result files contain one record for each of the 15 unique questions. The baseline has 6 successful answers and 9 provider quota failures. The optimized run completed all 15 questions, including deterministic fallbacks and 5 order-status bypasses. No missing baseline answers are treated as successes. Costs use published standard paid rates; per-1,000 values extrapolate from each version's successful records. The baseline is a partial benchmark; the optimized run is complete.

| Version | Avg input tokens | Avg output tokens | Est. cost per 1,000 questions (₹) | Avg latency (s) | Good answers |
|---|---:|---:|---:|---:|---:|
| Baseline (`gemini-3.5-flash`, full KB; 6 success, 9 failed) | 2,053.5 | 57.5 | ₹305.81 | 9.72 | 5/6 completed |
| Optimized (`gemini-3.5-flash-lite` + BM25 + bypass; 15 success, 0 failed) | 195.9 | 33.6 | ₹12.13 | 2.46 | 15/15 |

Good-answer counts are manual checks of completed answers against [eval/expected.md](eval/expected.md); failed baseline questions are excluded. Baseline Q6 included an invented support email and hours, so it was marked bad. All 15 optimized answers were checked against the criteria and marked good. The 9 baseline failures can be retried with `npm run eval`; successful answers resume without duplication. Raw answers and usage records are saved in `part-b/results/`.

---

## 4. Part C: Order Support API Endpoints

| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/api/auth/login` | Verifies credentials and issues an HttpOnly session cookie |
| `POST` | `/api/auth/register` | Creates a pending Support Agent account and sends email OTP |
| `POST` | `/api/auth/verify-email` | Verifies one-time email code and activates the account |
| `POST` | `/api/auth/resend-verification` | Resends verification code subject to cooldown/rate limits |
| `POST` | `/api/auth/forgot-password`, `/api/auth/reset-password` | Generic reset request and single-use OTP password update |
| `GET` | `/api/auth/google/start`, `/api/auth/google/callback` | Google OAuth 2.0 authorization-code flow (optional configuration) |
| `GET` | `/api/auth/google/link-intent` | Read the short-lived Google link challenge (email only) |
| `POST` | `/api/auth/google/link` | CSRF-protected account password re-authentication and Google linking |
| `POST` | `/api/auth/refresh` | Rotates the refresh token and issues a new access token |
| `POST` | `/api/auth/logout` | Revokes the current refresh-token family and clears cookies (CSRF required) |
| `GET` | `/api/auth/session` | Returns current approved session, or unauthenticated state |
| `GET` | `/api/auth/profile`, `PATCH /api/auth/profile` | Read/update the signed-in user’s own name |
| `GET` | `/api/auth/users?status=` | Admin-only account list, optionally filtered by status |
| `POST` | `/api/auth/users/:id/approve\|reject\|suspend\|reactivate` | Admin-only account lifecycle controls (CSRF required) |
| `GET` | `/api/health` | Returns DB status and counts (`orders`, `tickets`, `openTickets`) |
| `GET` | `/api/orders/search?q=<query>` | Searches by `order_id`, `awb`, or `customer_phone`; returns **all** orders for that customer sorted newest first |
| `GET` | `/api/tickets?status=&priority=&assignedTo=&overdue=&q=` | Search/filter ticket workflow, priority, assignee, SLA and customer/order identifiers |
| `PATCH` | `/api/tickets/:ticketId/workflow` | Update workflow status, priority, and (Admin only) agent assignment; Support Agents can assign only to themselves |
| `POST` | `/api/tickets/:ticketId/internal-notes` | Add a staff-only note (never included in customer replies) |
| `GET` | `/api/tickets/:ticketId/activity` | Returns staff-visible ticket activity and reply history |
| `POST` | `/api/tickets/:ticketId/ai-draft` | Generates an editable, retrieved-context reply draft; never sends or saves it |
| `POST` | `/api/tickets/:ticketId/reply` | Persists an explicitly reviewed reply, status, and AI-assisted indicator |
| `GET` | `/api/flags?days=7` | Lists orders `shipped` more than `days` ago and customers with `> 1` open ticket |
| `GET` | `/api/overview` | Real SQLite KPIs, status counts, monthly revenue, recent orders and tickets |
| `GET` | `/api/orders?status=all&page=1&limit=25&delayed=false` | Paginated newest-first orders with status and delayed filters |
| `GET` | `/api/customers?q=&page=1&limit=25` | Customer aggregation searchable by name, recorded email, phone, or order ID; groups only by normalized phone identifier |
| `GET` | `/api/customers/:phone` | Customer 360 profile, orders, tickets, staff interaction timeline, and recorded issue themes |
| `GET` | `/api/analytics` | Business metrics, partial/complete evaluation metrics, and AI feedback counts |
| `GET` | `/api/knowledge-base?q=&category=` | Search root JSON knowledge entries; responses retain article IDs and categories |
| `POST` | `/api/knowledge-base` | Admin-only validated article creation |
| `PUT` | `/api/knowledge-base/:id` | Admin-only validated article update |
| `DELETE` | `/api/knowledge-base/:id` | Admin-only archive delete; archived IDs are reserved |
| `POST` | `/api/brew-buddy/answer` | Proxies to the separate loopback Part B service and returns retrieved source metadata |
| `POST` | `/api/brew-buddy/feedback` | Persists helpful/not-helpful feedback and source IDs to SQLite |
| `GET` | `/api/tickets/:ticketId/replies` | Returns persisted reply history |

### Key Behavior & Rules
- **Seed integrity:** Preserves `DB10231`–`DB10234` and `T501`–`T502` verbatim while expanding `orders.csv` to 1,000 rows and `tickets.csv` to 90 rows.
- **Suggested replies:** Adapts to `packed`, `shipped` (with escalation note when delayed > 7 days), `delivered`, `returned`, and missing-order fallback without making unsupported promises about refund timelines, replacements, or delivery dates.
- **Flags:**
  1. `status = 'shipped'` and `created_at` older than 7 days (`created_at` is used as the timestamp since the CSV schema has no separate `shipped_at` column).
  2. Customers with `COUNT(*) > 1` where `tickets.status = 'open'`.

Customer and analytics routes use parameterized SQLite queries. Pagination is bounded to 100 rows. Ticket priority is a displayed rule-based or agent-set value, not a machine-learning score. Additive migration 3 adds workflow state, priority, assignment, SLA timestamps, optional ticket email, AI-assisted reply metadata, internal notes, and ticket activity. Existing `tickets.status` remains `open`/`resolved` for compatibility; the new workflow field supports Open, In Progress, Pending Customer, and Resolved. Internal notes and activity APIs require the authenticated workspace session. AI ticket drafts send a sanitized current ticket message and at most one matched/latest order record to the existing retrieval-backed Part B service; the draft is not persisted until an agent explicitly saves it. No outbound email or messaging provider is configured, so Save Reply records the reply in SQLite rather than sending it to a customer. Default SLA targets are 48/24/8/4 hours (Low/Medium/High/Urgent), configurable with `TICKET_SLA_LOW_HOURS`, `TICKET_SLA_MEDIUM_HOURS`, `TICKET_SLA_HIGH_HOURS`, and `TICKET_SLA_URGENT_HOURS`. Legacy source timestamps have no timezone marker; newly written workflow and SLA timestamps use UTC ISO timestamps. Customer identity is based on exact normalized phone numbers, never names. The order/ticket seed inserts missing rows only and no longer clears existing business records.

All Part C business APIs require an approved authenticated session. State-changing cookie-authenticated requests require a matching CSRF cookie/header pair. The dashboard document redirects unauthenticated visitors to sign-in; pending, rejected, or suspended accounts cannot reach it or business APIs. User lifecycle endpoints require Admin role on the server. The Part B loopback endpoint also requires a random internal token supplied by `npm start`; direct unauthenticated calls are rejected. Automated business-route tests opt out of auth only in isolated fixtures; auth integration tests exercise the protected app path.

### Screenshots

- Desktop overview: **not captured yet**.
- 375 px mobile layout: **not captured yet**.

---

## 5. SQLite Indexes & "1 Lakh Orders" Scaling Answer

**If Daily Brew had 1,00,000 (1 lakh) orders, would search still be fast?**

**Yes, for these exact-match lookups.** SQLite B-tree indexes scale logarithmically with row count and avoid scanning all 100,000 rows. Actual latency depends on hardware, cache state, and concurrent load; this project has not benchmarked a 100,000-row dataset.

The database uses these indexes in [part-c/src/db.js](part-c/src/db.js):
1. `orders.order_id` (`PRIMARY KEY`) — automatic B-tree index for instant exact order ID lookup.
2. `idx_orders_phone_created (customer_phone, created_at DESC)` — composite B-tree index that both locates a customer's orders by phone **and** returns them pre-sorted newest-first with no extra sort step.
3. `idx_orders_awb (awb)` — B-tree index for instant courier tracking/AWB lookup.
4. `idx_orders_status_date (status, created_at)` — speeds up the `status = 'shipped' AND created_at < cutoff` stale-shipment flag query.
5. `idx_tickets_phone_status (customer_phone, status)` & `idx_tickets_status_date (status, created_at DESC)` — keeps ticket queue loading and `> 1 open ticket` grouping fast as ticket volume grows.

*(If we later needed partial/fuzzy substring search on customer names or message text at millions of rows, we would add SQLite FTS5 or move to PostgreSQL with B-tree + GIN trigram indexes.)*

---

## 6. Bonus: Supporting Dubai Launch Without Copy-Pasting

To launch Daily Brew in **Dubai** (AED prices, faster local delivery windows, English + Arabic customers) without duplicating retrieval or routing code:
1. Extract market settings into a config file ([part-b/config/markets.json](part-b/config/markets.json)) keyed by region (`IN`, `AE`), holding currency, pricing, dispatch/delivery SLAs, and support contact channels.
2. Keep shared global KB entries (brewing ratios, caffeine, health safety) in `/kb/common/` and only override market-specific entries (shipping timelines, AED product pricing, localized offers) in `/kb/markets/AE/`.
3. Add a `market` + `language` parameter to `answerOptimized(question, { market: 'AE', lang })` and translate/adapt the output (or retrieve Arabic KB variants) at runtime from the same pipeline.

---

## 7. Limitations & Next Steps (With Another Week)

- **Current limitations:**
  - `orders.csv` has `created_at` but no `shipped_at` timestamp, so the `> 7 days shipped` flag measures from `created_at`.
  - Hinglish retrieval uses a curated synonym map rather than multilingual embeddings, which could miss unseen regional slang.
  - Part C "Send Reply" persists replies to SQLite as an internal workflow simulation without connecting to live WhatsApp/email APIs.
  - Brew Buddy chat and AI ticket suggestions require a working Gemini key; deterministic order reply templates work without Gemini.
  - Customer email is not present in the supplied order/ticket records; the profile reports it as unavailable until an email is actually recorded on a ticket.
  - Ticket-to-customer identity is based on phone numbers because the provided order and ticket dataset contains no shared customer ID.
  - Agent assignments and notes are internal workflow records; this prototype does not connect to live email/WhatsApp delivery.
  - Automated checks do not replace a manual browser walkthrough at desktop and mobile sizes.
- **With another week:**
  - Add an LLM-as-judge script alongside manual grading in `eval/runEval.js` and add response caching for repeated FAQ phrasings.
  - Add a `shipped_at` column + webhook listener from Delhivery/BlueDart for real-time courier status updates.
  - Add ticket queue pagination and connect explicitly configured email/WhatsApp providers for actual customer delivery.
