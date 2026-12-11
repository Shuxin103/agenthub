import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createTwoFilesPatch } from 'diff';
import type {
  ProjectApplyChoice, ProjectChangeDto, ProjectEditorDto, ProjectFileDto, ProjectLinkDto,
  ProjectPreviewDto, ProjectSource, ProjectWorkspaceDto,
} from '../shared/types';
import { fetchSourceIntoStaging, parseGitHubUrl } from './sources';
import { HubStore } from './store';

const SKILL_ROOTS = ['.agents/skills', '.claude/skills', '.codex/skills', 'skills'];
const RULE_NAMES = new Set(['AGENTS.md', 'CLAUDE.md', 'AGENTS.override.md']);
const IGNORED = new Set(['.git', '.svn', 'node_modules', '.venv', '.agenthub']);
const MAX_TEXT = 1024 * 1024;
const MAX_RESOURCE = 64 * 1024 * 1024;
const MAX_DIFF = 256 * 1024;
const MAX_ENTRIES = 12000;

interface Workspace extends ProjectWorkspaceDto {
  roots: Record<string, 'text' | 'skill'>;
  baselines: Record<string, string | null>;
  upstream: Record<string, string | null>;
  links: ProjectLinkDto[];
}
interface PreviewEntry {
  local: string | null;
  remote: string | null;
}
interface SavedPreview {
  id: string;
  stage: string;
  source: string;
  entries: Map<string, PreviewEntry>;
  expires: NodeJS.Timeout;
}

function relativePath(value: string): string {
  if (typeof value !== 'string' || !value || value.includes('\\') || value.includes('\0')
    || value.split('/').some((part) => !part || part === '.' || part === '..' || part.includes(':') || IGNORED.has(part))) {
    throw new Error('请使用项目内的相对路径');
  }
  return value;
}

function isWithin(name: string, parent: string): boolean {
  return name === parent || name.startsWith(parent + '/');
}

