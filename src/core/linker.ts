import fs from 'node:fs';
import path from 'node:path';
import type { LinkMode } from '../shared/types';
import { HubStore } from './store';

export interface BindDirectoryResult {
  ok: boolean;
  actualMode: 'symlink' | 'junction' | 'copy_sync';
  conflict?: {
    targetPath: string;
    reason: string;
  };
  backupPath?: string | null;
  syncedHash: string | null;
}

export class LinkEngine {
  constructor(private store: HubStore) {}

  private replaceTarget<T>(target: string, prepare: (staged: string) => T): T {
    const work = fs.mkdtempSync(path.join(path.dirname(target), '.agenthub-link-'));
    const old = path.join(work, 'original');
    const next = path.join(work, 'next');
    let committed = false;
    try {
      const result = prepare(next);
      if (this.store.existsLstat(target)) fs.renameSync(target, old);
      try {
        fs.renameSync(next, target);
        committed = true;
      } catch (error) {
        if (this.store.existsLstat(old)) fs.renameSync(old, target);
        throw error;
      }
      return result;
    } finally {
      if (committed || !this.store.existsLstat(old)) fs.rmSync(work, { recursive: true, force: true });
    }
  }

  restoreOriginal(target: string, original: { type: 'absent' } | { type: 'symlink'; value: string; directoryLink: boolean }
    | { type: 'backup'; file: string; fingerprint?: string }): void {
    if (original.type === 'absent') {
      if (this.store.existsLstat(target)) this.removePathIfExists(target);
      return;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    this.replaceTarget(target, (staged) => {
      if (original.type === 'symlink') {
        if (!fs.existsSync(path.resolve(path.dirname(target), original.value))) {
          throw new Error('原软链接指向的源文件已不存在');
        }
        fs.symlinkSync(original.value, staged, original.directoryLink ? 'dir' : 'file');
      } else {
        fs.cpSync(original.file, staged, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
        if (original.fingerprint && this.store.computePathFingerprint(staged) !== original.fingerprint) {
          throw new Error('恢复副本校验失败，现有挂载已保留');
        }
      }
    });
  }

  /**
   * 原子切换 active/<kind>/<slug> 指向真实版本目录
   */
  atomicSwitchActive(activeLinkPath: string, realVersionDir: string): void {
    fs.mkdirSync(path.dirname(activeLinkPath), { recursive: true });
    const absTarget = path.resolve(realVersionDir);

    if (process.platform === 'win32') {
      this.removePathIfExists(activeLinkPath);
      this.createDirLink(absTarget, activeLinkPath);
      return;
    }

    const tmpLink = path.join(
      path.dirname(activeLinkPath),
      `.tmp-${path.basename(activeLinkPath)}-${process.pid}-${Date.now()}`
    );
    fs.symlinkSync(absTarget, tmpLink, 'dir');
    fs.renameSync(tmpLink, activeLinkPath);
  }

  /**
   * 将 active/<kind>/<slug> 挂载到目标 Agent 的 skills/<slug>
   */
  bindDirectoryToAgent(params: {
    activePath: string;
    targetPath: string;
    preferredMode: LinkMode;
    conflictStrategy: 'backup_replace' | 'abort';
  }): BindDirectoryResult {
    const { activePath, targetPath, preferredMode, conflictStrategy } = params;
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });

    let backupPath: string | null = null;
    if (this.store.existsLstat(targetPath)) {
      const stat = fs.lstatSync(targetPath);
      if (stat.isSymbolicLink()) {
        const existingTarget = path.resolve(path.dirname(targetPath), fs.readlinkSync(targetPath));
        if (existingTarget === path.resolve(activePath) && preferredMode === 'symlink') {
          return {
            ok: true,
            actualMode: process.platform === 'win32' ? 'junction' : 'symlink',
            syncedHash: this.store.computeDirectoryHash(activePath),
          };
        }
        if (conflictStrategy === 'abort') {
          return {
            ok: false, actualMode: preferredMode, syncedHash: null,
            conflict: { targetPath, reason: '目标路径已有软链接' },
          };
        }
        backupPath = this.store.backupPath(targetPath, 'skill_link_conflict');
      } else {
        // 目标路径存在真实文件或目录 -> 冲突处理
        if (conflictStrategy === 'abort') {
          return {
            ok: false,
            actualMode: preferredMode === 'copy_sync' ? 'copy_sync' : 'symlink',
            conflict: {
              targetPath,
              reason: '目标 Agent 目录已存在同名实体目录或文件',
            },
            syncedHash: null,
          };
        }
        backupPath = this.store.backupPath(targetPath, `conflict_${path.basename(targetPath)}`);
      }
    }

    if (conflictStrategy === 'abort') {
      try {
        if (preferredMode !== 'copy_sync') {
          const syncedHash = this.store.computeDirectoryHash(activePath);
          const actualMode = this.createDirLink(path.resolve(activePath), targetPath);
          return { ok: true, actualMode, syncedHash };
        }
        fs.mkdirSync(targetPath);
        const created = fs.lstatSync(targetPath);
        try {
          const source = fs.realpathSync(activePath);
          for (const name of fs.readdirSync(source)) {
            fs.cpSync(path.join(source, name), path.join(targetPath, name), {
              recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true,
            });
          }
          fs.chmodSync(targetPath, fs.statSync(source).mode & 0o777);
          return { ok: true, actualMode: preferredMode, syncedHash: this.store.copyStateHash(targetPath) };
        } catch (error) {
          const now = fs.lstatSync(targetPath, { throwIfNoEntry: false });
          if (now?.ino === created.ino && now.dev === created.dev) this.store.removeDirSafe(targetPath);
          throw error;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          return {
            ok: false, actualMode: preferredMode, syncedHash: null,
            conflict: { targetPath, reason: '目标路径已有同名内容，已保留' },
          };
        }
        throw error;
      }
    }

    const actualMode = this.replaceTarget(targetPath, (staged) => {
      if (preferredMode === 'copy_sync') {
        fs.cpSync(fs.realpathSync(activePath), staged, { recursive: true, verbatimSymlinks: true });
        return 'copy_sync';
      }
      return this.createDirLink(path.resolve(activePath), staged);
    });
    return {
      ok: true, actualMode, backupPath, syncedHash: actualMode === 'copy_sync'
        ? this.store.copyStateHash(targetPath) : this.store.computeDirectoryHash(targetPath),
    };
  }

