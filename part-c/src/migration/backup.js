import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_SOURCE_DB = path.resolve(__dirname, '../../data/dailybrew.sqlite');
export const DEFAULT_BACKUP_DIR = path.resolve(__dirname, '../../backups');

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function buildBackupFilename(date = new Date()) {
  const yyyy = date.getUTCFullYear();
  const mm = pad2(date.getUTCMonth() + 1);
  const dd = pad2(date.getUTCDate());
  const hh = pad2(date.getUTCHours());
  const min = pad2(date.getUTCMinutes());
  const ss = pad2(date.getUTCSeconds());
  return `dailybrew-backup-${yyyy}${mm}${dd}-${hh}${min}${ss}Z.sqlite`;
}

/**
 * Creates a consistent, read-only SQLite backup using better-sqlite3's online backup API.
 * Never writes to or modifies the source database and refuses to overwrite existing backups.
 */
export async function createSqliteBackup({
  sourcePath = DEFAULT_SOURCE_DB,
  backupDir = DEFAULT_BACKUP_DIR,
  filename = null,
} = {}) {
  const resolvedSource = path.resolve(sourcePath);
  if (!fs.existsSync(resolvedSource)) {
    throw new Error(`Source SQLite database not found: ${resolvedSource}`);
  }

  fs.mkdirSync(backupDir, { recursive: true });
  const targetName = filename || buildBackupFilename();
  const resolvedBackup = path.resolve(backupDir, targetName);

  if (fs.existsSync(resolvedBackup)) {
    throw new Error(`Refusing to overwrite existing backup: ${resolvedBackup}`);
  }

  const sourceStatBefore = fs.statSync(resolvedSource);
  const sourceDb = new Database(resolvedSource, { readonly: true, fileMustExist: true });

  try {
    await sourceDb.backup(resolvedBackup);
  } finally {
    sourceDb.close();
  }

  // Verify the backup copy in read-only mode
  const verifyDb = new Database(resolvedBackup, { readonly: true, fileMustExist: true });
  let integrity;
  let tableCount;
  try {
    integrity = verifyDb.pragma('integrity_check', { simple: true });
    tableCount = verifyDb
      .prepare("SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .get().cnt;
  } finally {
    verifyDb.close();
  }

  if (integrity !== 'ok') {
    throw new Error(`Backup integrity check failed (${integrity}) at ${resolvedBackup}`);
  }

  const backupStat = fs.statSync(resolvedBackup);
  const sourceStatAfter = fs.statSync(resolvedSource);

  return {
    sourcePath: resolvedSource,
    backupPath: resolvedBackup,
    backupBytes: backupStat.size,
    tableCount,
    integrity,
    sourceUnchanged:
      sourceStatBefore.size === sourceStatAfter.size &&
      sourceStatBefore.mtimeMs === sourceStatAfter.mtimeMs,
    createdAtUtc: new Date().toISOString(),
  };
}
