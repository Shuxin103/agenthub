import { parse as parseJsonc } from 'jsonc-parser';
import * as TOML from 'smol-toml';
import type {
  EnvVarSchema,
  GitHubMcpCandidateDto,
  GitHubMcpRepoInspectDto,
  GitHubMcpSearchRequest,
  GitHubMcpSearchResponse,
  GitHubRepoSearchItemDto,
} from '../shared/types';
import { parseGitHubUrl, sanitizeSlug } from './sources';

function githubHeaders(token?: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'AgentHub/1.0',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token?.trim()) {
    headers.Authorization = `Bearer ${token.trim()}`;
  }
  return headers;
}

async function fetchGitHubJson<T>(url: string, token?: string | null): Promise<T> {
  const res = await fetch(url, { headers: githubHeaders(token) });
  if (res.ok) return (await res.json()) as T;
  const remaining = res.headers.get('x-ratelimit-remaining');
  const resetEpoch = res.headers.get('x-ratelimit-reset');
  if (res.status === 401) {
    throw new Error('GitHub Token 无效或已过期，请在「系统设置」检查 GitHub Token');
  }
  if (res.status === 403 || res.status === 429) {
    if (remaining === '0' && resetEpoch) {
      const resetTime = new Date(Number(resetEpoch) * 1000).toLocaleTimeString();
      throw new Error(
        `GitHub API 已触发速率限制（将在 ${resetTime} 重置）。${
          token ? '请稍后重试。' : '在「系统设置」配置 GitHub Token 可提升搜索额度。'
        }`
      );
    }
    throw new Error(`GitHub API 访问受限 (${res.status})，建议稍后重试或配置 GitHub Token`);
  }
  const body = await res.text().catch(() => '');
  throw new Error(`GitHub API 请求失败 (${res.status})${body ? `: ${body.slice(0, 180)}` : ''}`);
}

async function fetchGitHubTextFile(
  owner: string,
  repo: string,
  branch: string,
  filePath: string,
  token?: string | null
): Promise<{ content: string; htmlUrl: string } | null> {
  const encodedPath = filePath.split('/').map(encodeURIComponent).join('/');
  const url = `https://api.github.com/repos/${owner}/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`;
  const res = await fetch(url, { headers: githubHeaders(token) });
  if (!res.ok) return null;
  const data = (await res.json()) as {
    content?: string;
    encoding?: string;
    html_url?: string;
  };
  const content =
    data.encoding === 'base64' && data.content
      ? Buffer.from(data.content.replace(/\n/g, ''), 'base64').toString('utf8')
      : data.content ?? '';
  return {
    content,
    htmlUrl: data.html_url || `https://github.com/${owner}/${repo}/blob/${branch}/${filePath}`,
  };
}

interface RawGitHubRepo {
  full_name: string;
  name: string;
  owner: { login: string };
  description?: string | null;
  stargazers_count?: number;
  default_branch?: string;
  updated_at?: string;
  html_url: string;
  topics?: string[];
}

function mapRepo(r: RawGitHubRepo): GitHubRepoSearchItemDto {
  return {
    owner: r.owner.login,
    repo: r.name,
    fullName: r.full_name,
    description: r.description ?? '',
    stars: r.stargazers_count ?? 0,
    defaultBranch: r.default_branch || 'main',
    updatedAt: r.updated_at || '',
    htmlUrl: r.html_url,
    topics: Array.isArray(r.topics) ? r.topics : [],
  };
}

function isPlaceholderValue(val: string): boolean {
  const v = val.trim();
  if (!v) return true;
  return (
    /^<.+>$/.test(v) ||
    /^\$\{.+\}$/.test(v) ||
    /your[_-]|replace[_-]|xxx|changeme|example/i.test(v)
  );
}

function inferLauncherPackage(
  command: string,
  args: string[]
): { sourceType: 'npm' | 'pypi' | 'local'; packageName?: string; canManagedInstall: boolean } {
  const cmd = command.trim().toLowerCase();
  if (cmd === 'npx' || cmd === 'npx.cmd') {
    const pkgArg = args.find((a) => !a.startsWith('-'));
    if (pkgArg) {
      const sep = pkgArg.lastIndexOf('@');
      const pkgName = sep > 0 ? pkgArg.slice(0, sep) : pkgArg;
      if (/^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/i.test(pkgName)) {
        return { sourceType: 'npm', packageName: pkgName, canManagedInstall: true };
      }
    }
  }
  if (cmd === 'uvx' || cmd === 'uvx.exe') {
    const fromIdx = args.indexOf('--from');
    const rawPkg =
      fromIdx >= 0 && args[fromIdx + 1]
        ? args[fromIdx + 1]
        : args.find((a) => !a.startsWith('-'));
    if (rawPkg) {
      const pkgName = rawPkg.split(/[@=<>!~]/)[0];
      if (/^[a-z0-9][a-z0-9._-]*$/i.test(pkgName)) {
        return { sourceType: 'pypi', packageName: pkgName, canManagedInstall: true };
      }
    }
  }
  return { sourceType: 'local', canManagedInstall: false };
}

