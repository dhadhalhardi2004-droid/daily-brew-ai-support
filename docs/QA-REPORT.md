# Daily Brew Automated QA & Requirement Verification

**Audit date:** 11 December 2026

**Scope:** Static inspection, isolated automated tests, saved evaluation-result integrity, and documentation review.
**Safety:** The audit did not read `.env`, start a service that loads environment credentials, modify the working SQLite database, alter source CSV/KB content, send customer communications, call Gemini, or commit/push changes. Tests that need SQLite use temporary directories and fixtures.

## Executive summary

The existing automated suite passes in full: **49 top-level tests passed, 0 failed, 0 skipped**. JavaScript syntax checks also passed for all repository JavaScript files outside `node_modules`. The tests cover the main Part B retrieval/safety/evaluation-resume behavior, Part C order/ticket/customer/analytics behavior, authentication/session/RBAC behavior, audio helpers, and the recently added Knowledge Base management flow.

The saved benchmark files contain **15 unique question records each**. Baseline has 6 successful answers and 9 recorded provider failures; optimized has 15 successful records and no failed records. The run is complete for optimized and partial for baseline. No provider calls were made during this audit. The README’s Knowledge Base description was stale; it now documents Admin CRUD and archive behavior accurately.

This is not a full browser E2E or live-integration certification. The in-app browser automation bridge was unavailable (`agent` was undefined), and no Playwright setup is present. SMTP, Google OAuth against Google, live Gemini, and visual behavior at the requested viewport sizes remain unverified. The project also has no lint/build script. See the coverage matrix and manual actions below.

## Requirement coverage matrix

Statuses describe this audit’s evidence, not only whether code appears to exist.

