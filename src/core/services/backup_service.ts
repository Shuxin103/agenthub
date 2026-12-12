import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { HubDatabase } from '../db/database';
import type { HubStore } from '../store';

const execFileAsync = promisify(execFile);

export interface BackupDeleteResult {
  deleted: number;
  freedBytes: number;
  failed: Array<{ path: string; error: string }>;
}

export function deleteBackupSnapshots(
  store: HubStore,
  db: HubDatabase,
  paths: string[]
): BackupDeleteResult {
  const res = store.deleteBackups(paths);
  if (res.deleted > 0) {
    const freedMb = (res.freedBytes / 1024 / 1024).toFixed(2);
    db.addLog({
      action: 'delete_backups',
      targetSummary: `删除 ${res.deleted} 份备份快照，释放 ${freedMb} MB`,
      success: res.failed.length === 0,
      detail: res.failed.length > 0 ? { failed: res.failed } : undefined,
    });
  }
  return res;
}

/**
 * 每月（30 天）自动整库压缩备份：将 db.sqlite、settings.json 与 store/ 归档至自动快照目录，并自动清理超过 3 份的旧月度备份
 */
export async function runMonthlyFullBackupIfDue(
  store: HubStore,
  db: HubDatabase,
  force = false
): Promise<{
  ran: boolean;
  backupPath?: string;
  skippedReason?: string;
}> {
  const settings = store.readSettings();
  if (!force && settings.monthlyAutoBackup === false) {
    return { ran: false, skippedReason: 'disabled' };
  }
  const intervalMs = 30 * 24 * 60 * 60 * 1000;
  if (!force && settings.lastMonthlyBackupAt) {
    const elapsed = Date.now() - Date.parse(settings.lastMonthlyBackupAt);
    if (Number.isFinite(elapsed) && elapsed < intervalMs) {
      return { ran: false, skippedReason: 'not_due' };
    }
  }

  const rawRootDir = settings.snapshotDirectory ?? store.paths.backups;
  fs.mkdirSync(rawRootDir, { recursive: true });
  const rootDir = fs.realpathSync(rawRootDir);
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const rand = Math.random().toString(36).slice(2, 8).padEnd(6, '0');
  const backupFolder = path.join(rootDir, `${ts}_monthly_full-${rand}`);
  fs.mkdirSync(backupFolder, { recursive: true });

  const archivePath = path.join(backupFolder, 'agenthub-monthly-backup.tar.gz');
  const entriesToPack = ['db.sqlite', 'settings.json', 'store'].filter((name) =>
    fs.existsSync(path.join(store.paths.root, name))
  );

  let archivedAsTar = false;
  try {
    if (entriesToPack.length > 0) {
      const tarArgs =
        process.platform === 'win32'
          ? ['-czf', archivePath, '-C', store.paths.root, ...entriesToPack]
          : ['-czf', archivePath, '--exclude=.DS_Store', '-C', store.paths.root, ...entriesToPack];
      try {
        await execFileAsync('tar', tarArgs, { timeout: 180_000 });
        archivedAsTar = fs.existsSync(archivePath);
      } catch {
        // 极端环境无 tar 时回退为直接目录拷贝
        for (const name of entriesToPack) {
          fs.cpSync(path.join(store.paths.root, name), path.join(backupFolder, name), {
            recursive: true,
            verbatimSymlinks: true,
          });
        }
      }
    }
    const manifest = {
      type: 'monthly_full',
      createdAt: new Date().toISOString(),
      skillsCount: db.listAssets('skill').length,
      mcpsCount: db.listAssets('mcp').length,
      rulesCount: db.listAssets('rule').length,
      archive: archivedAsTar ? path.basename(archivePath) : null,
      archiveBytes: archivedAsTar && fs.existsSync(archivePath) ? fs.statSync(archivePath).size : 0,
    };
    fs.writeFileSync(path.join(backupFolder, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  } catch (error) {
    fs.rmSync(backupFolder, { recursive: true, force: true });
    throw error;
  }

  // 仅保留最近 3 份月度整库备份，防止长期占用过多磁盘
  try {
    const monthlyDirs = fs
      .readdirSync(rootDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && /^\d{4}-\d{2}-\d{2}T.*_monthly_full-[A-Za-z0-9]{6}$/.test(e.name))
      .map((e) => e.name)
      .sort((a, b) => b.localeCompare(a));
    for (const stale of monthlyDirs.slice(3)) {
      fs.rmSync(path.join(rootDir, stale), { recursive: true, force: true });
    }
  } catch {
    // ignore pruning error
  }

  const now = new Date().toISOString();
  store.writeSettings({ lastMonthlyBackupAt: now });
  db.addLog({
    action: 'monthly_backup',
    targetSummary: `月度整库备份完成（${path.basename(backupFolder)}）`,
    backupPath: backupFolder,
    success: true,
  });

  return { ran: true, backupPath: backupFolder };
}
