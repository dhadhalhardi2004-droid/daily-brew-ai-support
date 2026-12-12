# Daily Brew — SQLite to MongoDB Atlas Migration Inventory (Phase 1)

- **Generated (UTC):** `2026-12-11T18:24:27.158Z`
- **Inspected Backup Copy (read-only):** `part-c/backups/dailybrew-backup-20261211-182422Z.sqlite`
- **Backup Size:** 462,848 bytes
- **SQLite `PRAGMA integrity_check`:** `ok`
- **Total Tables / Total Rows:** 15 tables / 1,225 rows

> **Safety Guarantee:** This inventory was generated exclusively from an isolated SQLite Online Backup API copy opened in read-only mode. The original `dailybrew.sqlite` database was not modified.

## 1. Table Row Counts

| Table | Row Count | Primary Key | Indexes |
|---|---:|---|---:|
| `ai_feedback` | 1 | `id` (INTEGER) | 1 |
| `audit_logs` | 30 | `id` (INTEGER) | 2 |
| `auth_sessions` | 0 | `token_hash` (TEXT) | 2 |
| `email_verification_tokens` | 1 | `id` (INTEGER) | 1 |
| `google_link_intents` | 0 | `intent_hash` (TEXT) | 3 |
| `oauth_states` | 1 | `state_hash` (TEXT) | 2 |
| `orders` | 1,000 | `order_id` (TEXT) | 4 |
| `password_reset_tokens` | 0 | `id` (INTEGER) | 1 |
| `refresh_tokens` | 5 | `token_hash` (TEXT) | 3 |
| `schema_migrations` | 3 | `version` (INTEGER) | 0 |
| `ticket_activity` | 90 | `id` (INTEGER) | 1 |
| `ticket_internal_notes` | 0 | `id` (INTEGER) | 1 |
| `ticket_replies` | 0 | `id` (INTEGER) | 1 |
| `tickets` | 90 | `ticket_id` (TEXT) | 7 |
| `users` | 4 | `id` (INTEGER) | 3 |

## 2. Duplicate Normalized Emails & Google IDs

- **Duplicate normalized emails (`users.email`):** 0
- **Unnormalized user emails (whitespace / uppercase):** 0
- **Duplicate `users.google_id` values:** 0
- **Duplicate `google_link_intents.google_id` values:** 0
- **Cross-table `google_id` conflicts (`google_link_intents` vs `users`):** 0
- **Unnormalized `tickets.customer_email` values:** 0

## 3. Dangling References (Users, Tickets, Replies, Notes, Activity & Tokens)

| Relationship | Dangling Rows | Status |
|---|---:|---|
| `users.approved_by -> users.id` | 0 | OK |
| `tickets.assigned_user_id -> users.id` | 0 | OK |
| `ticket_replies.ticket_id -> tickets.ticket_id` | 0 | OK |
| `ticket_replies.actor_user_id -> users.id` | 0 | OK |
| `ticket_internal_notes.ticket_id -> tickets.ticket_id` | 0 | OK |
| `ticket_internal_notes.author_user_id -> users.id` | 0 | OK |
| `ticket_activity.ticket_id -> tickets.ticket_id` | 0 | OK |
| `ticket_activity.actor_user_id -> users.id` | 0 | OK |
| `auth_sessions.user_id -> users.id` | 0 | OK |
| `email_verification_tokens.user_id -> users.id` | 0 | OK |
| `password_reset_tokens.user_id -> users.id` | 0 | OK |
| `refresh_tokens.user_id -> users.id` | 0 | OK |
| `refresh_tokens.parent_hash -> refresh_tokens.token_hash` | 0 | OK |
| `refresh_tokens.replaced_by_hash -> refresh_tokens.token_hash` | 0 | OK |
| `google_link_intents.user_id -> users.id` | 0 | OK |
| `audit_logs.actor_user_id -> users.id` | 0 | OK |
| `audit_logs.target_user_id -> users.id` | 0 | OK |

- **Logical check — tickets with no matching order by `customer_phone`:** 1 (T519:9999988888)
  *(Note: Part C explicitly supports unlinked-phone fallback tickets such as `9999988888`, so these are valid application records rather than broken foreign keys.)*

## 4. JSON Field Integrity & Timestamp Anomalies

### JSON Columns
| Field | Rows Checked | Invalid Count |
|---|---:|---:|
| `ai_feedback.retrieved_ids` | 1 | 0 |
| `audit_logs.details_json` | 30 | 0 |
| `ticket_activity.details_json` | 90 | 0 |