  /**
   * 原子重指已有 Skill 绑定到新的 activePath（用于重复 Skill 合并，不产生多余冲突备份）
   */
  repointDirectoryBinding(params: {
    targetPath: string;
    oldActivePath: string;
    newActivePath: string;
    linkMode: 'symlink' | 'junction' | 'copy_sync';
    lastSyncedHash?: string | null;
  }): {
    actualMode: 'symlink' | 'junction' | 'copy_sync';
    syncedHash: string | null;
    backupPath: string | null;
  } {
    const { targetPath, oldActivePath, newActivePath, linkMode } = params;
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    const absOld = path.resolve(oldActivePath);
    const absNew = path.resolve(newActivePath);
    let backupPath: string | null = null;

    if (linkMode !== 'copy_sync') {
      if (this.store.existsLstat(targetPath)) {
        const stat = fs.lstatSync(targetPath);
        if (stat.isSymbolicLink()) {
          const curTarget = path.resolve(path.dirname(targetPath), fs.readlinkSync(targetPath));
          if (curTarget === absNew) {
            return {
              actualMode: process.platform === 'win32' ? 'junction' : 'symlink',
              syncedHash: this.store.computeDirectoryHash(absNew),
              backupPath: null,
            };
          }
          if (curTarget !== absOld) {
            backupPath = this.store.backupPath(targetPath, `merge_conflict_${path.basename(targetPath)}`);
          }
        } else {
          backupPath = this.store.backupPath(targetPath, `merge_conflict_${path.basename(targetPath)}`);
        }
      }
      const actualMode = this.replaceTarget(targetPath, (staged) => this.createDirLink(absNew, staged));
      return {
        actualMode,
        syncedHash: this.store.computeDirectoryHash(absNew),
        backupPath,
      };
    }

    // copy_sync 模式：内容已一致则直接复用，否则先备份再同步新内容
    const newHash = this.store.computeDirectoryHash(absNew);
    if (this.store.existsLstat(targetPath)) {
      const stat = fs.lstatSync(targetPath);
      if (stat.isDirectory() && !stat.isSymbolicLink() && this.store.computeDirectoryHash(targetPath) === newHash) {
        return {
          actualMode: 'copy_sync',
          syncedHash: this.store.copyStateHash(targetPath),
          backupPath: null,
        };
      }
      backupPath = this.store.backupPath(targetPath, `merge_conflict_${path.basename(targetPath)}`);
    }
    this.replaceTarget(targetPath, (staged) => {
      fs.cpSync(fs.realpathSync(absNew), staged, { recursive: true, verbatimSymlinks: true });
    });
    return {
      actualMode: 'copy_sync',
      syncedHash: this.store.copyStateHash(targetPath),
      backupPath,
    };
  }