/**
 * 从 README Markdown 中的 JSON/JSONC 代码块精准提取 mcpServers / servers / mcp 示例配置
 */
export function extractMcpCandidatesFromReadme(
  readmeContent: string,
  repoMeta: GitHubRepoSearchItemDto,
  installedSlugs: Set<string>
): GitHubMcpCandidateDto[] {
  const results: GitHubMcpCandidateDto[] = [];
  const seen = new Set<string>();
  const codeBlockRegex = /```(?:jsonc?|javascript|js)?\s*\n([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;

  while ((match = codeBlockRegex.exec(readmeContent)) !== null) {
    const block = match[1].trim();
    if (!block.startsWith('{') && !block.includes('mcpServers') && !block.includes('"servers"')) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = parseJsonc(block);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const obj = parsed as Record<string, unknown>;
    const serverContainer =
      (obj.mcpServers as Record<string, unknown> | undefined) ||
      (obj.servers as Record<string, unknown> | undefined) ||
      (obj.mcp as Record<string, unknown> | undefined);

    if (!serverContainer || typeof serverContainer !== 'object' || Array.isArray(serverContainer)) {
      continue;
    }

    for (const [rawKey, rawVal] of Object.entries(serverContainer)) {
      if (!rawVal || typeof rawVal !== 'object' || Array.isArray(rawVal)) continue;
      const entry = rawVal as Record<string, unknown>;
      const slug = sanitizeSlug(rawKey);
      if (!slug) continue;

      const remoteUrl =
        (typeof entry.url === 'string' && entry.url.trim()) ||
        (typeof entry.serverUrl === 'string' && entry.serverUrl.trim()) ||
        null;

      if (remoteUrl && /^https?:\/\//i.test(remoteUrl)) {
        const dedupeKey = `http:${slug}:${remoteUrl}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);

        const headers =
          entry.headers && typeof entry.headers === 'object' && !Array.isArray(entry.headers)
            ? Object.fromEntries(
                Object.entries(entry.headers as Record<string, unknown>).map(([k, v]) => [
                  k,
                  String(v ?? ''),
                ])
              )
            : undefined;

        results.push({
          id: `readme:${repoMeta.fullName}:${slug}:${results.length}`,
          slug,
          displayName: rawKey,
          description: repoMeta.description || `来自 ${repoMeta.fullName} README 的远程 MCP`,
          detectedFrom: 'readme',
          sourceType: 'local',
          canManagedInstall: false,
          transport: entry.type === 'sse' ? 'sse' : 'streamable_http',
          url: remoteUrl,
          headers,
          envSchema: [],
          alreadyInstalled: installedSlugs.has(slug),
        });
        continue;
      }

      let command = '';
      let args: string[] = [];
      if (Array.isArray(entry.command)) {
        command = String(entry.command[0] ?? '');
        args = entry.command.slice(1).map(String);
      } else if (typeof entry.command === 'string') {
        command = entry.command.trim();
        args = Array.isArray(entry.args) ? entry.args.map(String) : [];
      }
      if (!command) continue;

      const dedupeKey = `stdio:${slug}:${command}:${args.join(' ')}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      const rawEnv =
        (entry.env as Record<string, unknown> | undefined) ||
        (entry.environment as Record<string, unknown> | undefined) ||
        {};
      const envSchema: EnvVarSchema[] = [];
      const defaultEnv: Record<string, string> = {};
      if (rawEnv && typeof rawEnv === 'object' && !Array.isArray(rawEnv)) {
        for (const [k, v] of Object.entries(rawEnv)) {
          const valStr = String(v ?? '');
          const secret = /key|token|secret|pass|auth|credential|dsn|uri|url/i.test(k);
          envSchema.push({
            key: k,
            required: secret || isPlaceholderValue(valStr),
            secret,
            description: isPlaceholderValue(valStr) ? `示例占位符: ${valStr}` : undefined,
          });
          if (!secret && !isPlaceholderValue(valStr)) {
            defaultEnv[k] = valStr;
          }
        }
      }

      const inferred = inferLauncherPackage(command, args);
      results.push({
        id: `readme:${repoMeta.fullName}:${slug}:${results.length}`,
        slug,
        displayName: rawKey,
        description: repoMeta.description || `来自 ${repoMeta.fullName} README`,
        detectedFrom: 'readme',
        sourceType: inferred.sourceType,
        packageName: inferred.packageName,
        canManagedInstall: inferred.canManagedInstall,
        transport: 'stdio',
        command,
        args,
        envSchema,
        defaultEnv,
        alreadyInstalled: installedSlugs.has(slug),
      });
    }
  }

  return results;
}

/**
 * 搜索 GitHub 上的 MCP 仓库（支持按 MCP 关键字搜、按任意项目关键字搜，或直接粘贴 owner/repo 立即解析）
 */
export async function searchGitHubMcps(
  req: GitHubMcpSearchRequest,
  options: {
    githubToken?: string | null;
    installedSlugs: Set<string>;
  }
): Promise<GitHubMcpSearchResponse> {
  const rawQuery = req.query.trim();
  if (!rawQuery) {
    return { mode: req.mode, totalCount: 0, repos: [] };
  }

  const token = options.githubToken?.trim() || null;
  const perPage = Math.min(Math.max(req.perPage ?? 15, 5), 30);

  // 直接输入 owner/repo 或 GitHub URL -> 立即拉取并解析该仓库的 MCP 候选
  const direct = parseGitHubUrl(rawQuery);
  if (direct) {
    const inspected = await inspectGitHubMcpRepo(
      { owner: direct.owner, repo: direct.repo, branch: direct.branch },
      { githubToken: token, installedSlugs: options.installedSlugs }
    );
    return {
      mode: req.mode,
      totalCount: 1,
      directInspect: inspected,
      repos: [inspected.repo],
    };
  }

  const effectiveQuery =
    req.mode === 'mcp'
      ? `${rawQuery} (mcp OR "model-context-protocol" OR "mcp-server")`
      : rawQuery;
  const qs = new URLSearchParams({
    q: effectiveQuery,
    per_page: String(perPage),
  });
  const sort = req.sort ?? 'stars';
  if (sort !== 'best-match') {
    qs.set('sort', sort);
    qs.set('order', 'desc');
  }

  const data = await fetchGitHubJson<{
    total_count: number;
    items: RawGitHubRepo[];
  }>(`https://api.github.com/search/repositories?${qs.toString()}`, token);

  return {
    mode: req.mode,
    totalCount: data.total_count ?? 0,
    repos: (data.items ?? []).map(mapRepo),
  };
}

