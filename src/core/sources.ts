import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { createTwoFilesPatch } from 'diff';
import type { SourceType, UpdateDiffDto } from '../shared/types';
import { findSkillMd } from './skill_validator';

const execFileAsync = promisify(execFile);

export interface ParsedGitHubSource {
  owner: string;
  repo: string;
  branch?: string;
  subpath?: string;
  cloneUrl: string;
}

export interface RemoteVersionInfo {
  versionLabel: string;
  commitSha: string | null;
  message: string | null;
  etag: string | null;
  notModified: boolean;
}

export interface FetchSourceResult {
  fetchedDir: string;
  versionLabel: string;
  commitSha: string | null;
  resolvedRef: string | null;
}

/**
 * 智能解析 GitHub URL：
 * 支持：
 * - https://github.com/owner/repo
 * - https://github.com/owner/repo/tree/main/skills/my-skill
 * - owner/repo
 * - owner/repo/skills/my-skill
 */
export function parseGitHubUrl(raw: string): ParsedGitHubSource | null {
  const trimmed = raw.trim().replace(/\/+$/, '');
  const skillFile = trimmed.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/i);
  if (skillFile && /^SKILL\.md$/i.test(skillFile[4].split('/').at(-1) ?? '')) {
    const [, owner, repo, branch, file] = skillFile;
    return { owner, repo, branch, subpath: file.split('/').slice(0, -1).join('/') || undefined,
      cloneUrl: `https://github.com/${owner}/${repo}.git` };
  }
  const fullTree = trimmed.match(
    /^https?:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/tree\/([^/]+)(?:\/(.+))?$/i
  );
  if (fullTree) {
    const [, owner, repo, branch, subpath] = fullTree;
    return {
      owner,
      repo,
      branch,
      subpath: subpath?.replace(/^\/+|\/+$/g, ''),
      cloneUrl: `https://github.com/${owner}/${repo}.git`,
    };
  }

  const repoOnly = trimmed.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?$/i);
  if (repoOnly) {
    const [, owner, repo] = repoOnly;
    return {
      owner,
      repo,
      cloneUrl: `https://github.com/${owner}/${repo}.git`,
    };
  }

  const shortForm = trimmed.match(/^([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+)(?:\/(.+))?$/);
  if (shortForm && !trimmed.startsWith('.') && !trimmed.startsWith('/')) {
    const [, owner, repo, subpath] = shortForm;
    return {
      owner,
      repo,
      subpath: subpath?.replace(/^\/+|\/+$/g, ''),
      cloneUrl: `https://github.com/${owner}/${repo}.git`,
    };
  }

  return null;
}

export function deriveSlugFromSource(sourceUrl: string, subpath?: string): string {
  if (subpath) {
    const seg = subpath.split('/').filter(Boolean).pop();
    if (seg) return sanitizeSlug(seg);
  }
  const gh = parseGitHubUrl(sourceUrl);
  if (gh) {
    if (gh.subpath) {
      const seg = gh.subpath.split('/').filter(Boolean).pop();
      if (seg) return sanitizeSlug(seg);
    }
    return sanitizeSlug(gh.repo);
  }
  const base = path.basename(sourceUrl.replace(/\.git$/i, ''));
  return sanitizeSlug(base || 'unnamed-asset');
}

export function sanitizeSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'asset';
}

/**
 * 批量更新预检：一次获取 GitHub 仓库分支最新 HEAD Commit SHA，用于跳过未变动的同仓多个子 Skill
 */
export async function fetchGitHubRepoHeadSha(params: {
  owner: string;
  repo: string;
  branch?: string;
  githubToken?: string | null;
}): Promise<{ commitSha: string; message: string | null } | null> {
  const qs = new URLSearchParams({ per_page: '1' });
  if (params.branch) qs.set('sha', params.branch);
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'AgentHub/1.0',
  };
  if (params.githubToken) headers.Authorization = `Bearer ${params.githubToken}`;
  try {
    const res = await fetch(
      `https://api.github.com/repos/${params.owner}/${params.repo}/commits?${qs.toString()}`,
      { headers }
    );
    if (!res.ok) return null;
    const commits = (await res.json()) as Array<{ sha?: string; commit?: { message?: string } }>;
    const top = Array.isArray(commits) ? commits[0] : null;
    if (!top?.sha) return null;
    return {
      commitSha: top.sha,
      message: top.commit?.message?.split('\n')[0] ?? null,
    };
  } catch {
    return null;
  }
}

/**
 * 检查远端最新版本（轻量无 clone）
 */
