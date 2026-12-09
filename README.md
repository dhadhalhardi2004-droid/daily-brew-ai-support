# Daily Brew — Tech Intern Assignment (Part B + Part C)

JavaScript / Node.js implementation of the Daily Brew assignment covering:
- **Part B (Mandatory):** *Brew Buddy* AI assistant cost & quality optimization using Gemini API (`@google/genai`), BM25 + Hinglish retrieval, and safe order-status bypass.
- **Part C:** *"Where is my order?"* internal customer support dashboard using Express, SQLite (`better-sqlite3`), and vanilla HTML/CSS/JS.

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
# Edit .env and set GEMINI_API_KEY=<your_key>

# 3. Generate ~1,000 orders + tickets CSVs and seed SQLite database (Part C)
npm run setup:part-c

# 4. Run all automated tests (offline, no API key needed)
npm test

# 5. Start Part C Support Dashboard
npm start
# Open http://localhost:3000
```

Environment variables: `GEMINI_API_KEY` is required only for live Part B calls. `GEMINI_BASELINE_MODEL` and `GEMINI_OPTIMIZED_MODEL` optionally override model IDs; `USD_TO_INR` sets the estimate conversion rate; `GEMINI_TIMEOUT_MS` sets the per-request timeout; `PORT` sets the Part C server port; and `DB_PATH` optionally overrides the SQLite file location. Defaults are listed in [.env.example](.env.example).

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
├── part-b/                  # Brew Buddy (baseline.js, optimized.js, retriever.js, bypass.js)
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

Both result files now contain one record for each of the 15 unique questions. The run resumed earlier successful results. Requests requiring Gemini then failed with `ENOTFOUND generativelanguage.googleapis.com`; no successful provider response was fabricated. Deterministic no-KB fallbacks and order bypasses completed without Gemini. The figures below average successful answers only and are **not** a full 15-question comparison. Costs use published standard paid rates; per-1,000 values extrapolate from each successful subset.

| Version | Avg input tokens | Avg output tokens | Est. cost per 1,000 questions (₹) | Avg latency (s) | Good answers (completed subset) |
|---|---:|---:|---:|---:|---:|
| Baseline (`gemini-3.5-flash`, full KB; 6 success, 9 failed) | 2,053.5 | 57.5 | ₹305.81 | 9.72 | 5/6 completed |
| Optimized (`gemini-3.5-flash-lite` + BM25 + bypass; 9 success, 6 failed) | 122.9 | 14.9 | ₹6.30 | 2.77 | 9/9 completed |

Good-answer counts are manual checks of completed answers against [eval/expected.md](eval/expected.md); failed questions are excluded. Baseline Q6 included an invented support email and hours, so it was marked bad. The saved failures can be retried with `npm run eval`; successful answers resume without duplication. Raw answers and usage records are saved in `part-b/results/`.

---

## 4. Part C: Order Support API Endpoints

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/health` | Returns DB status and counts (`orders`, `tickets`, `openTickets`) |
| `GET` | `/api/orders/search?q=<query>` | Searches by `order_id`, `awb`, or `customer_phone`; returns **all** orders for that customer sorted newest first |
| `GET` | `/api/tickets?status=open\|resolved\|all` | Lists tickets enriched with the customer's latest order, status-based suggested reply, and flags |
| `POST` | `/api/tickets/:ticketId/reply` | Persists edited `replyText` (`sent_reply`, `replied_at`) and optionally resolves the ticket (`markResolved`) |
| `GET` | `/api/flags?days=7` | Lists orders `shipped` more than `days` ago and customers with `> 1` open ticket |

### Key Behavior & Rules
- **Seed integrity:** Preserves `DB10231`–`DB10234` and `T501`–`T502` verbatim while expanding `orders.csv` to 1,000 rows and `tickets.csv` to 90 rows.
- **Suggested replies:** Adapts to `packed`, `shipped` (with escalation note when delayed > 7 days), `delivered`, `returned`, and missing-order fallback without making unsupported promises about refund timelines, replacements, or delivery dates.
- **Flags:**
  1. `status = 'shipped'` and `created_at` older than 7 days (`created_at` is used as the timestamp since the CSV schema has no separate `shipped_at` column).
  2. Customers with `COUNT(*) > 1` where `tickets.status = 'open'`.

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
- **With another week:**
  - Add an LLM-as-judge script alongside manual grading in `eval/runEval.js` and add response caching for repeated FAQ phrasings.
  - Add a `shipped_at` column + webhook listener from Delhivery/BlueDart for real-time courier status updates.
  - Add pagination on the ticket queue and authentication/agent assignment for multi-agent support teams.