/**
 * 深度解析单个 GitHub MCP 仓库：
 * 1. 解析 README.md 中的 mcpServers / servers 示例配置（含环境变量 & 远程端点）
 * 2. 解析根目录 package.json / pyproject.toml
 * 3. 若为 Monorepo 且上述未发现包，扫描一层 src/ 或 packages/ 子包
 */
export async function inspectGitHubMcpRepo(
  req: { owner: string; repo: string; branch?: string },
  options: {
    githubToken?: string | null;
    installedSlugs: Set<string>;
  }
): Promise<GitHubMcpRepoInspectDto> {
  const token = options.githubToken?.trim() || null;
  const rawRepo = await fetchGitHubJson<RawGitHubRepo>(
    `https://api.github.com/repos/${req.owner}/${req.repo}`,
    token
  );
  const repo = mapRepo(rawRepo);
  const branch = req.branch?.trim() || repo.defaultBranch;

  const [readmeRes, pkgJsonRes, pyprojectRes] = await Promise.all([
    fetchGitHubTextFile(repo.owner, repo.repo, branch, 'README.md', token).then(
      (r) => r ?? fetchGitHubTextFile(repo.owner, repo.repo, branch, 'readme.md', token)
    ),
    fetchGitHubTextFile(repo.owner, repo.repo, branch, 'package.json', token),
    fetchGitHubTextFile(repo.owner, repo.repo, branch, 'pyproject.toml', token),
  ]);

  const readmeContent = readmeRes?.content ?? '';
  const readmeUrl = readmeRes?.htmlUrl ?? repo.htmlUrl;

  const candidates: GitHubMcpCandidateDto[] = [];
  const seenPackages = new Set<string>();

  // 1. README 中的 mcpServers 配置（最贴近真实安装姿势，含 env 和远程 URL）
  if (readmeContent) {
    for (const c of extractMcpCandidatesFromReadme(readmeContent, repo, options.installedSlugs)) {
      candidates.push(c);
      if (c.packageName) seenPackages.add(`${c.sourceType}:${c.packageName}`);
    }
  }

  // 2. 根目录 package.json
  if (pkgJsonRes?.content) {
    try {
      const pkg = JSON.parse(pkgJsonRes.content) as {
        name?: string;
        description?: string;
        bin?: string | Record<string, string>;
      };
      if (pkg.name && pkg.bin && !seenPackages.has(`npm:${pkg.name}`)) {
        const slug = sanitizeSlug(pkg.name.split('/').pop() || repo.repo);
        seenPackages.add(`npm:${pkg.name}`);
        candidates.push({
          id: `pkg:${repo.fullName}:${pkg.name}`,
          slug,
          displayName: pkg.name,
          description: pkg.description || repo.description,
          detectedFrom: 'package_json',
          sourceType: 'npm',
          packageName: pkg.name,
          canManagedInstall: true,
          transport: 'stdio',
          command: 'npx',
          args: ['-y', pkg.name],
          envSchema: [],
          alreadyInstalled: options.installedSlugs.has(slug),
        });
      }
    } catch {
      // ignore invalid package.json
    }
  }

  // 3. 根目录 pyproject.toml
  if (pyprojectRes?.content) {
    try {
      const parsed = TOML.parse(pyprojectRes.content) as {
        project?: { name?: string; description?: string; scripts?: Record<string, string> };
      };
      const projName = parsed.project?.name;
      if (projName && parsed.project?.scripts && !seenPackages.has(`pypi:${projName}`)) {
        const slug = sanitizeSlug(projName);
        seenPackages.add(`pypi:${projName}`);
        candidates.push({
          id: `pyproject:${repo.fullName}:${projName}`,
          slug,
          displayName: projName,
          description: parsed.project?.description || repo.description,
          detectedFrom: 'pyproject',
          sourceType: 'pypi',
          packageName: projName,
          canManagedInstall: true,
          transport: 'stdio',
          command: 'uvx',
          args: [projName],
          envSchema: [],
          alreadyInstalled: options.installedSlugs.has(slug),
        });
      }
    } catch {
      // ignore invalid pyproject.toml
    }
  }

  // 4. 若仍未发现任何候选，扫描仓库一层子目录（适配 modelcontextprotocol/servers 等 Monorepo）
  if (candidates.length === 0) {
    try {
      const tree = await fetchGitHubJson<{
        tree: Array<{ path: string; type: string }>;
      }>(
        `https://api.github.com/repos/${repo.owner}/${repo.repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
        token
      );
      const subManifests = (tree.tree ?? [])
        .filter(
          (n) =>
            n.type === 'blob' &&
            /^(?:src|packages|servers)\/[^/]+\/(?:package\.json|pyproject\.toml)$/i.test(n.path)
        )
        .slice(0, 12);

      const subResults = await Promise.all(
        subManifests.map(async (node) => {
          const file = await fetchGitHubTextFile(repo.owner, repo.repo, branch, node.path, token);
          if (!file) return null;
          if (node.path.endsWith('package.json')) {
            try {
              const pkg = JSON.parse(file.content) as {
                name?: string;
                description?: string;
                bin?: unknown;
              };
              if (!pkg.name || !pkg.bin) return null;
              const slug = sanitizeSlug(pkg.name.split('/').pop() || pathBase(node.path));
              return {
                id: `mono:${repo.fullName}:${pkg.name}`,
                slug,
                displayName: pkg.name,
                description: pkg.description || `来自 ${repo.fullName}/${node.path}`,
                detectedFrom: 'monorepo' as const,
                sourceType: 'npm' as const,
                packageName: pkg.name,
                canManagedInstall: true,
                transport: 'stdio' as const,
                command: 'npx',
                args: ['-y', pkg.name],
                envSchema: [],
                alreadyInstalled: options.installedSlugs.has(slug),
              };
            } catch {
              return null;
            }
          }
          try {
            const parsed = TOML.parse(file.content) as {
              project?: { name?: string; description?: string; scripts?: Record<string, string> };
            };
            const name = parsed.project?.name;
            if (!name || !parsed.project?.scripts) return null;
            const slug = sanitizeSlug(name);
            return {
              id: `mono:${repo.fullName}:${name}`,
              slug,
              displayName: name,
              description: parsed.project?.description || `来自 ${repo.fullName}/${node.path}`,
              detectedFrom: 'monorepo' as const,
              sourceType: 'pypi' as const,
              packageName: name,
              canManagedInstall: true,
              transport: 'stdio' as const,
              command: 'uvx',
              args: [name],
              envSchema: [],
              alreadyInstalled: options.installedSlugs.has(slug),
            };
          } catch {
            return null;
          }
        })
      );

      for (const item of subResults) {
        if (!item) continue;
        if (item.packageName && seenPackages.has(`${item.sourceType}:${item.packageName}`)) continue;
        if (item.packageName) seenPackages.add(`${item.sourceType}:${item.packageName}`);
        candidates.push(item);
      }
    } catch {
      // ignore tree fallback error
    }
  }

  return {
    repo,
    candidates,
    readmeContent,
    readmeUrl,
  };
}

function pathBase(p: string): string {
  const parts = p.split('/');
  return parts[parts.length - 2] || 'mcp';
}
