import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AppSettingsDto, AssetKind, BackupEntryDto } from '../shared/types';
import { pageRange, type PageRequest, type PageResult } from '../shared/pagination';

export interface HubPaths {
  root: string;
  dbPath: string;
  settingsPath: string;
  storeSkills: string;
  storeMcps: string;
  storeRules: string;
  activeSkills: string;
  activeMcps: string;
  activeRules: string;
  staging: string;
  backups: string;
}

type StoredSettings = Omit<AppSettingsDto, 'githubTokenSet' | 'backupGithubTokenSet'> & {
  snapshotHistory?: string[];
  defaultGeminiRuleSeeded?: boolean;
};

const IGNORED_NAMES = new Set(['.git', '.DS_Store', 'node_modules', '.venv', '__pycache__', '.pytest_cache']);

export class HubStore {
  readonly paths: HubPaths;
  private dirHashCache = new Map<string, { sig: string; hash: string }>();

  constructor(rootDir: string) {
    this.paths = {
      root: rootDir,
      dbPath: path.join(rootDir, 'db.sqlite'),
      settingsPath: path.join(rootDir, 'settings.json'),
      storeSkills: path.join(rootDir, 'store', 'skills'),
      storeMcps: path.join(rootDir, 'store', 'mcps'),
      storeRules: path.join(rootDir, 'store', 'rules'),
      activeSkills: path.join(rootDir, 'active', 'skills'),
      activeMcps: path.join(rootDir, 'active', 'mcps'),
      activeRules: path.join(rootDir, 'active', 'rules'),
      staging: path.join(rootDir, 'staging'),
      backups: path.join(rootDir, 'backups'),
    };
    this.ensureDirectories();
  }

  ensureDirectories(): void {
    const dirs = [
      this.paths.root,
      this.paths.storeSkills,
      this.paths.storeMcps,
      this.paths.storeRules,
      this.paths.activeSkills,
      this.paths.activeMcps,
      this.paths.activeRules,
      this.paths.staging,
      this.paths.backups,
    ];
    for (const d of dirs) {
      fs.mkdirSync(d, { recursive: true });
    }
  }

  getStoreDir(kind: AssetKind, slug: string, versionDirName: string): string {
    const base =
      kind === 'skill'
        ? this.paths.storeSkills
        : kind === 'mcp'
          ? this.paths.storeMcps
          : this.paths.storeRules;
    return path.join(base, slug, versionDirName);
  }

  getStoreRelPath(kind: AssetKind, slug: string, versionDirName: string): string {
    const folder = kind === 'skill' ? 'skills' : kind === 'mcp' ? 'mcps' : 'rules';
    return path.join(folder, slug, versionDirName);
  }

  resolveStoreRelPath(relPath: string): string {
    return path.join(this.paths.root, 'store', relPath);
  }

  getActivePath(kind: AssetKind, slug: string): string {
    if (kind === 'rule') {
      return path.join(this.paths.activeRules, `${slug}.md`);
    }
    const base = kind === 'skill' ? this.paths.activeSkills : this.paths.activeMcps;
    return path.join(base, slug);
  }

  computeFileHash(filePath: string): string {
    if (!fs.existsSync(filePath)) return '';
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  }

