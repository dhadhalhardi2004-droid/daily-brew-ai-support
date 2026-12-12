import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createSqliteBackup, DEFAULT_SOURCE_DB, DEFAULT_BACKUP_DIR } from '../src/migration/backup.js';

function getArg(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && process.argv[idx + 1]) {
    return process.argv[idx + 1];
  }
  return null;
}

async function main() {
  const sourcePath = getArg('--source') || DEFAULT_SOURCE_DB;
  const backupDir = getArg('--backup-dir') || DEFAULT_BACKUP_DIR;
  const filename = getArg('--name') || null;

  const summary = await createSqliteBackup({ sourcePath, backupDir, filename });
  console.log('SQLite backup created successfully:');
  console.log(JSON.stringify(summary, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error('[backup-sqlite] Error:', err.message);
    process.exit(1);
  });
}
