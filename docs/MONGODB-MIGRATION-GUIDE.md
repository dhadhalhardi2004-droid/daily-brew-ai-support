# Daily Brew — SQLite to MongoDB Atlas Migration Guide

This guide covers safely migrating the Daily Brew database from a verified SQLite backup copy to MongoDB Atlas using [part-c/scripts/migrateSqliteToMongo.js](../part-c/scripts/migrateSqliteToMongo.js).

---

## 1. Prerequisites

- **Node.js 20+** and project dependencies installed (`npm install`).
- **Verified SQLite backup copy** created via SQLite's online backup API (never migrate directly from the live `part-c/data/dailybrew.sqlite` file):
  - Default verified backup: `part-c/backups/dailybrew-backup-20261211-182422Z.sqlite`
  - Phase 1 inventory: [docs/MONGODB-MIGRATION-INVENTORY.md](MONGODB-MIGRATION-INVENTORY.md)
  - Phase 2 schema & timezone rules: [docs/MONGODB-DATA-MODEL.md](MONGODB-DATA-MODEL.md)
- **Automated tests passing locally:** `npm test`.

---

## 2. Backup Verification (Before Migration)

Confirm the backup file exists and passes `integrity_check` in read-only mode without touching the live database:

```bash
node -e "import('better-sqlite3').then(({default:D})=>{const db=new D('part-c/backups/dailybrew-backup-20261211-182422Z.sqlite',{readonly:true});console.log(db.pragma('integrity_check',{simple:true}));db.close();})"
```

Expected output: `ok`.

*(To take a fresh snapshot right before cutover, run `node part-c/scripts/backupSqlite.js` and pass `--backup <new_file>` to the migrator.)*

---

## 3. MongoDB Atlas Setup (Database User & Network Configuration)

1. **Create / select your Atlas Cluster:** Choose an **M0** (development/staging) or **M10+** (production) replica-set cluster (multi-document transactions require a replica set, which Atlas provides on all tiers).
2. **Create a dedicated Database User (Database Access):**
   - Authentication Method: Password (SCRAM).
   - Built-in Role / Privileges: `readWrite` scoped strictly to your target database (e.g., `dailybrew`), or `readWriteAnyDatabase` only if required during multi-db staging.
   - Store the generated password in your password manager / `.env` — never commit it to git.
3. **Configure Network Access (IP Access List):**
   - For local migration execution: add your workstation's current public IP address (avoid leaving `0.0.0.0/0` open permanently in production).
   - For Vercel deployment: configure Atlas Network Access / Vercel integration according to your deployment plan.
4. **Copy the SRV Connection String:**
   - Format: `mongodb+srv://<db_user>:<db_password>@<cluster-host>/?retryWrites=true&w=majority`

---

## 4. Environment Variables (Names Only — Never Commit Secrets)

Keep `DB_BACKEND=sqlite` until migration and verification finish. Configure in `.env` (never commit `.env`):

- `DB_BACKEND` — keep `sqlite` during migration; switch to `mongo` only after verification.
- `MONGODB_URI` — Atlas `mongodb+srv://...` connection string.
- `MONGODB_DB_NAME` — explicit target database name (for example `dailybrew` or `dailybrew_staging`).
- `MONGODB_MAX_POOL_SIZE` — optional connection pool limit (default `10`).
- `MONGODB_SERVER_SELECTION_TIMEOUT_MS` — optional timeout in ms (default `5000`).

---

## 5. Step 1 — Run Dry-Run Validation (No Atlas Connection Required)

Always run `--dry-run` first. It reads only the backup SQLite copy and `/kb` (plus `.kb-archive/` if present), validates all transformations, IDs, JSON fields, timestamps, and foreign references, and never writes to MongoDB or SQLite:

```bash
node part-c/scripts/migrateSqliteToMongo.js --dry-run
```

Optional overrides:
```bash
node part-c/scripts/migrateSqliteToMongo.js --dry-run \
  --backup part-c/backups/dailybrew-backup-20261211-182422Z.sqlite \
  --kb kb \
  --kb-archive .kb-archive
```

Confirm `"valid": true` and `"issues"` arrays are all empty before proceeding.

---

## 6. Step 2 — Run Explicit Apply Mode