  createStagingDir(prefix: string): string {
    const dir = path.join(
      this.paths.staging,
      `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    );
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  removeDirSafe(dirPath: string): void {
    if (fs.existsSync(dirPath)) {
      fs.rmSync(dirPath, { recursive: true, force: true });
    }
  }

  /**
   * 备份任意文件或目录到 ~/.agenthub/backups/<timestamp>_<reason>/
   */
  backupPath(srcPath: string, reason: string): string | null {
    if (!this.existsLstat(srcPath)) return null;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const safeReason = reason.replace(/[^a-zA-Z0-9_-]/g, '_');
    const root = this.readSettings().snapshotDirectory || this.paths.backups;
    const actualRoot = fs.realpathSync(root);
    if (root !== this.paths.backups && actualRoot !== root) throw new Error('自动快照目录的位置已改变，请在设置中重新选择');
    const parent = fs.realpathSync(path.dirname(srcPath));
    const source = path.join(parent, path.basename(srcPath));
    if (actualRoot === source || actualRoot.startsWith(source + path.sep)) {
      throw new Error('自动快照目录位于待备份的目录内，请先更改快照目录');
    }
    const backupFolder = fs.mkdtempSync(path.join(actualRoot, `${stamp}_${safeReason}-`));
    try {
      const dest = path.join(backupFolder, path.basename(srcPath));
      const stat = fs.lstatSync(srcPath);
      if (stat.isSymbolicLink()) {
        const target = fs.readlinkSync(srcPath);
        fs.writeFileSync(
          `${dest}.symlink.json`,
          JSON.stringify({ originalPath: srcPath, symlinkTarget: target }, null, 2)
        );
      } else if (stat.isDirectory()) {
        fs.cpSync(srcPath, dest, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
      } else {
        fs.copyFileSync(srcPath, dest);
      }
    } catch (error) {
      fs.rmSync(backupFolder, { recursive: true, force: true });
      throw error;
    }
    return backupFolder;
  }

  setSnapshotDirectory(directory: string | null): void {
    if (directory === null) {
      this.writeSettings({ snapshotDirectory: undefined });
      return;
    }
    if (!path.isAbsolute(directory)) throw new Error('请选择绝对路径');
    const root = fs.realpathSync(directory);
    const defaultRoot = fs.realpathSync(this.paths.backups);
    if (root === defaultRoot) {
      this.setSnapshotDirectory(null);
      return;
    }
    const hub = fs.realpathSync(this.paths.root);
    if (root === hub || root === path.parse(root).root || !fs.statSync(root).isDirectory()
      || (root.startsWith(hub + path.sep) && root !== defaultRoot)) {
      throw new Error('请选择独立的自动快照目录');
    }
    fs.accessSync(root, fs.constants.W_OK | fs.constants.X_OK);
    const { snapshotHistory = [] } = this.readSettings();
    this.writeSettings({ snapshotDirectory: root, snapshotHistory: [...new Set([...snapshotHistory, root])] });
  }

  registeredBackupRoots(): string[] {
    const { snapshotHistory = [] } = this.readSettings();
    return [...new Set([path.resolve(this.paths.backups), ...snapshotHistory])];
  }

  private backupRoots(): string[] {
    const verified = fs.realpathSync(this.paths.backups);
    return [...new Set([verified, ...this.registeredBackupRoots()])].filter((root) => {
      try {
        return fs.realpathSync(root) === root;
      } catch {
        return false;
      }
    });
  }

  checkedBackupPath(filename: string): string {
    const full = fs.realpathSync(path.resolve(this.paths.backups, filename));
    if (!this.backupRoots().some((root) => {
      const relative = path.relative(root, full);
      return relative !== '' && !relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative);
    })) throw new Error('原始文件备份路径不在允许范围');
    return full;
  }

  listBackups(): BackupEntryDto[] {
    return this.describeBackups(this.backupFolders());
  }

  deleteBackups(paths: string[]): {
    deleted: number;
    freedBytes: number;
    failed: Array<{ path: string; error: string }>;
  } {
    const allowedRoots = new Set(this.backupRoots());
    const uniquePaths = [...new Set(paths.filter((p) => typeof p === 'string' && p.trim().length > 0))];
    let deleted = 0;
    let freedBytes = 0;
    const failed: Array<{ path: string; error: string }> = [];

    for (const rawPath of uniquePaths) {
      try {
        if (!this.existsLstat(rawPath)) {
          failed.push({ path: rawPath, error: '快照目录已不存在' });
          continue;
        }
        const stat = fs.lstatSync(rawPath);
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
          failed.push({ path: rawPath, error: '目标不是有效的备份快照目录' });
          continue;
        }
        const resolved = fs.realpathSync(rawPath);
        const parent = path.dirname(resolved);
        const base = path.basename(resolved);
        if (!allowedRoots.has(parent) || !/^\d{4}-\d{2}-\d{2}T.*_.+-[A-Za-z0-9]{6}$/.test(base)) {
          failed.push({ path: rawPath, error: '路径不在允许的自动快照目录范围内' });
          continue;
        }
        const sizeBytes = this.computeDirSize(resolved);
        fs.rmSync(resolved, { recursive: true, force: true });
        deleted++;
        freedBytes += sizeBytes;
      } catch (err) {
        failed.push({ path: rawPath, error: (err as Error).message });
      }
    }

    return { deleted, freedBytes, failed };
  }

  listBackupPage(request?: PageRequest): PageResult<BackupEntryDto> {
    const snapshots = this.backupFolders();
    const { page, pageSize, start, end } = pageRange(snapshots.length, request);
    const entries = this.describeBackups(snapshots.slice(start, end));
    return { total: snapshots.length, entries, page, pageSize };
  }

  private backupFolders(): Pick<BackupEntryDto, 'name' | 'fullPath'>[] {
    return this.backupRoots().flatMap((root) => fs.readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^\d{4}-\d{2}-\d{2}T.*_.+-[A-Za-z0-9]{6}$/.test(entry.name))
      .map((entry) => ({ name: entry.name, fullPath: path.join(root, entry.name) })))
      .sort((a, b) => b.name.localeCompare(a.name));
  }

  private describeBackups(folders: Pick<BackupEntryDto, 'name' | 'fullPath'>[]): BackupEntryDto[] {
    return folders.flatMap((item) => {
      if (!this.existsLstat(item.fullPath)) return [];
      const stat = fs.lstatSync(item.fullPath);
      if (!stat.isDirectory()) return [];
      return [{ ...item, createdAt: stat.birthtime.toISOString(), sizeBytes: this.computeDirSize(item.fullPath) }];
    });
  }

  private computeDirSize(dir: string): number {
    let total = 0;
    const walk = (p: string) => {
      for (const entry of fs.readdirSync(p, { withFileTypes: true })) {
        const full = path.join(p, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile()) total += fs.statSync(full).size;
      }
    };
    try {
      walk(dir);
    } catch {
      // ignore
    }
    return total;
  }

  existsLstat(p: string): boolean {
    try {
      fs.lstatSync(p);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 递归计算目录内容 SHA-256（忽略 .git / node_modules / .venv / .DS_Store）
   * 固定按 en-US 排序，并基于纳秒级文件元数据签名做内存缓存，避免千级 Skills 列表刷新反复全盘读文件
   */
  computeDirectoryHash(dirPath: string, locale: string | undefined = 'en-US'): string {
    if (!fs.existsSync(dirPath)) return '';
    const items: Array<{ rel: string; isLink: boolean; linkTarget?: string; meta: string }> = [];
    const walk = (cur: string, relBase: string) => {
      const entries = fs
        .readdirSync(cur, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name, locale));
      for (const entry of entries) {
        if (IGNORED_NAMES.has(entry.name)) continue;
        const full = path.join(cur, entry.name);
        const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          walk(full, rel);
        } else if (entry.isFile()) {
          const st = fs.lstatSync(full, { bigint: true });
          items.push({
            rel,
            isLink: false,
            meta: `${st.size}:${st.mtimeNs}:${st.ctimeNs}:${st.ino}`,
          });
        } else if (entry.isSymbolicLink()) {
          const linkTarget = fs.readlinkSync(full);
          items.push({
            rel,
            isLink: true,
            linkTarget,
            meta: `L:${linkTarget}`,
          });
        }
      }
    };
    walk(dirPath, '');

    const sigHash = crypto.createHash('sha1');
    for (const item of items) {
      sigHash.update(item.rel);
      sigHash.update('\0');
      sigHash.update(item.meta);
      sigHash.update('\0');
    }
    const sig = sigHash.digest('hex');
    const cacheKey = `${path.resolve(dirPath)}::${locale ?? 'default'}`;
    const cached = this.dirHashCache.get(cacheKey);
    if (cached && cached.sig === sig) {
      return cached.hash;
    }

    const hash = crypto.createHash('sha256');
    for (const item of items) {
      if (item.isLink) {
        hash.update(`symlink:${item.rel}:${item.linkTarget}`);
        hash.update('\0');
      } else {
        hash.update(item.rel);
        hash.update('\0');
        const content = fs.readFileSync(path.join(dirPath, item.rel));
        hash.update(content);
      }
      hash.update('\0');
    }
    const digest = hash.digest('hex');
    if (this.dirHashCache.size > 5000) {
      this.dirHashCache.clear();
    }
    this.dirHashCache.set(cacheKey, { sig, hash: digest });
    return digest;
  }

  /**
   * 校验目录是否与记录的内容哈希一致（优先使用固定 en-US 排序，不匹配时兼容历史 zh-CN / 默认 locale 哈希）
   */
  matchesDirectoryHash(dirPath: string, expectedHash: string): boolean {
    if (!expectedHash || !fs.existsSync(dirPath)) return false;
    if (this.computeDirectoryHash(dirPath, 'en-US') === expectedHash) return true;
    for (const fallbackLocale of ['zh-CN', undefined] as const) {
      if (this.computeDirectoryHash(dirPath, fallbackLocale) === expectedHash) return true;
    }
    return false;
  }

  copyStateHash(file: string, previous = 'exact:'): string {
    if (previous.startsWith('exact:')) return 'exact:' + this.computePathFingerprint(file);
    return fs.lstatSync(file).isDirectory() ? this.computeDirectoryHash(file) : this.computeFileHash(file);
  }

  computePathFingerprint(file: string): string {
    const hash = crypto.createHash('sha256');
    const visit = (pathname: string, name: string) => {
      const stat = fs.lstatSync(pathname);
      hash.update(JSON.stringify([name, stat.mode & 0o777, stat.isDirectory(), stat.isSymbolicLink(), stat.size && !stat.isDirectory() ? stat.size : 0]));
      if (stat.isSymbolicLink()) hash.update(fs.readlinkSync(pathname));
      else if (stat.isDirectory()) {
        for (const child of fs.readdirSync(pathname).sort()) visit(path.join(pathname, child), child);
      } else if (stat.isFile()) hash.update(fs.readFileSync(pathname));
      else throw new Error('文件类型不支持校验');
      hash.update('\0');
    };
    visit(file, '');
    return hash.digest('hex');
  }

  readSettings(): StoredSettings {
    const defaults: StoredSettings = {
      onboardingCompleted: false,
      appearance: 'system',
      hubRoot: this.paths.root,
      autoCheckUpdatesHours: 6,
      monthlyAutoBackup: true,
      keepVersionHistory: 3,
      autoInstallSkillDeps: true,
    };
    if (!fs.existsSync(this.paths.settingsPath)) {
      return defaults;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.paths.settingsPath, 'utf8'));
      return {
        ...defaults,
        ...parsed,
        hubRoot: this.paths.root,
      };
    } catch {
      return defaults;
    }
  }

  writeSettings(patch: Partial<Omit<StoredSettings, 'hubRoot'>>): StoredSettings {
    const merged = {
      ...this.readSettings(),
      ...patch,
    };
    const tmp = `${this.paths.settingsPath}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(merged, null, 2));
    fs.renameSync(tmp, this.paths.settingsPath);
    return merged;
  }
}