### Timestamp Formats & Chronological Checks
- **Format distribution across all timestamp columns:** `{"iso_local_no_tz":1271,"iso_utc_z":62,"sqlite_space_datetime":1}`
- **Mixed timestamp formats detected:** Yes (normalize all to UTC `Date` during migration)
- **Empty required timestamps:** 0
- **Unparseable timestamps:** 0
- **Chronological anomalies (e.g. `replied_at < created_at`, `expires_at <= created_at`):** 0

## 5. Existing IDs & Data Types to Preserve in MongoDB

| Table | SQLite PK & Type | Min..Max (Int PK) | Sample IDs | Migration Preservation Rule |
|---|---|---|---|---|
| `ai_feedback` | `id` (INTEGER) | 1..1 | `1` | Keep `legacy_id` (Number) with unique index + update FK refs (or deterministic mapping) so JWT `sub` and `assigned_user_id` stay intact |
| `audit_logs` | `id` (INTEGER) | 1..30 | `30`, `29`, `28` | Keep `legacy_id` (Number) with unique index + update FK refs (or deterministic mapping) so JWT `sub` and `assigned_user_id` stay intact |
| `auth_sessions` | `token_hash` (TEXT) | N/A | _empty_ | Preserve `token_hash` string as `_id` (or unique indexed string) for O(1) token/session lookup |
| `email_verification_tokens` | `id` (INTEGER) | 1..1 | `1` | Keep `legacy_id` (Number) with unique index + update FK refs (or deterministic mapping) so JWT `sub` and `assigned_user_id` stay intact |
| `google_link_intents` | `intent_hash` (TEXT) | N/A | _empty_ | Preserve `intent_hash` string as `_id` (or unique indexed string) for O(1) token/session lookup |
| `oauth_states` | `state_hash` (TEXT) | N/A | `3bb4d4c1...` | Preserve `state_hash` string as `_id` (or unique indexed string) for O(1) token/session lookup |
| `orders` | `order_id` (TEXT) | N/A | `DB10231`, `DB10232`, `DB10233` | Preserve `order_id` (`DB10231`) as `_id` (or unique `order_id` field) so URLs, search & CSV parity stay intact |
| `password_reset_tokens` | `id` (INTEGER) | N/A | _empty_ | Keep `legacy_id` (Number) with unique index + update FK refs (or deterministic mapping) so JWT `sub` and `assigned_user_id` stay intact |
| `refresh_tokens` | `token_hash` (TEXT) | N/A | `2e355522...`, `2f86f970...`, `4c2d8aa9...` | Preserve `token_hash` string as `_id` (or unique indexed string) for O(1) token/session lookup |
| `schema_migrations` | `version` (INTEGER) | 1..3 | `1`, `2`, `3` | Keep `legacy_id` (Number) with unique index + update FK refs (or deterministic mapping) so JWT `sub` and `assigned_user_id` stay intact |
| `ticket_activity` | `id` (INTEGER) | 1..90 | `1`, `2`, `3` | Keep `legacy_id` (Number) with unique index + update FK refs (or deterministic mapping) so JWT `sub` and `assigned_user_id` stay intact |
| `ticket_internal_notes` | `id` (INTEGER) | N/A | _empty_ | Keep `legacy_id` (Number) with unique index + update FK refs (or deterministic mapping) so JWT `sub` and `assigned_user_id` stay intact |
| `ticket_replies` | `id` (INTEGER) | N/A | _empty_ | Keep `legacy_id` (Number) with unique index + update FK refs (or deterministic mapping) so JWT `sub` and `assigned_user_id` stay intact |
| `tickets` | `ticket_id` (TEXT) | N/A | `T501`, `T502`, `T503` | Preserve `ticket_id` (`T501`) as `_id` (or unique `ticket_id` field) so URLs, search & CSV parity stay intact |
| `users` | `id` (INTEGER) | 1..4 | `3`, `2`, `4` | Keep `legacy_id` (Number) with unique index + update FK refs (or deterministic mapping) so JWT `sub` and `assigned_user_id` stay intact |