export async function checkRemoteLatestVersion(params: {
  sourceType: SourceType;
  sourceUrl: string | null;
  sourceRef: string | null;
  sourceSubpath: string | null;
  etag: string | null;
  githubToken?: string | null;
  installedCommit?: string | null;
}): Promise<RemoteVersionInfo | null> {
  const { sourceType, sourceUrl, sourceRef, sourceSubpath, etag, githubToken, installedCommit } = params;
  if (!sourceUrl || sourceType === 'local' || sourceType === 'imported') {
    return null;
  }

  if (sourceType === 'github') {
    const parsed = parseGitHubUrl(sourceUrl);
    if (parsed) {
      const branch = sourceRef || parsed.branch;
      const subpath = sourceSubpath || parsed.subpath;
      const qs = new URLSearchParams({ per_page: '1' });
      if (branch) qs.set('sha', branch);
      if (subpath) qs.set('path', subpath);

      const headers: Record<string, string> = {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'AgentHub/1.0',
      };
      if (githubToken) headers.Authorization = `Bearer ${githubToken}`;
      if (etag) headers['If-None-Match'] = etag;

      const apiUrl = `https://api.github.com/repos/${parsed.owner}/${parsed.repo}/commits?${qs.toString()}`;
      const res = await fetch(apiUrl, { headers });
      if (res.status === 304) {
        return {
          versionLabel: '',
          commitSha: null,
          message: null,
          etag,
          notModified: true,
        };
      }
      if (!res.ok) {
        // GitHub API 限流时自动回退 git ls-remote
        if (res.status === 403 || res.status === 429) {
          return checkGitLsRemote(parsed.cloneUrl, branch);
        }
        throw new Error(`GitHub API ${res.status}: ${await res.text()}`);
      }
      const commits = (await res.json()) as Array<{
        sha: string;
        commit?: { message?: string };
      }>;
      if (!Array.isArray(commits) || commits.length === 0) {
        throw new Error('未在指定仓库或子路径中找到提交记录');
      }
      const latest = commits[0];
      if (subpath && installedCommit && installedCommit !== latest.sha) {
        const installedQuery = new URLSearchParams({ per_page: '1', sha: installedCommit, path: subpath });
        const installedHeaders = { ...headers };
        delete installedHeaders['If-None-Match'];
        const old = await fetch(`https://api.github.com/repos/${parsed.owner}/${parsed.repo}/commits?${installedQuery}`,
          { headers: installedHeaders });
        if (old.ok) {
          const previous = (await old.json()) as Array<{ sha: string }>;
          if (previous[0]?.sha === latest.sha) {
            return {
              versionLabel: installedCommit.slice(0, 7), commitSha: installedCommit,
              message: null, etag: res.headers.get('etag'), notModified: false,
            };
          }
        }
      }
      const shortSha = latest.sha.slice(0, 7);
      const firstLine = (latest.commit?.message ?? '').split('\n')[0] || '';
      return {
        versionLabel: shortSha,
        commitSha: latest.sha,
        message: firstLine,
        etag: res.headers.get('etag'),
        notModified: false,
      };
    }
  }

  if (sourceType === 'git') {
    return checkGitLsRemote(sourceUrl, sourceRef ?? undefined);
  }

  if (sourceType === 'npm') {
    const encoded = encodeURIComponent(sourceUrl);
    const res = await fetch(`https://registry.npmjs.org/${encoded}/latest`);
    if (!res.ok) throw new Error(`npm registry ${res.status}`);
    const data = (await res.json()) as { version: string; description?: string };
    return {
      versionLabel: data.version,
      commitSha: null,
      message: data.description ?? null,
      etag: res.headers.get('etag'),
      notModified: false,
    };
  }

  if (sourceType === 'pypi') {
    const res = await fetch(`https://pypi.org/pypi/${encodeURIComponent(sourceUrl)}/json`, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`PyPI ${res.status}`);
    const data = (await res.json()) as { info?: { version?: string; summary?: string } };
    const ver = data.info?.version ?? '';
    return {
      versionLabel: ver,
      commitSha: null,
      message: data.info?.summary ?? null,
      etag: res.headers.get('etag'),
      notModified: false,
    };
  }

  return null;
}

async function checkGitLsRemote(repoUrl: string, branch?: string): Promise<RemoteVersionInfo> {
  const refArg = branch ? `refs/heads/${branch}` : 'HEAD';
  const { stdout } = await execFileAsync('git', ['ls-remote', '--', repoUrl, refArg], {
    timeout: 20_000,
  });
  const firstLine = stdout.trim().split('\n')[0];
  if (!firstLine) {
    throw new Error(`git ls-remote 未解析到 ${refArg}`);
  }
  const sha = firstLine.split(/\s+/)[0];
  return {
    versionLabel: sha.slice(0, 7),
    commitSha: sha,
    message: null,
    etag: null,
    notModified: false,
  };
}

/**
 * 将远端/本地源拉取到 stagingDir，返回真正包含 Skill 内容的目录与版本元数据
 */