`--apply` **requires** an explicit target database name (`--db <name>` or `MONGODB_DB_NAME`) and refuses to overwrite existing records:

```bash
node part-c/scripts/migrateSqliteToMongo.js --apply --db dailybrew
```

*(You can also pass `--uri "$MONGODB_URI"` explicitly if not exported in your shell environment.)*

What `--apply` does:
1. Re-runs full pre-migration validation from the backup file.
2. Creates all `18` collections (with `$jsonSchema` validators and non-TTL indexes first via `ensureCollectionsAndIndexes(db, { includeTtl: false })`, then activates TTL indexes after count verification so historical expired tokens cannot be swept mid-verification).
3. Inserts records collection-by-collection using insert-only `insertMany`, updating `migration_meta.collection_progress` checkpoints.
4. Seeds the `counters` collection using `$max` with actual maximum numeric IDs.
5. Verifies every collection's document count and preserved key parity after insertion, then marks `migration_meta.status = "completed"`.

---

## 7. Verification Checklist

After `--apply` finishes:
- [ ] Confirm exit code `0` and `"verification"` shows `matchedInTarget === expectedFromBackup` for all `15` data/KB collections:
  - `orders`: `1,000`
  - `tickets`: `90`
  - `ticket_activity`: `90`
  - `audit_logs`: `30`
  - `knowledge_articles`: `18` (plus any `.kb-archive` entries marked `status: "archived"`)
  - `refresh_tokens`: `5`
  - `users`: `4`
  - `email_verification_tokens`: `1`
  - `oauth_states`: `1`
  - `ai_feedback`: `1`
  - `auth_sessions`, `password_reset_tokens`, `google_link_intents`, `ticket_replies`, `ticket_internal_notes`: `0`
- [ ] Confirm `migration_meta` document (`_id: "sqlite_migration"`) shows `status: "completed"` and `source_schema_versions: [1, 2, 3]`.
- [ ] Confirm `counters` documents match max IDs (`users: 4`, `ticket_activity: 90`, `audit_logs: 30`, `ai_feedback: 1`, `email_verification_tokens: 1`, `knowledge_articles: 18`).
- [ ] Spot-check timestamps in Atlas: `DB10231` (`2026-11-20T10:12:00` IST) stored as `2026-11-20T04:42:00.000Z`.
- [ ] Spot-check `users`: password hashes (`$2b$...`), `google_id`, `role`, and `account_status` preserved verbatim.

---

## 8. Rollback Strategy

Because the migration **never modifies or deletes** SQLite (`part-c/data/dailybrew.sqlite`) or its backup:
1. **Immediate application rollback:** Keep or revert `DB_BACKEND=sqlite` in `.env` / deployment environment and restart the server. SQLite remains intact.
2. **Atlas cleanup (only if retrying a staging migration):** Drop only the staging target database (`db.dropDatabase()`) in Atlas Compass / `mongosh`, fix any data issue, and re-run `--dry-run` then `--apply`. Never drop a production database containing post-cutover writes without taking an Atlas snapshot first.

---

## 9. Common Errors & Recovery

| Error | Cause | Recovery |
|---|---|---|
| `Refusing to read live SQLite database` | `--backup` pointed to `part-c/data/dailybrew.sqlite` | Create a backup with `node part-c/scripts/backupSqlite.js` and pass `--backup part-c/backups/<file>.sqlite`. |
| `Explicit target database name is required for --apply` | Missing `--db` and `MONGODB_DB_NAME` | Pass `--db dailybrew` (or set `MONGODB_DB_NAME` in shell env). |
| `Conflict on collection "<name>"` | Target DB already has documents matching migrated keys without an `in_progress` checkpoint | Inspect target DB; use a clean database name (`dailybrew_v2`) or resolve pre-existing rows manually. The tool never overwrites existing data. |
| Network drop / timeout mid-`--apply` | Transient Atlas connectivity interruption | Re-run the exact same `--apply --db <name>` command. It reads `migration_meta.collection_progress`, verifies already-inserted rows, skips completed collections, and inserts only missing rows. |
| `already has migration_meta status "completed"` | Target DB was already migrated completely | No action needed; if re-testing, target a fresh database name. |