| Requirement area | Status | Evidence / limitation |
|---|---|---|
| Project requirements and architecture inspected | PASS | Read `README.md`, `assignment.md`, `AGENTS.md`, `package.json`, route/service/test files, KB file list, `.env.example`, and `.gitignore`; reviewed relevant UI/API/database paths. |
| Part B mandatory KB entries and added articles | PASS | 18 root KB JSON files present; automated test checks required entries and minimum count. Source content was not changed during this audit. |
| Part B retrieval, Hinglish, medical safety, off-topic/unknown, and order bypass | PASS | Dedicated unit tests exercise retrieval, medical safety, fallback behavior and no-call bypass. |
| Part B baseline/optimized evaluation integrity | PASS | Both saved result files have 15 records and 15 unique question strings. Baseline 6 successful / 9 failed; optimized 15 / 0. No results were generated or fabricated in this audit. |
| Part B actual provider telemetry and costs | PASS | Saved successful result rows are summarized in Evaluation results below; provider errors remain failures. Cost is an estimate using the documented model rates, not billed spend. |
| Part B retry/resume and incremental persistence | PASS | Automated test verifies incremental save and retries missing/failed questions. Resume behavior was not run against the live result files to avoid changing submission evidence. |
| Part B live Gemini / provider quota behavior | BLOCKED | No Gemini call was made, per safety requirements. |
| Authentication registration, OTP, login, reset, cookies, CSRF and session rotation | PASS | Isolated auth tests cover registration/verification, OTP expiry, reset single-use/session invalidation, CSRF rejection, refresh rotation/reuse, logout, expired JWT and protected route denial. SMTP delivery itself is not live-tested. |
| Google OAuth / account linking | BLOCKED | Mock OIDC tests cover verified/unverified identities, linking password checks, duplicate provider identity and suspended accounts. Real Google credentials and callback round-trip were not tested. |
| RBAC and privileged role protection | PASS | Automated tests verify user-management and ticket assignment permission checks, and public registration does not grant elevated roles. This is API-level evidence, not a browser walkthrough. |
| Dashboard KPIs and analytics calculations | PASS | Tests compare overview totals/revenue and analytics results against records in an isolated seeded SQLite database. |
| Orders search, filters, pagination, and shipment flags | PASS | Tests cover phone/order ID/AWB, newest-first history, unknown result, bounded pagination/status filters and delayed shipment rules. |
| SQL injection/input abuse | PASS | Added an isolated API regression assertion for a SQL-shaped order-search payload; it returns no matches. Relevant service queries use bound parameters. Broad fuzzing was not performed. |
| Customer 360 and identity linking | PASS | Tests cover aggregation/profile history and phone-based linkage; implementation groups on normalized phone, not matching names. Edge cases across all real records were not run against the live database. |
| Support Inbox workflow, assignments, notes, activity and SLA | PASS | Isolated API/service tests cover priority, assignment authorization, workflow states, notes, activity, reply history and overdue calculation. Local-time rendering was not visually verified. |
| AI reply context, PII filtering, provider failure, no automatic send | PASS | Mocked-provider tests cover sanitized ticket/order context, failure behavior, source retrieval path and explicit persistence. Live Gemini behavior is not verified. |
| Knowledge Base search, category, CRUD, role permissions, IDs and retrieval refresh | PASS | New isolated test copies KB fixtures to a temp directory; checks preserved IDs/content, creation, edit, archive-delete, Agent denial and updated BM25 retrieval. README endpoint description corrected. |
| Settings actual data and permissions | PASS | Tests check profile/settings responses and that AI configuration response contains no key/secret/token field. Notification and assistant preference controls are intentionally unavailable because they are not persisted/applied. |
| Browser rendering, all 8 modules, responsive sizes, console/network errors | NOT TESTED | In-app browser automation was unavailable; no screenshots were captured. Source CSS and page code were inspected, but this does not prove rendered layout. |
| Accessibility keyboard/focus/form behavior | NOT TESTED | No rendered browser or automated accessibility tooling was available in this session. |
| All Express endpoints individually exercised | NOT TESTED | Main endpoint families are covered, but not every route/validation branch is independently called by the existing tests. |
| Rate-limit thresholds and cooldown behavior | NOT TESTED | Rate limiting is configured in auth and AI draft routes, but the automated suite does not wait through or assert threshold behavior. |
| SMTP end-to-end email delivery | BLOCKED | No SMTP credentials were used; tests inject a mailer/capture verification code. |
| Database migration safety | PASS | Migration tests run on temporary SQLite databases and assert legacy users/tickets survive additive schema changes. The existing project database was not opened or migrated in this audit. |
| Seed safety and sample records | PASS | Isolated seed test asserts expected sample orders/tickets and indexes. No seed command was run against the working database or source CSVs. |
| JS syntax check | PASS | `rg --files -g '*.js' -g '!node_modules/**' | xargs -n1 node --check` exited successfully. |
| Lint/build scripts | NOT IMPLEMENTED | `npm run` shows no lint or build script; the app is vanilla JS with no frontend build step. |
| Submission secret hygiene | PASS | `.gitignore` excludes `.env`, SQLite DB files and `.kb-archive/`; `.env.example` contains empty placeholders. A source scan found a deliberately fake API-key-shaped string in the redaction test fixture, not a credential. `.env` was excluded from inspection. |
| Clean repository packaging / Git status | NOT TESTED | This workspace does not contain an accessible Git repository metadata directory, so tracked/untracked packaging and commit contents could not be audited. No package archive was produced. |

## Test counts and commands

| Suite | Test cases | Passed | Failed | Skipped |
|---|---:|---:|---:|---:|
| Part B | 15 | 15 | 0 | 0 |
| Authentication and Knowledge Base | 18 | 18 | 0 | 0 |
| Browser audio helpers | 4 | 4 | 0 | 0 |
| Part C | 12 | 12 | 0 | 0 |
| **Total** | **49** | **49** | **0** | **0** |

Executed:

- `npm test` — **49 passed, 0 failed, 0 skipped**.
- `rg --files -g '*.js' -g '!node_modules/**' | xargs -n1 node --check` — exit code 0.
- `npm run` — confirmed available scripts; no lint/build script exists.
- Read-only Node summary of `part-b/results/results_baseline.json` and `results_optimized.json` — counts and unique question cardinality reported below.

The test suite binds only to loopback and uses temporary DBs. It uses mocked Gemini/Google/mail integrations rather than real external calls.

## Evaluation results

The saved results were summarized without printing answer bodies or changing result files:

| Variant | Records / unique questions | Successful | Failed | Avg input tokens | Avg output tokens | Avg latency | Estimated INR / 1,000 |
|---|---:|---:|---:|---:|---:|---:|---:|
| Baseline | 15 / 15 | 6 | 9 | 2,053.5 | 57.5 | 9.72 s | ₹305.81 |
| Optimized | 15 / 15 | 15 | 0 | 195.9 | 33.6 | 2.46 s | ₹12.13 |

The baseline result set is **partial**, despite containing a row for every question: 9 rows are provider failures, not successful answers. The optimized set is complete for all 15 question records. README reports its answer-quality grades separately. Cost estimates use each variant’s documented input/output rate and ₹85/USD; they are not actual billing records. No full benchmark was run during this QA audit.

## Bugs discovered and fixes

1. **Stale Knowledge Base documentation:** README said the Knowledge Base was read-only and listed only the GET endpoint. The current implementation supports Admin create/update/archive-delete. README now documents those capabilities, permissions, source-of-truth behavior, and endpoints.
2. **Missing SQL-shaped search regression assertion:** order search already uses parameterized lookup, but the test did not explicitly exercise an injection-shaped query. Added a regression assertion against the isolated API; it returns an empty result without exposing records.

No other safe defect was confirmed during the static/test audit. This does not mean untested browser or external integration paths are defect-free.

## Security findings

- Protected business API middleware verifies session/account state and CSRF on state-changing routes; auth routes apply their own CSRF protection where required. Automated tests cover anonymous access, mutation CSRF, session rotation/revocation and role restrictions.
- SQLite service queries inspected in scope use bound parameters for user-provided values; order and customer search tests cover normal and missing identifiers. No broad fuzzing or third-party security scan was performed.
- API responses tested for settings do not expose secret-like fields. The secret-pattern scan excluded `.env`; its one API-key-shaped match is an intentional dummy in the key-redaction unit test.
- Live SMTP, Google OIDC and Gemini were deliberately not contacted. Their real deployment configuration remains unverified.
- The app is an internal prototype without outbound customer email/WhatsApp delivery. Do not treat persisted ticket replies as delivered messages.

## Database and migration verification

Tests create isolated temporary SQLite databases, seed expected sample records, verify search indexes, and run additive migration checks that preserve legacy user/ticket rows. The audit did not open, migrate, reset, or overwrite `part-c/data/dailybrew.sqlite`. Source CSVs and root KB JSON were left untouched. The saved evaluation JSON was read-only.

The `npm run seed` and `npm run setup:part-c` scripts were not run because they target project data/CSV locations and were not needed for isolated verification.

## Browser and screenshots

No browser screenshots are included. The in-app browser bridge could not initialize because its runtime did not provide the expected `agent` binding, and the project has no Playwright dependency/configuration. Therefore no claim is made that the pages were rendered or manually checked at 1440×900, 1280×800, 768×1024, or 390×844. See manual checks below.

## Remaining issues and manual actions

1. Perform a browser walkthrough of all dashboard modules at desktop, tablet and mobile sizes. Check overflow/clipping, page navigation, forms, dialogs, keyboard focus, console errors and failed network requests; capture screenshots if the submission requires them.
2. If live integrations are part of the demo, configure SMTP, Google OAuth and Gemini credentials locally in ignored `.env`, then conduct controlled end-to-end checks. No credentials were inspected or used here. Verify actual SMTP delivery and Google callback using the configured public/local origin; do not claim them verified until successful.
3. Review and stage only intended submission files in the actual Git checkout. Git metadata was unavailable in this workspace, so commit/package cleanliness could not be confirmed. Ensure `.env`, SQLite DBs, `node_modules`, temporary outputs and any secret-bearing logs are excluded.
4. No Antigravity/Codex raw session transcript was available for this audit, and no live provider test was run. Existing AI notes/log claims should remain evidence-based.

## Final status

**Automated regression status: PASS (49/49).**

**Overall submission QA: NEEDS MANUAL ACTION** for rendered responsive browser checks, optional live provider integration checks, and final Git/package review.
**External integrations:** BLOCKED from live verification by design; mocked-path tests pass.
