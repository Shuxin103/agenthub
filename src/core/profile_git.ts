import { execFile } from 'node:child_process';
import { constants, createReadStream, createWriteStream, promises as fs } from 'node:fs';
import path from 'node:path';
import { finished, pipeline } from 'node:stream/promises';
import { once } from 'node:events';
import { promisify } from 'node:util';

const run = promisify(execFile);
const FOLDER = 'agenthub-profile';
const PUBLIC_FOLDER = 'skills';
const ATTRIBUTES = '** -text -filter -ident -working-tree-encoding\n';
const MARKER = 'AgentHub encrypted profile v1\n';
const PART_SIZE = 32 * 1024 * 1024;
const PART = /^part-\d{6}$/;

export interface ProfileRepository {
  url: string;
  branch: string;
}

export function normalizeRepository(repo: ProfileRepository): ProfileRepository {
  const raw = repo.url.trim();
  const shorthand = raw.match(/^([a-z0-9][a-z0-9-]*)\/([a-z0-9._-]+)$/i);
  const url = shorthand ? `https://github.com/${shorthand[1]}/${shorthand[2].replace(/\.git$/i, '')}.git` : raw;
  const branch = repo.branch.trim();
  if (!url || url.startsWith('-') || /[\n\r\0]/.test(url) || url.includes('::')) {
    throw new Error('请填写 HTTPS、SSH 或本地 Git 仓库路径');
  }
  if (/^[a-z]+:\/\//i.test(url)) {
    const parsed = new URL(url);
    if (!['https:', 'ssh:', 'file:'].includes(parsed.protocol) || parsed.password || parsed.search || parsed.hash
      || (parsed.protocol === 'https:' && parsed.username)) {
      throw new Error('请使用仓库地址和系统 Git 凭据，地址中不能包含访问令牌');
    }
  } else if (!path.isAbsolute(url) && !/^[^/@:\s]+@[^/:\s]+:.+$/.test(url)) {
    throw new Error('请填写 HTTPS、SSH 或本地 Git 仓库的绝对路径');
  }
  if (!branch || branch.startsWith('-') || branch.startsWith('refs/') || /\s/.test(branch)) {
    throw new Error('请填写 Git 分支名称');
  }
  return { url, branch };
}