  /**
   * 解绑（移除软链或受管副本）
   */
  unbindDirectoryFromAgent(params: {
    targetPath: string;
    expectedActivePath: string;
    linkMode: 'symlink' | 'junction' | 'copy_sync' | 'config_patch';
    materializeBeforeUnbind?: boolean;
    lastSyncedHash?: string | null;
  }): void {
    const { targetPath, expectedActivePath, linkMode, materializeBeforeUnbind } = params;
    if (!this.store.existsLstat(targetPath)) return;

    const stat = fs.lstatSync(targetPath);
    if (stat.isSymbolicLink()) {
      const currentTarget = path.resolve(path.dirname(targetPath), fs.readlinkSync(targetPath));
      if (currentTarget !== path.resolve(expectedActivePath)) {
        // 不属于 AgentHub 管理的软链，绝不误删
        return;
      }
      if (materializeBeforeUnbind && fs.existsSync(expectedActivePath)) {
        this.replaceTarget(targetPath, (staged) => {
          fs.cpSync(fs.realpathSync(expectedActivePath), staged, { recursive: true, verbatimSymlinks: true });
        });
        return;
      }
      fs.unlinkSync(targetPath);
      return;
    }

    if (linkMode === 'copy_sync' && !materializeBeforeUnbind && stat.isDirectory()
        && params.lastSyncedHash && this.store.copyStateHash(targetPath, params.lastSyncedHash) === params.lastSyncedHash) {
      fs.rmSync(targetPath, { recursive: true, force: true });
    }
  }

  /**
   * 诊断绑定状态（是否断链/冲突/脏改）
   */
  inspectBindingStatus(params: {
    targetPath: string;
    expectedActivePath: string;
    linkMode: 'symlink' | 'junction' | 'copy_sync' | 'config_patch';
    lastSyncedHash: string | null;
  }): 'active' | 'broken' | 'conflict' | 'dirty' {
    const { targetPath, expectedActivePath, linkMode, lastSyncedHash } = params;
    if (!this.store.existsLstat(targetPath)) {
      return 'broken';
    }
    const stat = fs.lstatSync(targetPath);
    if (linkMode === 'symlink' || linkMode === 'junction') {
      if (!stat.isSymbolicLink()) {
        return 'conflict';
      }
      const linkedTo = path.resolve(path.dirname(targetPath), fs.readlinkSync(targetPath));
      if (linkedTo !== path.resolve(expectedActivePath)) {
        return 'conflict';
      }
      // 校验软链最终目标是否真实存在
      if (!fs.existsSync(targetPath)) {
        return 'broken';
      }
      return 'active';
    }
    if (linkMode === 'copy_sync') {
      if (!stat.isDirectory()) return 'conflict';
      if (lastSyncedHash) {
        const nowHash = this.store.copyStateHash(targetPath, lastSyncedHash);
        if (nowHash !== lastSyncedHash) return 'dirty';
      }
      return 'active';
    }
    return 'active';
  }

  private createDirLink(targetAbsPath: string, linkPath: string): 'symlink' | 'junction' {
    if (process.platform === 'win32') {
      try {
        fs.symlinkSync(targetAbsPath, linkPath, 'dir');
        return 'symlink';
      } catch {
        fs.symlinkSync(targetAbsPath, linkPath, 'junction');
        return 'junction';
      }
    }
    fs.symlinkSync(targetAbsPath, linkPath, 'dir');
    return 'symlink';
  }

  // ==================== 单文件级两级软链接（用于全局 CLAUDE.md / AGENTS.md） ====================

  atomicSwitchActiveFile(activeFileLinkPath: string, realVersionFilePath: string): void {
    fs.mkdirSync(path.dirname(activeFileLinkPath), { recursive: true });
    const absTarget = path.resolve(realVersionFilePath);

    if (process.platform === 'win32') {
      this.removePathIfExists(activeFileLinkPath);
      try {
        fs.symlinkSync(absTarget, activeFileLinkPath, 'file');
      } catch {
        fs.copyFileSync(absTarget, activeFileLinkPath);
      }
      return;
    }

    const tmpLink = path.join(
      path.dirname(activeFileLinkPath),
      `.tmp-${path.basename(activeFileLinkPath)}-${process.pid}-${Date.now()}`
    );
    fs.symlinkSync(absTarget, tmpLink, 'file');
    fs.renameSync(tmpLink, activeFileLinkPath);
  }

