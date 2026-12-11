import { createHash, createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip, createGunzip } from 'node:zlib';
import type { SnapshotAsset, SnapshotManifest } from '../shared/types';

const MAGIC = Buffer.from('AGENTHUB1');
const HEADER_LENGTH = MAGIC.length + 16 + 12;
const TAG_LENGTH = 16;
const MAX_FILE = 64 * 1024 * 1024;
const CHUNK_BYTES = 8 * 1024 * 1024;
const MAX_RECORD = Math.ceil(MAX_FILE / 3) * 4 + 64 * 1024;
const IGNORED = new Set(['.git', 'node_modules', '.venv', '__pycache__', '.DS_Store']);
const KINDS = new Set(['skill', 'mcp', 'rule']);
const SOURCES = new Set(['github', 'git', 'local', 'imported', 'npm', 'pypi']);

type RecordEntry = { path: string; mode: number; file: string }
  | { path: string; mode: number; chunk: string; offset: number; size: number }
  | { path: string; plaintextHash: string; mode: number }
  | { path: string; link: string; deferred?: boolean }
  | { path: string; dir: true };

function keyFrom(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 32, { N: 65536, r: 8, p: 1, maxmem: 128 * 1024 * 1024 }, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

export function archiveName(asset: Pick<SnapshotAsset, 'kind' | 'slug'>): string {
  return `${asset.kind}/${asset.slug}`;
}

export function safeSegment(value: string): boolean {
  return Boolean(value && value !== '.' && value !== '..' && !/[\\/:\0]/.test(value));
}

function safeArchivePath(file: string): boolean {
  return typeof file === 'string' && file.split('/').every(safeSegment);
}

function inside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

async function* walk(
  root: string, archivePath: string, assetRoot?: string, full = archivePath.startsWith('library/')
): AsyncGenerator<RecordEntry> {
  const boundary = assetRoot ?? await fs.realpath(root);
  yield { path: archivePath, dir: true };
  for (const item of await fs.readdir(root, { withFileTypes: true })) {
    if (!full && IGNORED.has(item.name)) continue;
    if (!safeSegment(item.name)) throw new Error(`备份包含不支持的文件名：${item.name}`);
    const file = path.join(root, item.name);
    const name = `${archivePath}/${item.name}`;
    if (item.isDirectory()) yield* walk(file, name, boundary, full);
    else if (item.isSymbolicLink()) {
      const link = await fs.readlink(file);
      const resolved = await fs.realpath(file).catch(() => null);
      const deferred = path.isAbsolute(link) || !resolved || !inside(boundary, resolved);
      if (!full && deferred) throw new Error(`备份无法迁移指向 Skill 目录外的链接：${name}`);
      yield { path: name, link: link.split(path.sep).join('/'), ...(deferred ? { deferred: true } : {}) };
    } else if (item.isFile()) {
      const stat = await fs.stat(file);
      const mode = stat.mode & 0o777;
      if (stat.size > MAX_FILE) {
        let offset = 0;
        for await (const block of createReadStream(file, { highWaterMark: CHUNK_BYTES })) {
          const bytes = block as Buffer;
          yield { path: name, mode, chunk: bytes.toString('base64'), offset, size: stat.size };
          offset += bytes.length;
        }
        if (offset !== stat.size) throw new Error(`写入备份时文件大小变化：${name}`);
      } else yield { path: name, mode, file: (await fs.readFile(file)).toString('base64') };
      const latest = await fs.stat(file);
      if (latest.size !== stat.size || latest.mtimeMs !== stat.mtimeMs || latest.ino !== stat.ino) {
        throw new Error(`写入备份时文件发生变化：${name}`);
      }
    } else throw new Error(`备份包含不支持的文件类型：${name}`);
  }
}

const PUBLIC_SKILL_ROOT = 'library/store/skills/';
const TEXT_SKILL_FILE = /\.(?:md|mdx|txt|js|mjs|cjs|ts|tsx|py|sh|bash|zsh|css|html|sql)$/i;
const PRIVATE_NAME = /(^[.]|api.?key|secret|credent|password|passwd|private|cookie|auth|token|(^|[-_.])env([-_.]|$)|config|setting)/i;
const CREDENTIAL_TEXT = /-----BEGIN [^\n]*(?:PRIVATE KEY|CERTIFICATE)-----|(?:authorization|x-api-key|api[_ -]?token|api[_ -]?url|base[_ -]?url|endpoint|api[_ -]?key|access[_ -]?key|access[_ -]?token|client[_ -]?secret|password|secret|token)["']?\s*[:=]\s*[^\s]|\bBearer\s+[a-z0-9._+-]{8,}|\b(?:github_pat_|gh[pousr]_|sk-|AKIA|AIza)[a-z0-9_-]{12,}|https?:\/\/[^\s/@]+:[^\s/@]+@/i;

function canPublishSkill(name: string, bytes: Buffer): boolean {
  if (!name.startsWith(PUBLIC_SKILL_ROOT) || !TEXT_SKILL_FILE.test(name)
    || name.slice(PUBLIC_SKILL_ROOT.length).split('/').some((segment) => PRIVATE_NAME.test(segment))) return false;
  if (/(?:^|\/)(?:node_modules|vendor|dist|build)(?:\/|$)/i.test(name)) return false;
  if (bytes.length > 2 * 1024 * 1024 || bytes.includes(0)) return false;
  const decoded = bytes.toString('utf8');
  return Buffer.from(decoded).equals(bytes) && !CREDENTIAL_TEXT.test(decoded);
}

export async function writeSnapshot(
  file: string,
  password: string,
  manifest: SnapshotManifest,
  directories: ReadonlyMap<string, string>,
  plaintextSkills?: string
): Promise<number> {
  if (password.length < 12) throw new Error('备份口令至少需要 12 个字符');
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const header = Buffer.concat([MAGIC, salt, iv]);
  const cipher = createCipheriv('aes-256-gcm', await keyFrom(password, salt), iv);
  cipher.setAAD(header);
  let plaintextCount = 0;
  async function* entries(): AsyncGenerator<string> {
    yield JSON.stringify(manifest) + '\n';
    for (const [name, directory] of directories) {
      for await (const entry of walk(directory, name)) {
        if (plaintextSkills && 'file' in entry && entry.path.startsWith(PUBLIC_SKILL_ROOT)) {
          const bytes = Buffer.from(entry.file, 'base64');
          if (canPublishSkill(entry.path, bytes)) {
            const target = path.join(plaintextSkills, entry.path.slice(PUBLIC_SKILL_ROOT.length));
            await fs.mkdir(path.dirname(target), { recursive: true });
            await fs.writeFile(target, bytes, { flag: 'wx', mode: entry.mode });
            plaintextCount++;
            yield JSON.stringify({ path: entry.path, mode: entry.mode,
              plaintextHash: createHash('sha256').update(bytes).digest('hex') }) + '\n';
            continue;
          }
        }
        yield JSON.stringify(entry) + '\n';
      }
    }
  }
  await fs.writeFile(file, header, { mode: 0o600, flag: 'wx' });
  try {
    await pipeline(Readable.from(entries()), createGzip(), cipher, createWriteStream(file, { flags: 'a' }));
    await fs.appendFile(file, cipher.getAuthTag());
    return plaintextCount;
  } catch (error) {
    await fs.rm(file, { force: true });
    throw error;
  }
}

async function* readLines(file: string): AsyncGenerator<string> {
  const stream = createReadStream(file).pipe(createGunzip());
  let tail = '';
  stream.setEncoding('utf8');
  for await (const block of stream) {
    tail += block;
    let end: number;
    while ((end = tail.indexOf('\n')) >= 0) {
      if (end > MAX_RECORD) throw new Error('备份记录超过大小限制');
      yield tail.slice(0, end);
      tail = tail.slice(end + 1);
    }
    if (tail.length > MAX_RECORD) throw new Error('备份记录超过大小限制');
  }
  if (tail) throw new Error('备份数据未完整结束');
}

function validateManifest(entry: unknown): SnapshotManifest {
  const data = entry as SnapshotManifest;
  if (data?.format !== 1 || typeof data.createdAt !== 'string' || !Array.isArray(data.assets) || !Array.isArray(data.agents)) {
    throw new Error('无法识别 AgentHub 备份清单');
  }
  const names = new Set<string>();
  for (const asset of data.assets) {
    if (!KINDS.has(asset.kind) || typeof asset.slug !== 'string' || !/^[a-z0-9_.-]+$/.test(asset.slug)
      || !safeSegment(asset.slug) || !SOURCES.has(asset.sourceType) || typeof asset.version !== 'string'
      || typeof asset.displayName !== 'string' || typeof asset.description !== 'string'
      || !Array.isArray(asset.bindings) || asset.bindings.some((b) => typeof b.agentId !== 'string'
        || (b.directoryName !== undefined && (typeof b.directoryName !== 'string' || !safeSegment(b.directoryName))))
      || (asset.kind === 'mcp' && (!asset.mcp?.spec || typeof asset.mcp.spec.slug !== 'string'
        || !['stdio', 'sse', 'streamable_http'].includes(asset.mcp.spec.transport)
        || !Array.isArray(asset.mcp.spec.envSchema) || !asset.mcp.secrets))) {
      throw new Error('备份包含无效的资产记录');
    }
    if (data.library) {
      const folder = asset.kind === 'mcp' ? 'mcps' : asset.kind === 'skill' ? 'skills' : 'rules';
      const assigned = (location: string) => safeArchivePath(location)
        && location.split('/').length === 3 && location.startsWith(`${folder}/${asset.slug}/`);
      if (!asset.stored || !Array.isArray(asset.stored.history)
          || [asset.stored.current, ...asset.stored.history].some((version) => !version || !assigned(version.location)
            || typeof version.label !== 'string' || typeof version.installedAt !== 'string')) {
        throw new Error('备份包含无效的版本目录');
      }
    }
    const name = archiveName(asset);
    if (names.has(name)) throw new Error(`备份包含重复资产：${name}`);
    names.add(name);
  }
  const agents = new Set<string>();
  for (const agent of data.agents) {
    if (typeof agent.id !== 'string' || !safeSegment(agent.id) || agents.has(agent.id)
      || !['symlink', 'copy_sync'].includes(agent.linkMode)) throw new Error('备份包含无效的 Agent 记录');
    agents.add(agent.id);
  }
  return data;
}

export async function unpackSnapshot(file: string, password: string, stage: string, plaintextSkills?: string): Promise<SnapshotManifest> {
  const zipped = path.join(stage, 'decoded.gz');
  const contents = path.join(stage, 'assets');
  const input = await fs.open(file, 'r');
  let size: number;
  const header = Buffer.alloc(HEADER_LENGTH);
  const tag = Buffer.alloc(TAG_LENGTH);
  try {
    size = (await input.stat()).size;
    if (size <= HEADER_LENGTH + TAG_LENGTH) throw new Error('备份文件不完整');
    await input.read(header, 0, HEADER_LENGTH, 0);
    if (!header.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('请选择 AgentHub 加密备份文件');
    await input.read(tag, 0, TAG_LENGTH, size - TAG_LENGTH);
  } finally {
    await input.close();
  }
  const salt = header.subarray(MAGIC.length, MAGIC.length + 16);
  const iv = header.subarray(MAGIC.length + 16);
  const decipher = createDecipheriv('aes-256-gcm', await keyFrom(password, salt), iv);
  decipher.setAAD(header);
  decipher.setAuthTag(tag);
  try {
    await pipeline(createReadStream(file, { start: HEADER_LENGTH, end: size - TAG_LENGTH - 1 }),
      decipher, createWriteStream(zipped, { flags: 'wx', mode: 0o600 }));
  } catch (error) {
    await fs.rm(zipped, { force: true });
    const code = (error as NodeJS.ErrnoException).code;
    if (code && !code.startsWith('ERR_OSSL_') && !code.startsWith('ERR_CRYPTO_')) throw error;
    throw new Error('备份口令不正确，或文件已损坏');
  }

  const links: Array<{ location: string; link: string; root: string }> = [];
  const seen = new Set<string>();
  const deferredLinks: Array<{ path: string; target: string }> = [];
  let writing: { name: string; size: number; offset: number } | undefined;
  let manifest: SnapshotManifest | null = null;
  let directories: Set<string> | null = null;
  for await (const line of readLines(zipped)) {
    if (!manifest) {
      manifest = validateManifest(JSON.parse(line));
      directories = manifest.library
        ? new Set(['library/store', 'library/database'])
        : new Set(manifest.assets.filter((a) => a.kind !== 'mcp').map(archiveName));
      continue;
    }
    const entry = JSON.parse(line) as RecordEntry;
    if (!safeArchivePath(entry.path) || seen.has(entry.path) || (writing && entry.path !== writing.name)) {
      throw new Error('备份内包含不安全或重复的路径');
    }
    const prefix = entry.path.split('/').slice(0, 2).join('/');
    if (!directories!.has(prefix)) throw new Error('备份路径不匹配资产清单');
    const location = path.join(contents, entry.path);
    const root = path.join(contents, prefix);
    if ('chunk' in entry) {
      const bytes = Buffer.from(entry.chunk, 'base64');
      if (!writing) writing = { name: entry.path, size: entry.size, offset: 0 };
      if (!Number.isInteger(entry.size) || !Number.isInteger(entry.offset) || entry.size !== writing.size
          || entry.offset !== writing.offset || !bytes.length || bytes.length > CHUNK_BYTES
          || entry.offset + bytes.length > entry.size) throw new Error('备份文件分片不完整');
      await fs.writeFile(location, bytes, { mode: entry.mode & 0o777, flag: entry.offset ? 'a' : 'wx' });
      writing.offset += bytes.length;
      if (writing.offset === writing.size) {
        seen.add(entry.path);
        writing = undefined;
      }
      continue;
    }
    if (writing) throw new Error('备份文件分片不完整');
    seen.add(entry.path);
    if ('dir' in entry && entry.dir === true) await fs.mkdir(location, { recursive: true });
    else if ('link' in entry && typeof entry.link === 'string') {
      if (entry.deferred && manifest.library && prefix === 'library/store') {
        deferredLinks.push({ path: entry.path, target: entry.link });
        continue;
      }
      const target = path.resolve(path.dirname(location), entry.link);
      if (path.isAbsolute(entry.link) || /[\\:\0]/.test(entry.link) || !inside(root, target)) {
        throw new Error(`Skill 链接指向备份目录外：${entry.path}`);
      }
      links.push({ location, link: entry.link, root });
    } else if ('plaintextHash' in entry && /^[a-f0-9]{64}$/.test(entry.plaintextHash) && Number.isInteger(entry.mode)) {
      if (!plaintextSkills || !manifest.library || !entry.path.startsWith(PUBLIC_SKILL_ROOT)) throw new Error('备份缺少明文 Skill 目录');
      const source = path.join(plaintextSkills, entry.path.slice(PUBLIC_SKILL_ROOT.length));
      const info = await fs.lstat(source);
      if (!info.isFile() || info.size > 2 * 1024 * 1024 || !inside(await fs.realpath(plaintextSkills), await fs.realpath(source))) {
        throw new Error(`明文 Skill 文件无效：${entry.path}`);
      }
      const bytes = await fs.readFile(source);
      if (createHash('sha256').update(bytes).digest('hex') !== entry.plaintextHash) {
        throw new Error(`明文 Skill 文件校验失败：${entry.path}`);
      }
      await fs.writeFile(location, bytes, { mode: entry.mode & 0o777, flag: 'wx' });
    } else if ('file' in entry && typeof entry.file === 'string' && Number.isInteger(entry.mode)) {
      await fs.writeFile(location, Buffer.from(entry.file, 'base64'), { mode: entry.mode & 0o777, flag: 'wx' });
    } else throw new Error('备份包含无效的文件记录');
  }
  if (!manifest || writing) throw new Error('备份缺少资产清单或文件分片');
  if (manifest.library) {
    const database = path.join(contents, 'library', 'database', 'db.sqlite');
    const header = Buffer.alloc(16);
    const handle = await fs.open(database, 'r');
    try {
      await handle.read(header, 0, header.length, 0);
    } finally {
      await handle.close();
    }
    if (header.toString() !== 'SQLite format 3\0') throw new Error('备份中的 SQLite 数据库无效');
    if (deferredLinks.length) {
      await fs.writeFile(path.join(stage, 'external-links.json'), JSON.stringify(deferredLinks), { mode: 0o600 });
    }
  }
  for (const item of links) await fs.symlink(item.link, item.location);
  for (const item of links) {
    if (!inside(await fs.realpath(item.root), await fs.realpath(item.location))) {
      throw new Error('备份包含指向资产目录外的链接');
    }
  }
  await fs.rm(zipped);
  return manifest;
}
