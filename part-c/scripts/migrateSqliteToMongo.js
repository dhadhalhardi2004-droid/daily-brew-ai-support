import { pathToFileURL } from 'node:url';
import {
  DEFAULT_BACKUP_FILE,
  DEFAULT_KB_DIR,
  DEFAULT_KB_ARCHIVE_DIR,
  runMigrationDryRun,
  applyMigration,
} from '../src/migration/migrator.js';

function getFlagValue(argv, flag) {
  const idx = argv.indexOf(flag);
  if (idx !== -1 && argv[idx + 1] && !argv[idx + 1].startsWith('--')) {
    return argv[idx + 1];
  }
  return null;
}

export async function runCli(argv = process.argv.slice(2), env = process.env) {
  const isDryRun = argv.includes('--dry-run');
  const isApply = argv.includes('--apply');

  if (isDryRun === isApply) {
    throw new Error('Specify exactly one mode: --dry-run or --apply.');
  }

  const backupPath = getFlagValue(argv, '--backup') || DEFAULT_BACKUP_FILE;
  const kbDir = getFlagValue(argv, '--kb') || DEFAULT_KB_DIR;
  const kbArchiveDir = getFlagValue(argv, '--kb-archive') || DEFAULT_KB_ARCHIVE_DIR;

  if (isDryRun) {
    const report = runMigrationDryRun({ backupPath, kbDir, kbArchiveDir });
    console.log(JSON.stringify(report, null, 2));
    if (!report.valid) {
      process.exitCode = 1;
    }
    return report;
  }

  const dbName = getFlagValue(argv, '--db') || env.MONGODB_DB_NAME;
  const uri = getFlagValue(argv, '--uri') || env.MONGODB_URI;
  const result = await applyMigration({
    backupPath,
    kbDir,
    kbArchiveDir,
    dbName,
    uri,
    env,
  });
  console.log(JSON.stringify(result, null, 2));
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli().catch((err) => {
    console.error('[migrate-sqlite-to-mongo] Error:', err.message);
    process.exit(1);
  });
}
