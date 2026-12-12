import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DEFAULT_BACKUP_DIR } from '../src/migration/backup.js';
import { runSqliteInventory, formatInventoryMarkdown } from '../src/migration/inventory.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../..');
const DEFAULT_REPORT_PATH = path.join(ROOT_DIR, 'docs', 'MONGODB-MIGRATION-INVENTORY.md');

function getArg(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && process.argv[idx + 1]) {
    return process.argv[idx + 1];
  }
  return null;
}

function findLatestBackup(backupDir) {
  if (!fs.existsSync(backupDir)) {
    throw new Error(`Backup directory does not exist: ${backupDir}`);
  }
  const files = fs
    .readdirSync(backupDir)
    .filter((f) => f.endsWith('.sqlite'))
    .sort();
  if (files.length === 0) {
    throw new Error(`No .sqlite backup files found in ${backupDir}. Run backupSqlite.js first.`);
  }
  return path.join(backupDir, files[files.length - 1]);
}

function main() {
  const backupPath = getArg('--backup') || findLatestBackup(DEFAULT_BACKUP_DIR);
  const reportPath = getArg('--out') || DEFAULT_REPORT_PATH;

  const inventory = runSqliteInventory(backupPath);
  const relativeBackupPath = path.relative(ROOT_DIR, inventory.backupPath);
  const markdown = formatInventoryMarkdown(inventory, { relativeBackupPath });

  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, markdown, 'utf-8');

  console.log(`Inventory complete (read-only on ${relativeBackupPath})`);
  console.log(`Tables: ${inventory.totalTables}, Total rows: ${inventory.totalRows}`);
  console.log(`Report saved -> ${path.relative(ROOT_DIR, reportPath)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (err) {
    console.error('[inventory-sqlite] Error:', err.message);
    process.exit(1);
  }
}