function verifyPayloadLinks(root: string): void {
  const visit = (directory: string) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isSymbolicLink()) {
        const target = fs.readlinkSync(file);
        let resolved: string;
        try {
          resolved = fs.realpathSync(file);
        } catch {
          throw new Error(`Skill 包内存在无法解析的链接：${path.relative(root, file)}`);
        }
        if (path.isAbsolute(target) || !resolved.startsWith(fs.realpathSync(root) + path.sep)) {
          throw new Error(`Skill 链接需要指向包内的相对路径：${path.relative(root, file)}`);
        }
      }
    }
  };
  visit(root);
}

export interface BatchRepoCloneEntry {
  repoDir: string;
  commitSha: string;
  resolvedRef: string | null;
}

export interface BatchRepoCloneCache {
  cacheRoot: string;
  repos: Map<string, BatchRepoCloneEntry>;
}

export async function fetchSourceIntoStaging(params: {
  sourceType: 'github' | 'git' | 'local';
  sourceUrl: string;
  sourceRef?: string;
  sourceSubpath?: string;
  stagingDir: string;
  skipLinkValidation?: boolean;
  repoCloneCache?: BatchRepoCloneCache;
}): Promise<FetchSourceResult> {
  const { sourceType, sourceUrl, stagingDir } = params;

  if (sourceType === 'local') {
    const abs = path.resolve(sourceUrl);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
      throw new Error(`本地目录不存在: ${abs}`);
    }
    const target = path.join(stagingDir, 'payload');
    fs.cpSync(fs.realpathSync(abs), target, { recursive: true, verbatimSymlinks: true });
    verifyPayloadLinks(target);
    return {
      fetchedDir: target,
      versionLabel: `local-${new Date().toISOString().slice(0, 10)}`,
      commitSha: null,
      resolvedRef: null,
    };
  }

  let cloneUrl = sourceUrl;
  let branch = params.sourceRef;
  let subpath = params.sourceSubpath;

  if (sourceType === 'github') {
    const parsed = parseGitHubUrl(sourceUrl);
    if (parsed) {
      cloneUrl = parsed.cloneUrl;
      branch = branch || parsed.branch;
      subpath = subpath || parsed.subpath;
    }
  }

  const cacheKey =
    sourceType === 'github'
      ? `${cloneUrl.trim().toLowerCase()}@@${(branch ?? '').trim()}`
      : `${cloneUrl.trim()}@@${(branch ?? '').trim()}`;

  const cached = params.repoCloneCache?.repos.get(cacheKey);
  let repoDir: string;
  let commitSha: string;
  let resolvedRef: string | null;

  if (cached && fs.existsSync(cached.repoDir)) {
    repoDir = cached.repoDir;
    commitSha = cached.commitSha;
    resolvedRef = cached.resolvedRef;
  } else {
    repoDir = params.repoCloneCache
      ? path.join(
          params.repoCloneCache.cacheRoot,
          `repo-${params.repoCloneCache.repos.size + 1}-${Date.now().toString(36)}`
        )
      : path.join(stagingDir, 'repo');

    const cloneArgs = ['clone', '--depth', '1'];
    if (branch) {
      cloneArgs.push('--branch', branch);
    }
    cloneArgs.push('--', cloneUrl, repoDir);

    try {
      await execFileAsync('git', cloneArgs, { timeout: 120_000 });

      // 获取精确 commit SHA 与当前分支名
      const shaOut = await execFileAsync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { timeout: 10_000 });
      commitSha = shaOut.stdout.trim();
      resolvedRef = branch ?? null;
      if (!resolvedRef) {
        try {
          const refOut = await execFileAsync(
            'git',
            ['-C', repoDir, 'rev-parse', '--abbrev-ref', 'HEAD'],
            { timeout: 10_000 }
          );
          resolvedRef = refOut.stdout.trim();
        } catch {
          resolvedRef = null;
        }
      }
    } catch (error) {
      if (params.repoCloneCache && fs.existsSync(repoDir)) {
        fs.rmSync(repoDir, { recursive: true, force: true });
      }
      throw error;
    }

    if (params.repoCloneCache) {
      params.repoCloneCache.repos.set(cacheKey, { repoDir, commitSha, resolvedRef });
    }
  }

  const srcPayload = subpath ? path.resolve(repoDir, subpath) : repoDir;
  const relative = path.relative(repoDir, srcPayload);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('Skill 子目录须位于仓库中');
  }
  if (!fs.existsSync(srcPayload) || !fs.statSync(srcPayload).isDirectory()) {
    throw new Error(`仓库中未找到指定子路径: ${subpath}`);
  }

  const realPayload = fs.realpathSync(srcPayload);
  if (realPayload !== fs.realpathSync(repoDir) && !realPayload.startsWith(fs.realpathSync(repoDir) + path.sep)) {
    throw new Error('Skill 子目录链接指向仓库外');
  }
  const cleanPayload = path.join(stagingDir, 'payload');
  fs.cpSync(realPayload, cleanPayload, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (src) => path.basename(src) !== '.git',
  });

  if (!params.skipLinkValidation) verifyPayloadLinks(cleanPayload);
  return {
    fetchedDir: cleanPayload,
    versionLabel: commitSha.slice(0, 7),
    commitSha,
    resolvedRef,
  };
}