function gitAuth(repo: ProfileRepository, token?: string | null): NodeJS.ProcessEnv {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  if (!token || !/^https:\/\/github\.com\//i.test(repo.url)) return env;
  const pair = Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64');
  const result: NodeJS.ProcessEnv = {
    ...env,
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${pair}`,
    GIT_CONFIG_KEY_1: 'http.https://github.com/.followRedirects',
    GIT_CONFIG_VALUE_1: 'false',
  };
  delete result.GIT_CURL_VERBOSE;
  delete result.GIT_TRACE_CURL;
  delete result.GIT_TRACE_PACKET;
  return result;
}

async function git(directory: string, args: string[], env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' }): Promise<string> {
  const result = await run('git', ['-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always',
    '-c', 'protocol.ssh.allow=always', '-c', 'protocol.file.allow=always',
    '-c', 'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'), ...args], {
    cwd: directory, timeout: 300_000, maxBuffer: 2 * 1024 * 1024,
    env,
  });
  return result.stdout.trim();
}

async function prepare(directory: string, repo: ProfileRepository, mustExist: boolean, token?: string | null): Promise<ProfileRepository> {
  const normalized = normalizeRepository(repo);
  const { url, branch } = normalized;
  const ref = `refs/heads/${branch}`;
  if (await git(directory, ['check-ref-format', '--branch', branch]) !== branch) throw new Error('无效的 Git 分支名称');
  const result = await git(directory, ['ls-remote', '--heads', '--', url, ref], gitAuth(normalized, token));
  if (mustExist && !result) throw new Error(`Git 仓库还没有 ${branch} 分支的备份`);
  await git(directory, ['init', '--initial-branch=' + branch]);
  if (result) {
    await git(directory, ['fetch', '--no-tags', '--depth=1', '--', url, ref], gitAuth(normalized, token));
    await git(directory, ['checkout', '-B', branch, 'FETCH_HEAD']);
  }
  return normalized;
}

async function readFolder(folder: string): Promise<string[]> {
  const folderStat = await fs.lstat(folder);
  if (!folderStat.isDirectory() || !(await fs.lstat(path.join(folder, 'format'))).isFile()
    || await fs.readFile(path.join(folder, 'format'), 'utf8') !== MARKER) {
    throw new Error('Git 仓库中存在同名目录，且该目录不是 AgentHub 备份');
  }
  const names = await fs.readdir(folder);
  if (names.includes(PUBLIC_FOLDER) && !(await fs.lstat(path.join(folder, PUBLIC_FOLDER))).isDirectory()) {
    throw new Error('Git 明文 Skills 目录无效');
  }
  if (names.includes('.gitattributes') && (!(await fs.lstat(path.join(folder, '.gitattributes'))).isFile()
      || (await fs.readFile(path.join(folder, '.gitattributes'), 'utf8')) !== ATTRIBUTES)) {
    throw new Error('备份目录包含非 AgentHub 管理的 Git 属性文件');
  }
  const entries = names.filter((name) => name !== 'format' && name !== PUBLIC_FOLDER && name !== '.gitattributes').sort();
  for (const [index, entry] of entries.entries()) {
    const stat = await fs.lstat(path.join(folder, entry));
    if (!PART.test(entry) || entry !== `part-${String(index).padStart(6, '0')}` || !stat.isFile()
        || stat.size <= 0 || stat.size > PART_SIZE || (index + 1 < entries.length && stat.size !== PART_SIZE)) {
      throw new Error('Git 备份分片不完整，或者目录中有其他文件');
    }
  }
  return entries;
}

export async function verifyRepository(stage: string, repo: ProfileRepository, token?: string | null): Promise<void> {
  const target = normalizeRepository(repo);
  await git(stage, ['check-ref-format', '--branch', target.branch]);
  await git(stage, ['ls-remote', '--heads', '--', target.url], gitAuth(target, token));
}

export async function publishSnapshot(stage: string, file: string, repo: ProfileRepository, token?: string | null, plaintextSkills?: string): Promise<string> {
  const normalized = await prepare(stage, repo, false, token);
  const { url, branch } = normalized;
  const folder = path.join(stage, FOLDER);
  try {
    await fs.access(folder, constants.F_OK);
    await readFolder(folder);
    await fs.rm(folder, { recursive: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  await fs.mkdir(folder);
  await fs.writeFile(path.join(folder, 'format'), MARKER);
  if (plaintextSkills) await fs.writeFile(path.join(folder, '.gitattributes'), ATTRIBUTES);
  const { size } = await fs.stat(file);
  for (let start = 0, index = 0; start < size; start += PART_SIZE, index++) {
    const name = `part-${String(index).padStart(6, '0')}`;
    await pipeline(createReadStream(file, { start, end: Math.min(size, start + PART_SIZE) - 1 }),
      createWriteStream(path.join(folder, name), { flags: 'wx' }));
  }
  if (plaintextSkills) await fs.cp(plaintextSkills, path.join(folder, PUBLIC_FOLDER), { recursive: true });
  await git(stage, ['add', '-f', '--', FOLDER]);
  const author = await git(stage, ['var', 'GIT_AUTHOR_IDENT']).catch(() => '');
  const committer = await git(stage, ['var', 'GIT_COMMITTER_IDENT']).catch(() => '');
  const identity = author && committer ? [] : ['-c', 'user.name=AgentHub', '-c', 'user.email=agenthub@users.noreply.github.com'];
  await git(stage, [...identity, 'commit', '-m', 'Backup AgentHub profile', '--', FOLDER]);
  await git(stage, ['push', '--', url, `HEAD:refs/heads/${branch}`], gitAuth(normalized, token));
  return git(stage, ['rev-parse', 'HEAD']);
}

export async function downloadSnapshot(stage: string, file: string, repo: ProfileRepository, token?: string | null, plaintextTarget?: string): Promise<void> {
  await prepare(stage, repo, true, token);
  const folder = path.join(stage, FOLDER);
  const parts = await readFolder(folder);
  if (!parts.length) throw new Error('Git 仓库中没有备份分片');
  const publicFromGit = path.join(folder, PUBLIC_FOLDER);
  if (plaintextTarget && await fs.stat(publicFromGit).catch(() => null)) {
    await fs.cp(publicFromGit, plaintextTarget, { recursive: true, verbatimSymlinks: true });
  }
  const output = createWriteStream(file, { flags: 'wx', mode: 0o600 });
  const completion = finished(output);
  // Attach a rejection handler while streaming to avoid unhandled errors before completion is awaited.
  void completion.catch(() => undefined);
  try {
    for (const part of parts) {
      for await (const chunk of createReadStream(path.join(folder, part))) {
        if (output.destroyed) await completion;
        if (!output.write(chunk)) await once(output, 'drain');
      }
    }
    output.end();
    await completion;
  } catch (error) {
    output.destroy();
    throw error;
  }
}