**Key Data-Type Conversions Required:**
- SQLite `INTEGER` booleans (`users.active`, `users.email_verified`, `ai_feedback.helpful`, `ticket_replies.ai_assisted`, `oauth_states.terms_accepted`) → MongoDB `Boolean`.
- SQLite timestamp `TEXT` (mixing `YYYY-MM-DDTHH:MM:SS`, `...Z`, and `YYYY-MM-DD HH:MM:SS`) → MongoDB `Date` (UTC).
- SQLite JSON `TEXT` (`ai_feedback.retrieved_ids`, `audit_logs.details_json`, `ticket_activity.details_json`) → Native MongoDB `Array` / `Object`.
- `orders.total` (`INTEGER` INR) and `email_verification_tokens.attempts` / `password_reset_tokens.attempts` → MongoDB `Number` (`Int32`).

## 6. AWB Duplicates & Phone-Number Normalization

- **Orders inspected:** 1000 (899 with non-empty AWB)
- **Exact duplicate AWBs:** 0
- **Case/whitespace-normalized duplicate AWBs:** 0
- **AWB whitespace/case formatting anomalies:** 0
- **Non-`packed` orders missing AWB:** 0
- **`packed` orders unexpectedly carrying AWB:** 0

- **Non-standard phone numbers in `orders` (not clean 10-digit):** 0
- **Non-standard phone numbers in `tickets`:** 0
- **Raw-vs-normalized phone collisions in `orders`:** 0
- **Raw-vs-normalized phone collisions in `tickets`:** 0
- **Cross-table phone format mismatches (`orders` vs `tickets`):** 0
- **Normalized phones with multiple distinct `customer_name` values in `orders`:** 0

## 7. Proposed SQLite-to-MongoDB Atlas Collection Mapping

| SQLite Table(s) | Target MongoDB Collection | `_id` / Key Preservation | Indexes & Notes |
|---|---|---|---|
| `orders` | `orders` | `_id: order_id` (e.g. `"DB10231"`) | `{ customer_phone: 1, created_at: -1 }`, `{ awb: 1 }` (sparse), `{ status: 1, created_at: 1 }` |
| `tickets` + `ticket_replies` + `ticket_internal_notes` + `ticket_activity` | `tickets` (or `tickets` + `ticket_events`) | `_id: ticket_id` (e.g. `"T501"`), preserve child `legacy_id`s if kept separate | Recommended: keep `tickets` collection + either embedded bounded arrays (`replies`, `notes`, `activity`) or separate `ticket_replies` / `ticket_notes` / `ticket_activity` collections indexed by `{ ticket_id: 1, created_at: -1 }` to avoid 16 MB doc growth and simplify pagination |
| `users` | `users` | `ObjectId` + unique `legacy_id` (`users.id`) | Unique `{ email_normalized: 1 }`, unique sparse `{ google_id: 1 }`, `{ account_status: 1, created_at: -1 }` |
| `auth_sessions` | `auth_sessions` | `_id: token_hash` | `{ user_id: 1 }`, TTL index `{ expires_at: 1 }` (`expireAfterSeconds: 0`) |
| `refresh_tokens` | `refresh_tokens` | `_id: token_hash` | `{ family_id: 1, expires_at: 1 }`, `{ user_id: 1, revoked_at: 1 }`, TTL `{ expires_at: 1 }` |
| `email_verification_tokens` | `email_verification_tokens` | `ObjectId` + `legacy_id` | `{ user_id: 1, created_at: -1 }`, TTL `{ expires_at: 1 }` |
| `password_reset_tokens` | `password_reset_tokens` | `ObjectId` + `legacy_id` | `{ user_id: 1, created_at: -1 }`, TTL `{ expires_at: 1 }` |
| `google_link_intents` | `google_link_intents` | `_id: intent_hash` | Unique `{ google_id: 1 }`, `{ user_id: 1, expires_at: 1 }`, TTL `{ expires_at: 1 }` |
| `oauth_states` | `oauth_states` | `_id: state_hash` | TTL `{ expires_at: 1 }` (`expireAfterSeconds: 0`) |
| `audit_logs` | `audit_logs` | `ObjectId` + `legacy_id` | `{ created_at: -1 }`, `{ target_user_id: 1, created_at: -1 }`; convert `details_json` to nested object |
| `ai_feedback` | `ai_feedback` | `ObjectId` + `legacy_id` | `{ created_at: -1 }`; convert `helpful` to Boolean and `retrieved_ids` to `string[]` |
| `schema_migrations` | `migration_meta` (or omit) | `_id: "sqlite_schema_version"` | Optional metadata record storing source SQLite `schema_migrations` versions and migration timestamp |