function fileWithin(filename: string, directory: string): boolean {
  const relative = path.relative(directory, filename);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

function textFile(name: string): boolean {
  return /\.(?:md|txt)$/i.test(name);
}

function hash(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function asText(bytes: Buffer | null): string | undefined {
  if (!bytes) return '';
  if (bytes.length > MAX_TEXT || bytes.includes(0)) return undefined;
  const decoded = bytes.toString('utf8');
  return Buffer.from(decoded).equals(bytes) ? decoded : undefined;
}

function lstat(file: string): fs.Stats | null {
  try {
    return fs.lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function resolveProjectPath(root: string, name: string): string {
  const dirs = relativePath(name).split('/');
  let file = root;
  for (const part of dirs) {
    file = path.join(file, part);
    if (lstat(file)?.isSymbolicLink()) throw new Error(`该路径由软链接提供，请编辑原文件：${name}`);
  }
  return file;
}

function fileBytes(root: string, name: string): Buffer | null {
  const file = resolveProjectPath(root, name);
  const stat = lstat(file);
  if (!stat) return null;
  if (!stat.isFile()) throw new Error(`路径需要是文件：${name}`);
  if (stat.size > MAX_RESOURCE) throw new Error(`文件超过可处理大小：${name}`);
  return fs.readFileSync(file);
}

function fileVersion(root: string, name: string, bytes: Buffer | null): string | null {
  return bytes ? hash(bytes) + ':' + (fs.statSync(resolveProjectPath(root, name)).mode & 0o111) : null;
}

function atomicWrite(filename: string, bytes: Buffer, executable?: number): void {
  const before = lstat(filename);
  if (before && !before.isFile()) throw new Error('只能写入普通文件');
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  const temp = path.join(path.dirname(filename), `.agenthub-${randomUUID()}.tmp`);
  try {
    const baseMode = before ? before.mode & 0o777 : 0o644;
    const mode = executable === undefined ? baseMode : (baseMode & ~0o111) | executable;
    fs.writeFileSync(temp, bytes, { flag: 'wx', mode });
    if (before || executable) fs.chmodSync(temp, mode);
    fs.renameSync(temp, filename);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function scanRoots(root: string, extra: Workspace['roots']): Workspace['roots'] {
  const roots = { ...extra };
  for (const name of SKILL_ROOTS) roots[name] = 'skill';
  roots.docs = 'text';
  for (const name of RULE_NAMES) roots[name] = 'text';
  // Preserve project subdirectory instructions without indexing unrelated source code.
  let visited = 0;
  function visit(dir: string, depth: number) {
    if (depth > 8 || visited >= MAX_ENTRIES) return;
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      if (IGNORED.has(entry.name) || entry.name.startsWith('.')) continue;
      if (++visited > MAX_ENTRIES) return;
      const name = dir ? dir + '/' + entry.name : entry.name;
      if (entry.isFile() && RULE_NAMES.has(entry.name)) roots[name] = 'text';
      else if (entry.isDirectory() && !Object.hasOwn(roots, name)) visit(name, depth + 1);
    }
  }
  visit('', 0);
  return roots;
}

function listRootFiles(root: string, roots: Workspace['roots']): ProjectFileDto[] {
  const entries = new Map<string, ProjectFileDto>();
  const visited = new Set<string>();
  function walk(name: string, kind: 'text' | 'skill') {
    if (entries.size >= MAX_ENTRIES) throw new Error('项目文件超过当前可预览数量，请按目录分别管理');
    if (visited.has(`${kind}:${name}`)) return;
    visited.add(`${kind}:${name}`);
    let filename: string;
    try {
      filename = resolveProjectPath(root, name);
    } catch {
      return;
    }
    const stat = lstat(filename);
    if (!stat) return;
    if (stat.isDirectory()) {
      entries.set(name, { path: name, kind: 'directory' });
      for (const item of fs.readdirSync(filename, { withFileTypes: true })) {
        if (item.isSymbolicLink() || IGNORED.has(item.name) || item.name.startsWith('.')) continue;
        walk(name + '/' + item.name, kind);
      }
    } else if (stat.isFile() && (kind === 'skill' || textFile(name))) {
      entries.set(name, { path: name, kind: textFile(name) ? 'text' : 'resource' });
    }
  }
  for (const [name, kind] of Object.entries(roots)) walk(name, kind);
  return [...entries.values()].sort((a, b) => a.path.localeCompare(b.path, 'en'));
}

export class ProjectWorkspaces {
  private readonly filename: string;
  private readonly previews = new Map<string, SavedPreview>();

  constructor(private readonly store: HubStore) {
    this.filename = path.join(store.paths.root, 'project-workspaces.json');
  }

  private load(): Workspace[] {
    return fs.existsSync(this.filename) ? JSON.parse(fs.readFileSync(this.filename, 'utf8')) as Workspace[] : [];
  }

  private save(values: Workspace[]) {
    atomicWrite(this.filename, Buffer.from(JSON.stringify(values, null, 2)));
  }

  private get(id: string, values = this.load()): Workspace {
    const workspace = values.find((item) => item.id === id);
    if (!workspace) throw new Error('找不到项目工作区');
    if (fs.realpathSync(workspace.root) !== workspace.root || !fs.statSync(workspace.root).isDirectory()) {
      throw new Error('项目根目录已变化，请重新打开项目');
    }
    return workspace;
  }

  private dto({ id, name, root, source }: Workspace): ProjectWorkspaceDto {
    return { id, name, root, source };
  }

  list(): ProjectWorkspaceDto[] {
    return this.load().map((workspace) => this.dto(workspace));
  }

  add(directory: string): ProjectWorkspaceDto {
    const root = fs.realpathSync(directory);
    if (!fs.statSync(root).isDirectory()) throw new Error('请选择项目目录');
    if (root === path.parse(root).root) throw new Error('请选择具体的项目目录');
    const values = this.load();
    const existing = values.find((item) => item.root === root);
    if (existing) return this.dto(existing);
    const workspace: Workspace = { id: randomUUID(), name: path.basename(root), root, roots: {},
      baselines: Object.create(null), upstream: Object.create(null), links: [] };
    this.baselineNewFiles(workspace);
    values.push(workspace);
    this.save(values);
    return this.dto(workspace);
  }

  private baselineNewFiles(workspace: Workspace) {
    for (const entry of listRootFiles(workspace.root, scanRoots(workspace.root, workspace.roots))) {
      if (entry.kind === 'directory' || Object.hasOwn(workspace.baselines, entry.path)) continue;
      const full = resolveProjectPath(workspace.root, entry.path);
      if (fs.statSync(full).size <= MAX_RESOURCE) workspace.baselines[entry.path] = fileVersion(workspace.root, entry.path, fs.readFileSync(full));
    }
  }

  setSource(id: string, source?: ProjectSource): ProjectWorkspaceDto {
    const values = this.load();
    const workspace = this.get(id, values);
    if (source) {
      const url = source.url.trim();
      const ref = source.ref?.trim() || undefined;
      const subpath = source.subpath?.trim() || undefined;
      if (!url || url.startsWith('-') || !['git', 'github'].includes(source.type)) throw new Error('请输入有效 Git 仓库地址');
      if (url.includes('::')) throw new Error('请输入普通 Git HTTPS、SSH 或本地仓库地址');
      if (/^https?:\/\//i.test(url)) {
        const remote = new URL(url);
        if (remote.username || remote.password || remote.search || remote.hash) {
          throw new Error('仓库地址请使用 Git 凭据或 SSH 授权');
        }
      }
      if (source.type === 'github' && !parseGitHubUrl(url)) throw new Error('请输入 GitHub 仓库地址');
      if (subpath) relativePath(subpath);
      const next = { type: source.type, url, ref, subpath };
      if (JSON.stringify(workspace.source) !== JSON.stringify(next)) workspace.upstream = Object.create(null);
      workspace.source = next;
    } else {
      delete workspace.source;
      workspace.upstream = Object.create(null);
    }
    this.closePreview(id);
    this.save(values);
    return this.dto(workspace);
  }

  files(id: string): ProjectFileDto[] {
    const workspace = this.get(id);
    return listRootFiles(workspace.root, scanRoots(workspace.root, workspace.roots));
  }

  browse(id: string, name = ''): ProjectFileDto[] {
    const workspace = this.get(id);
    const directory = name ? resolveProjectPath(workspace.root, name) : workspace.root;
    return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry): ProjectFileDto[] => {
      if (IGNORED.has(entry.name) || entry.name.startsWith('.agenthub-') || entry.name === '.DS_Store') return [];
      const item = name ? name + '/' + entry.name : entry.name;
      const kind = entry.isSymbolicLink() ? 'symlink' : entry.isDirectory() ? 'directory'
        : entry.isFile() ? textFile(item) ? 'text' : 'resource' : null;
      return kind ? [{ path: item, kind }] : [];
    }).sort((a, b) => Number(b.kind === 'directory') - Number(a.kind === 'directory') || a.path.localeCompare(b.path, 'en'));
  }

  revealPath(id: string, name: string): string {
    const workspace = this.get(id);
    if (!name) return workspace.root;
    const parent = path.posix.dirname(relativePath(name));
    if (parent !== '.') resolveProjectPath(workspace.root, parent);
    const file = path.join(workspace.root, name);
    if (!lstat(file)) throw new Error('项目文件已移动或删除');
    return file;
  }

  private movablePath(workspace: Workspace, name: string, values: Workspace[]): string {
    const full = resolveProjectPath(workspace.root, name);
    if (!lstat(full)) throw new Error('项目文件已移动或删除');
    const nested = values.some((other) => other.id !== workspace.id && fileWithin(other.root, full));
    if (nested) throw new Error('此目录包含另一个已登记的项目');
    if (fileWithin(fs.realpathSync(this.store.paths.root), full)
      || this.store.registeredBackupRoots().some((root) => fileWithin(root, full))) {
      throw new Error('此目录包含 AgentHub 数据或快照目录');
    }
    for (const item of values) {
      if (item.links.some((link) => fileWithin(path.join(item.root, link.source), full)
        || fileWithin(path.join(item.root, link.target), full))) {
        throw new Error('请先解除关联的 Agent 项目共享');
      }
    }
    return full;
  }

  private forgetPath(workspace: Workspace, name: string) {
    for (const map of [workspace.roots, workspace.baselines, workspace.upstream]) {
      for (const key of Object.keys(map)) if (isWithin(key, name)) delete map[key];
    }
  }

  remove(id: string, name: string): string {
    const values = this.load();
    const workspace = this.get(id, values);
    const full = this.movablePath(workspace, name, values);
    const backup = this.store.backupPath(full, 'project_deleted');
    if (!backup) throw new Error('找不到待删除的文件');
    fs.rmSync(full, { recursive: true });
    this.forgetPath(workspace, name);
    this.closePreview(id);
    this.save(values);
    return backup;
  }

  move(id: string, name: string, destinationId: string, destination: string): void {
    if (id === destinationId) throw new Error('请选择不同的目标项目');
    const values = this.load();
    const workspace = this.get(id, values);
    const target = this.get(destinationId, values);
    const sourcePath = this.movablePath(workspace, name, values);
    if (!fs.statSync(sourcePath).isDirectory()) throw new Error('请选择目录');
    const targetPath = resolveProjectPath(target.root, destination);
    if (fileWithin(targetPath, sourcePath)) throw new Error('不能移到目录自身下面');
    if (lstat(targetPath)) throw new Error('目标路径已存在，请更换路径');
    const roots = Object.entries(workspace.roots).filter(([key]) => isWithin(key, name));
    const rootKind = roots.find(([key]) => key === name)?.[1]
      ?? (SKILL_ROOTS.some((root) => isWithin(name, root)) ? 'skill' : 'text');

    const parent = path.dirname(targetPath);
    fs.mkdirSync(parent, { recursive: true });
    const crossDisk = fs.statSync(sourcePath).dev !== fs.statSync(parent).dev;
    const hold = crossDisk ? path.join(path.dirname(sourcePath), '.agenthub-moving-' + randomUUID()) : null;
    const stage = crossDisk ? fs.mkdtempSync(path.join(parent, '.agenthub-moving-')) : null;
    let placed = false;
    try {
      if (hold && stage) {
        const copy = path.join(stage, 'copy');
        fs.cpSync(sourcePath, copy, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
        if (this.store.computePathFingerprint(sourcePath) !== this.store.computePathFingerprint(copy)) {
          throw new Error('跨磁盘复制校验失败，原目录已保留');
        }
        fs.renameSync(sourcePath, hold);
        if (lstat(targetPath)) throw new Error('目标路径已存在，请更换路径');
        fs.renameSync(copy, targetPath);
      } else {
        fs.renameSync(sourcePath, targetPath);
      }
      placed = true;
      this.forgetPath(workspace, name);
      target.roots[destination] = rootKind;
      for (const [key, kind] of roots) target.roots[destination + key.slice(name.length)] = kind;
      this.save(values);
    } catch (error) {
      if (hold && lstat(hold)) {
        fs.renameSync(hold, sourcePath);
        if (placed) fs.rmSync(targetPath, { recursive: true });
      } else if (placed) fs.renameSync(targetPath, sourcePath);
      throw error;
    } finally {
      if (stage) fs.rmSync(stage, { recursive: true, force: true });
    }
    if (hold) fs.rmSync(hold, { recursive: true });
    this.closePreview(id);
    this.closePreview(destinationId);
  }

  track(id: string, name: string): void {
    const values = this.load();
    const workspace = this.get(id, values);
    name = relativePath(name.trim());
    const full = resolveProjectPath(workspace.root, name);
    const stat = fs.statSync(full);
    if (!stat.isDirectory() && (!stat.isFile() || !textFile(name))) {
      throw new Error('请选择目录、Markdown 或纯文本文件');
    }
    workspace.roots[name] = stat.isDirectory() && fs.existsSync(path.join(full, 'SKILL.md')) ? 'skill' : 'text';
    this.baselineNewFiles(workspace);
    this.save(values);
  }

  create(id: string, name: string, asDirectory: boolean): void {
    const values = this.load();
    const workspace = this.get(id, values);
    name = relativePath(name.trim());
    const file = resolveProjectPath(workspace.root, name);
    if (lstat(file)) throw new Error('项目路径已经存在');
    if (asDirectory) fs.mkdirSync(file, { recursive: true });
    else {
      if (!textFile(name)) throw new Error('文件扩展名须为 .md 或 .txt');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '', { flag: 'wx' });
    }
    workspace.roots[name] = 'text';
    if (!asDirectory) workspace.baselines[name] = null;
    this.save(values);
  }

  open(id: string, name: string): ProjectEditorDto {
    const workspace = this.get(id);
    const file = resolveProjectPath(workspace.root, name);
    const stat = lstat(file);
    const bytes = stat?.isFile() && stat.size <= MAX_TEXT ? fs.readFileSync(file) : null;
    const content = asText(bytes);
    if (!bytes || content === undefined) throw new Error('此文件无法以 UTF-8 文本预览或超过 1 MiB，可在文件管理器中查看');
    return { content, revision: hash(bytes), readOnly: !textFile(name) };
  }

  private assertListedText(workspace: Workspace, name: string) {
    if (!textFile(name) || !lstat(resolveProjectPath(workspace.root, name))?.isFile()) {
      throw new Error('只能编辑项目内的 Markdown 或 TXT 文件');
    }
  }

  write(id: string, name: string, content: string, revision: string): ProjectEditorDto {
    const values = this.load();
    const workspace = this.get(id, values);
    this.assertListedText(workspace, name);
    const bytes = Buffer.from(content);
    const full = resolveProjectPath(workspace.root, name);
    const live = fileBytes(workspace.root, name);
    if (bytes.length > MAX_TEXT || asText(bytes) === undefined) throw new Error('文本内容无效或超过 1 MiB');
    if (!live || hash(live) !== revision) throw new Error('文件已在外部修改，请重新打开后合并');
    if (!Object.hasOwn(workspace.baselines, name)) workspace.baselines[name] = fileVersion(workspace.root, name, live);
    atomicWrite(full, bytes);
    this.save(values);
    return { content, revision: hash(bytes) };
  }

  async preview(id: string): Promise<ProjectPreviewDto> {
    const workspace = this.get(id);
    const source = workspace.source;
    if (!source) throw new Error('先在项目工作区设置 Git 上游');
    this.closePreview(id);
    const stage = this.store.createStagingDir('project-preview');
    try {
      const fetched = await fetchSourceIntoStaging({
        sourceType: source.type, sourceUrl: source.url, sourceRef: source.ref, sourceSubpath: source.subpath, stagingDir: stage, skipLinkValidation: true,
      });
      const values = this.load();
      const live = this.get(id, values);
      if (JSON.stringify(live.source) !== JSON.stringify(source)) throw new Error('Git 上游已变更，请重新检查');
      const roots = { ...scanRoots(live.root, live.roots), ...scanRoots(fetched.fetchedDir, live.roots) };
      const local = new Set(listRootFiles(live.root, roots).filter((entry) => entry.kind !== 'directory').map((entry) => entry.path));
      const remote = new Set(listRootFiles(fetched.fetchedDir, roots).filter((entry) => entry.kind !== 'directory').map((entry) => entry.path));
      let established = false;
      const changes: ProjectChangeDto[] = [];
      const entries = new Map<string, PreviewEntry>();
      for (const name of [...new Set([...remote, ...local])].sort()) {
        // An existing linked path is left for its source owner to update.
        try {
          resolveProjectPath(live.root, name);
        } catch {
          continue;
        }
        if (!remote.has(name) && !live.upstream[name]) continue;
        const a = local.has(name) ? fileBytes(live.root, name) : null;
        const b = remote.has(name) ? fileBytes(fetched.fetchedDir, name) : null;
        const localHash = fileVersion(live.root, name, a);
        const remoteHash = fileVersion(fetched.fetchedDir, name, b);
        const base = live.baselines[name];
        if (localHash === remoteHash && remoteHash !== null) {
          if (base !== remoteHash || live.upstream[name] !== remoteHash) {
            live.baselines[name] = remoteHash;
            live.upstream[name] = remoteHash;
            established = true;
          }
          continue;
        }
        if (localHash === remoteHash || (base !== undefined && remoteHash === base && (!live.upstream[name] || live.upstream[name] === remoteHash))) continue;
        const conflict = Object.hasOwn(live.upstream, name) ? localHash !== base : localHash !== null;
        changes.push({ path: name, status: conflict ? 'conflict' : a === null ? 'added' : b === null ? 'removed' : 'updated' });
        entries.set(name, { local: localHash, remote: remoteHash });
      }
      if (established) this.save(values);
      this.closePreview(id);
      const previewId = randomUUID();
      const expires = setTimeout(() => this.closePreview(id), 15 * 60_000);
      expires.unref();
      this.previews.set(id, { id: previewId, stage, source: fetched.fetchedDir, entries, expires });
      return { id: previewId, version: fetched.versionLabel, changes };
    } catch (error) {
      this.store.removeDirSafe(stage);
      throw error;
    }
  }

  review(id: string, previewId: string, name: string): Pick<ProjectChangeDto, 'diff' | 'localText' | 'upstreamText'> {
    const workspace = this.get(id);
    const preview = this.previews.get(id);
    const expected = preview?.entries.get(name);
    if (!preview || preview.id !== previewId || !expected) throw new Error('更新预览已失效，请重新检查');
    const a = fileBytes(workspace.root, name);
    const b = expected.remote === null ? null : fileBytes(preview.source, name);
    if (fileVersion(workspace.root, name, a) !== expected.local || fileVersion(preview.source, name, b) !== expected.remote) {
      throw new Error('文件在预览后发生变化，请重新检查');
    }
    const localText = textFile(name) ? asText(a) : undefined;
    const upstreamText = textFile(name) ? asText(b) : undefined;
    if (localText === undefined || upstreamText === undefined) return {};
    const modeChange = a && b && a.equals(b) && expected.local !== expected.remote;
    const diff = modeChange ? '文件内容相同，上游改变了可执行权限。'
      : createTwoFilesPatch(name, name, localText, upstreamText, '当前项目', 'Git 上游', { context: 3 }).slice(0, MAX_DIFF);
    return { localText, upstreamText, diff };
  }

  apply(id: string, previewId: string, choices: ProjectApplyChoice[]): { applied: number; issues: { path: string; reason: string }[] } {
    const values = this.load();
    const workspace = this.get(id, values);
    const preview = this.previews.get(id);
    if (!preview || preview.id !== previewId) throw new Error('更新预览已失效，请重新检查');
    if (!Array.isArray(choices) || choices.some(({ path: name, action }) => !preview.entries.has(name) || !['replace', 'merge'].includes(action))
      || new Set(choices.map((choice) => choice.path)).size !== choices.length) throw new Error('更新清单无效');
    const result = { applied: 0, issues: [] as { path: string; reason: string }[] };
    for (const choice of choices) {
      const expected = preview.entries.get(choice.path)!;
      try {
        const name = choice.path;
        const target = resolveProjectPath(workspace.root, name);
        const current = fileBytes(workspace.root, name);
        const incoming = expected.remote === null ? null : fileBytes(preview.source, name);
        if (fileVersion(workspace.root, name, current) !== expected.local || fileVersion(preview.source, name, incoming) !== expected.remote) {
          throw new Error('文件在预览后发生变化，请重新核对');
        }
        let bytes = incoming;
        if (choice.action === 'merge') {
          if (!textFile(name) || typeof choice.content !== 'string') throw new Error('请选择有效的文本合并结果');
          bytes = Buffer.from(choice.content);
          if (bytes.length > MAX_TEXT || asText(bytes) === undefined) throw new Error('合并文本超过 1 MiB 或内容无效');
        }
        if (current) this.store.backupPath(target, 'project_previous');
        const executable = choice.action === 'replace' && incoming
          ? fs.statSync(resolveProjectPath(preview.source, name)).mode & 0o111 : undefined;
        if (bytes) atomicWrite(target, bytes, executable);
        else if (current) fs.unlinkSync(target);
        workspace.baselines[name] = expected.remote;
        workspace.upstream[name] = expected.remote;
        if (textFile(name)) workspace.roots[name] ??= 'text';
        result.applied++;
      } catch (error) {
        result.issues.push({ path: choice.path, reason: (error as Error).message });
      }
    }
    this.save(values);
    this.closePreview(id);
    return result;
  }

  links(id: string): ProjectLinkDto[] {
    return this.get(id).links;
  }

  link(id: string, file: string, agent: ProjectLinkDto['agent']): ProjectLinkDto {
    const values = this.load();
    const workspace = this.get(id, values);
    if (!['codex', 'claude-code'].includes(agent)) throw new Error('请选择支持的项目 Agent');
    const name = path.posix.basename(file);
    if (![...RULE_NAMES, 'SKILL.md'].includes(name)) throw new Error('选择项目指令或 Skill 的 SKILL.md');
    this.assertListedText(workspace, file);
    const skill = name === 'SKILL.md';
    const source = skill ? path.posix.dirname(file) : file;
    if (skill && source === '.') throw new Error('请把 Skill 放入独立目录后再共享');
    const target = skill ? `${agent === 'codex' ? '.agents' : '.claude'}/skills/${path.posix.basename(source)}`
      : agent === 'codex' ? 'AGENTS.md' : 'CLAUDE.md';
    const original = resolveProjectPath(workspace.root, source);
    const record = { source, target, agent };
    if (target === source) return record;
    const dest = path.join(workspace.root, target);
    if (skill) resolveProjectPath(workspace.root, path.posix.dirname(target));
    const existing = workspace.links.find((link) => link.target === target);
    const stat = lstat(dest);
    if (existing?.source === source && stat?.isSymbolicLink()
      && path.resolve(path.dirname(dest), fs.readlinkSync(dest)) === original) return existing;
    if (stat || existing) throw new Error(`目标已有项目文件或挂载记录：${target}`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.symlinkSync(path.relative(path.dirname(dest), original), dest, skill ? 'dir' : 'file');
    try {
      workspace.links.push(record);
      this.save(values);
    } catch (error) {
      fs.unlinkSync(dest);
      throw error;
    }
    return record;
  }

  unlink(id: string, target: string): void {
    const values = this.load();
    const workspace = this.get(id, values);
    const record = workspace.links.find((link) => link.target === target);
    if (!record) throw new Error('找不到此项目挂载');
    const dest = path.join(workspace.root, relativePath(target));
    const parent = path.posix.dirname(target);
    if (parent !== '.') resolveProjectPath(workspace.root, parent);
    const stat = lstat(dest);
    if (stat && (!stat.isSymbolicLink()
      || path.resolve(path.dirname(dest), fs.readlinkSync(dest)) !== resolveProjectPath(workspace.root, record.source))) {
      throw new Error('目标在 Agent 侧已改变，请保留并核对当前文件');
    }
    if (stat) fs.unlinkSync(dest);
    workspace.links = workspace.links.filter((item) => item.target !== target);
    this.save(values);
  }

  private closePreview(id: string) {
    const preview = this.previews.get(id);
    if (!preview) return;
    this.previews.delete(id);
    clearTimeout(preview.expires);
    this.store.removeDirSafe(preview.stage);
  }

  close() {
    for (const id of this.previews.keys()) this.closePreview(id);
  }
}