  bindFileToAgent(params: {
    activeFilePath: string;
    targetFilePath: string;
    preferredMode: LinkMode;
    conflictStrategy: 'backup_replace' | 'abort';
  }): BindDirectoryResult {
    const { activeFilePath, targetFilePath, preferredMode, conflictStrategy } = params;
    fs.mkdirSync(path.dirname(targetFilePath), { recursive: true });

    let backupPath: string | null = null;
    if (this.store.existsLstat(targetFilePath)) {
      const stat = fs.lstatSync(targetFilePath);
      if (stat.isSymbolicLink()) {
        const existingTarget = path.resolve(path.dirname(targetFilePath), fs.readlinkSync(targetFilePath));
        if (existingTarget === path.resolve(activeFilePath) && preferredMode === 'symlink') {
          return {
            ok: true,
            actualMode: 'symlink',
            syncedHash: this.store.computeFileHash(activeFilePath),
          };
        }
        if (conflictStrategy === 'abort') {
          return {
            ok: false, actualMode: preferredMode, syncedHash: null,
            conflict: { targetPath: targetFilePath, reason: '目标指令已有软链接' },
          };
        }
        backupPath = this.store.backupPath(targetFilePath, 'rule_link_conflict');
      } else {
        if (conflictStrategy === 'abort') {
          return {
            ok: false,
            actualMode: preferredMode === 'copy_sync' ? 'copy_sync' : 'symlink',
            conflict: {
              targetPath: targetFilePath,
              reason: '目标 Agent 路径已存在同名全局指令文件',
            },
            syncedHash: null,
          };
        }
        backupPath = this.store.backupPath(targetFilePath, `rule_conflict_${path.basename(targetFilePath)}`);
      }
    }

    const actualMode = this.replaceTarget(targetFilePath, (staged) => {
      if (preferredMode === 'symlink') {
        try {
          fs.symlinkSync(path.resolve(activeFilePath), staged, 'file');
          return 'symlink';
        } catch (error) {
          if (process.platform !== 'win32') throw error;
        }
      }
      fs.copyFileSync(activeFilePath, staged);
      return 'copy_sync';
    });
    return {
      ok: true, actualMode, backupPath, syncedHash: actualMode === 'copy_sync'
        ? this.store.copyStateHash(targetFilePath) : this.store.computeFileHash(targetFilePath),
    };
  }

  unbindFileFromAgent(params: {
    targetFilePath: string;
    expectedActiveFilePath: string;
    linkMode: 'symlink' | 'junction' | 'copy_sync' | 'config_patch';
    materializeBeforeUnbind?: boolean;
    lastSyncedHash?: string | null;
  }): void {
    const { targetFilePath, expectedActiveFilePath, linkMode, materializeBeforeUnbind } = params;
    if (!this.store.existsLstat(targetFilePath)) return;

    const stat = fs.lstatSync(targetFilePath);
    if (stat.isSymbolicLink()) {
      const currentTarget = path.resolve(path.dirname(targetFilePath), fs.readlinkSync(targetFilePath));
      if (currentTarget !== path.resolve(expectedActiveFilePath)) {
        return;
      }
      if (materializeBeforeUnbind && fs.existsSync(expectedActiveFilePath)) {
        this.replaceTarget(targetFilePath, (staged) => fs.copyFileSync(expectedActiveFilePath, staged));
        return;
      }
      fs.unlinkSync(targetFilePath);
      return;
    }

    if (linkMode === 'copy_sync' && !materializeBeforeUnbind && stat.isFile()
        && params.lastSyncedHash && this.store.copyStateHash(targetFilePath, params.lastSyncedHash) === params.lastSyncedHash) {
      fs.rmSync(targetFilePath, { force: true });
    }
  }

  inspectFileBindingStatus(params: {
    targetFilePath: string;
    expectedActiveFilePath: string;
    linkMode: 'symlink' | 'junction' | 'copy_sync' | 'config_patch';
    lastSyncedHash: string | null;
  }): 'active' | 'broken' | 'conflict' | 'dirty' {
    const { targetFilePath, expectedActiveFilePath, linkMode, lastSyncedHash } = params;
    if (!this.store.existsLstat(targetFilePath)) {
      return 'broken';
    }
    const stat = fs.lstatSync(targetFilePath);
    if (linkMode === 'symlink' || linkMode === 'junction') {
      if (!stat.isSymbolicLink()) return 'conflict';
      const linkedTo = path.resolve(path.dirname(targetFilePath), fs.readlinkSync(targetFilePath));
      if (linkedTo !== path.resolve(expectedActiveFilePath)) return 'conflict';
      if (!fs.existsSync(targetFilePath)) return 'broken';
      return 'active';
    }
    if (linkMode === 'copy_sync') {
      if (!stat.isFile()) return 'conflict';
      if (lastSyncedHash && this.store.copyStateHash(targetFilePath, lastSyncedHash) !== lastSyncedHash) {
        return 'dirty';
      }
      return 'active';
    }
    return 'active';
  }

  private removePathIfExists(targetPath: string): void {
    if (!this.store.existsLstat(targetPath)) return;
    const stat = fs.lstatSync(targetPath);
    if (stat.isSymbolicLink() || stat.isFile()) {
      fs.unlinkSync(targetPath);
    } else {
      fs.rmSync(targetPath, { recursive: true, force: true });
    }
  }
}