/**
 * 生成更新 Diff 预览（拉取新版到临时目录并与当前目录比对文件差异和 SKILL.md diff）
 */
export async function buildUpdateDiffPreview(params: {
  assetId: string;
  slug: string;
  sourceType: 'github' | 'git';
  sourceUrl: string;
  sourceRef?: string | null;
  sourceSubpath?: string | null;
  currentDir: string;
  fromVersion: string;
  toVersion: string;
  stagingDir: string;
  githubToken?: string | null;
}): Promise<UpdateDiffDto> {
  const commits: UpdateDiffDto['commits'] = [];

  if (params.sourceType === 'github') {
    const parsed = parseGitHubUrl(params.sourceUrl);
    if (parsed) {
      try {
        const qs = new URLSearchParams({ per_page: '10' });
        if (params.sourceRef || parsed.branch) qs.set('sha', (params.sourceRef || parsed.branch)!);
        if (params.sourceSubpath || parsed.subpath) {
          qs.set('path', (params.sourceSubpath || parsed.subpath)!);
        }
        const headers: Record<string, string> = {
          Accept: 'application/vnd.github+json',
          'User-Agent': 'AgentHub/1.0',
        };
        if (params.githubToken) headers.Authorization = `Bearer ${params.githubToken}`;
        const res = await fetch(
          `https://api.github.com/repos/${parsed.owner}/${parsed.repo}/commits?${qs.toString()}`,
          { headers }
        );
        if (res.ok) {
          const items = (await res.json()) as Array<{
            sha: string;
            commit?: { message?: string; author?: { name?: string; date?: string } };
          }>;
          for (const item of items) {
            if (item.sha.startsWith(params.fromVersion)) break;
            commits.push({
              sha: item.sha.slice(0, 7),
              message: (item.commit?.message ?? '').split('\n')[0] || '',
              author: item.commit?.author?.name,
              date: item.commit?.author?.date,
            });
          }
        }
      } catch {
        // ignore commit log errors
      }
    }
  }

  const fetched = await fetchSourceIntoStaging({
    sourceType: params.sourceType,
    sourceUrl: params.sourceUrl,
    sourceRef: params.sourceRef ?? undefined,
    sourceSubpath: params.sourceSubpath ?? undefined,
    stagingDir: params.stagingDir,
  });

  const oldFiles = listFilesRelative(params.currentDir);
  const newFiles = listFilesRelative(fetched.fetchedDir);
  const allKeys = new Set([...oldFiles.keys(), ...newFiles.keys()]);
  const changedFiles: string[] = [];

  for (const key of Array.from(allKeys).sort()) {
    const a = oldFiles.get(key);
    const b = newFiles.get(key);
    if (a === undefined) changedFiles.push(`+ ${key}`);
    else if (b === undefined) changedFiles.push(`- ${key}`);
    else if (a !== b) changedFiles.push(`M ${key}`);
  }

  let skillMdDiff: string | undefined;
  const oldMd = findSkillMd(params.currentDir);
  const newMd = findSkillMd(fetched.fetchedDir);
  if (oldMd || newMd) {
    const oldText = oldMd ? fs.readFileSync(oldMd, 'utf8') : '';
    const newText = newMd ? fs.readFileSync(newMd, 'utf8') : '';
    if (oldText !== newText) {
      skillMdDiff = createTwoFilesPatch(
        `SKILL.md (${params.fromVersion})`,
        `SKILL.md (${fetched.versionLabel})`,
        oldText,
        newText
      );
    }
  }

  return {
    assetId: params.assetId,
    slug: params.slug,
    fromVersion: params.fromVersion,
    toVersion: fetched.versionLabel || params.toVersion,
    commits,
    changedFiles,
    skillMdDiff,
  };
}

function listFilesRelative(root: string): Map<string, string> {
  const map = new Map<string, string>();
  if (!fs.existsSync(root)) return map;
  const walk = (cur: string, rel: string) => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '.venv') continue;
      const full = path.join(cur, entry.name);
      const r = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, r);
      else if (entry.isFile()) {
        map.set(r, fs.readFileSync(full, 'utf8'));
      }
    }
  };
  walk(root, '');
  return map;
}
