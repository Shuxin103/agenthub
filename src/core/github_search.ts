import matter from 'gray-matter';
import type {
  GitHubDiscoveredSkillDto,
  GitHubRepoSearchItemDto,
  GitHubSkillPreviewDto,
  GitHubSkillSearchRequest,
  GitHubSkillSearchResponse,
} from '../shared/types';
import { deriveSlugFromSource, parseGitHubUrl } from './sources';

const SKILL_MD_REGEX = /(?:^|\/)skill\.md$/i;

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
  if (res.ok) {
    return (await res.json()) as T;
  }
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
          token ? '请稍后重试。' : '在「系统设置」配置 GitHub Token 可大幅提升搜索额度。'
        }`
      );
    }
    throw new Error(
      `GitHub API 访问受限 (${res.status})。${
        token ? '请稍后重试。' : '建议在「系统设置」填写 GitHub Token。'
      }`
    );
  }
  const body = await res.text().catch(() => '');
  throw new Error(`GitHub API 请求失败 (${res.status})${body ? `: ${body.slice(0, 180)}` : ''}`);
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

function buildSkillDto(params: {
  owner: string;
  repo: string;
  branch: string;
  skillMdPath: string;
  description?: string;
  stars?: number;
  updatedAt?: string;
  installedSlugs: Set<string>;
}): GitHubDiscoveredSkillDto {
  const normalizedPath = params.skillMdPath.replace(/^\/+/, '');
  const lastSlash = normalizedPath.lastIndexOf('/');
  const subpath = lastSlash >= 0 ? normalizedPath.slice(0, lastSlash) : '';
  const repoUrl = `https://github.com/${params.owner}/${params.repo}`;
  const treeUrl = subpath
    ? `${repoUrl}/tree/${params.branch}/${subpath}`
    : repoUrl;
  const htmlUrl = `${repoUrl}/blob/${params.branch}/${normalizedPath}`;
  const slug = deriveSlugFromSource(repoUrl, subpath || undefined);

  return {
    id: `${params.owner}/${params.repo}:${params.branch}:${subpath || '.'}`,
    owner: params.owner,
    repo: params.repo,
    fullName: `${params.owner}/${params.repo}`,
    branch: params.branch,
    subpath,
    slug,
    skillMdPath: normalizedPath,
    repoUrl,
    treeUrl,
    htmlUrl,
    description: params.description,
    stars: params.stars,
    updatedAt: params.updatedAt,
    alreadyInstalled: params.installedSlugs.has(slug),
  };
}

/**
 * 搜索 GitHub 上的 Skills（支持按 Skill 关键字搜 SKILL.md，或按项目/仓库关键字搜）
 */
export async function searchGitHubSkills(
  req: GitHubSkillSearchRequest,
  options: {
    githubToken?: string | null;
    installedSlugs: Set<string>;
  }
): Promise<GitHubSkillSearchResponse> {
  const rawQuery = req.query.trim();
  if (!rawQuery) {
    return {
      mode: req.mode,
      effectiveMode: req.mode,
      totalCount: 0,
      needsTokenForCodeSearch: false,
      skills: [],
      repos: [],
    };
  }

  const perPage = Math.min(Math.max(req.perPage ?? 20, 5), 30);
  const token = options.githubToken?.trim() || null;

  // 快捷识别：如果用户直接输入了具体仓库地址（https://github.com/owner/repo 或 owner/repo），直接定位该仓库并展开全部 Skills
  const directRepo = parseGitHubUrl(rawQuery);
  if (directRepo) {
    const repoMeta = await fetchGitHubJson<RawGitHubRepo>(
      `https://api.github.com/repos/${directRepo.owner}/${directRepo.repo}`,
      token
    );
    const repoDto = mapRepo(repoMeta);
    const branch = directRepo.branch || repoDto.defaultBranch;
    const discovered = await discoverGitHubRepoSkills(
      { owner: repoDto.owner, repo: repoDto.repo, branch },
      { githubToken: token, installedSlugs: options.installedSlugs, repoMeta: repoDto }
    );
    const filtered = directRepo.subpath
      ? discovered.filter(
          (s) => s.subpath === directRepo.subpath || s.subpath.startsWith(`${directRepo.subpath}/`)
        )
      : discovered;
    return {
      mode: req.mode,
      effectiveMode: 'skill',
      totalCount: filtered.length,
      needsTokenForCodeSearch: false,
      skills: filtered,
      repos: [repoDto],
    };
  }

  // 模式 1：按 Skill 关键字精准搜全站 SKILL.md（需要 GitHub Token）
  if (req.mode === 'skill') {
    if (token) {
      const codeQuery = `${rawQuery} filename:SKILL.md`;
      const data = await fetchGitHubJson<{
        total_count: number;
        items: Array<{
          path: string;
          repository: RawGitHubRepo;
        }>;
      }>(
        `https://api.github.com/search/code?q=${encodeURIComponent(codeQuery)}&per_page=${perPage}`,
        token
      );

      const seen = new Set<string>();
      const skills: GitHubDiscoveredSkillDto[] = [];
      for (const item of data.items ?? []) {
        if (!SKILL_MD_REGEX.test(item.path)) continue;
        const r = item.repository;
        const branch = r.default_branch || 'main';
        const dto = buildSkillDto({
          owner: r.owner.login,
          repo: r.name,
          branch,
          skillMdPath: item.path,
          description: r.description ?? '',
          stars: r.stargazers_count,
          updatedAt: r.updated_at,
          installedSlugs: options.installedSlugs,
        });
        if (seen.has(dto.id)) continue;
        seen.add(dto.id);
        skills.push(dto);
      }

      return {
        mode: 'skill',
        effectiveMode: 'skill',
        totalCount: data.total_count ?? skills.length,
        needsTokenForCodeSearch: false,
        skills,
        repos: [],
      };
    }

    // 未配置 GitHub Token：GitHub Code Search 强制鉴权，自动降级为技能相关仓库搜索并给出清晰引导
    const repoResult = await searchGitHubRepos(rawQuery, {
      sort: req.sort ?? 'stars',
      onlySkillRepos: true,
      perPage,
      token: null,
    });
    return {
      mode: 'skill',
      effectiveMode: 'repo',
      totalCount: repoResult.totalCount,
      needsTokenForCodeSearch: true,
      fallbackNotice:
        'GitHub 全站 SKILL.md 代码级搜索需要 GitHub Token，当前已自动为你展示相关 Skills 仓库（点开仓库可扫描其中全部 Skills）。在「系统设置」填入 GitHub Token 后即可解锁按 Skill 关键字精准直搜。',
      skills: [],
      repos: repoResult.repos,
    };
  }

  // 模式 2：按项目 / 仓库关键字搜索
  const repoResult = await searchGitHubRepos(rawQuery, {
    sort: req.sort ?? 'stars',
    onlySkillRepos: req.onlySkillRepos ?? true,
    perPage,
    token,
  });
  return {
    mode: 'repo',
    effectiveMode: 'repo',
    totalCount: repoResult.totalCount,
    needsTokenForCodeSearch: false,
    skills: [],
    repos: repoResult.repos,
  };
}

async function searchGitHubRepos(
  query: string,
  options: {
    sort: 'stars' | 'updated' | 'best-match';
    onlySkillRepos: boolean;
    perPage: number;
    token: string | null;
  }
): Promise<{ totalCount: number; repos: GitHubRepoSearchItemDto[] }> {
  const effectiveQuery = options.onlySkillRepos
    ? `${query} (skill OR skills OR claude OR codex OR agent)`
    : query;
  const qs = new URLSearchParams({
    q: effectiveQuery,
    per_page: String(options.perPage),
  });
  if (options.sort !== 'best-match') {
    qs.set('sort', options.sort);
    qs.set('order', 'desc');
  }
  const data = await fetchGitHubJson<{
    total_count: number;
    items: RawGitHubRepo[];
  }>(`https://api.github.com/search/repositories?${qs.toString()}`, options.token);

  return {
    totalCount: data.total_count ?? 0,
    repos: (data.items ?? []).map(mapRepo),
  };
}

/**
 * 用 Git Trees API 一次性扫描指定 GitHub 仓库里所有包含 SKILL.md 的目录
 */
export async function discoverGitHubRepoSkills(
  req: { owner: string; repo: string; branch?: string },
  options: {
    githubToken?: string | null;
    installedSlugs: Set<string>;
    repoMeta?: GitHubRepoSearchItemDto;
  }
): Promise<GitHubDiscoveredSkillDto[]> {
  const token = options.githubToken?.trim() || null;
  let branch = req.branch?.trim();
  let repoMeta = options.repoMeta;

  if (!branch || !repoMeta) {
    const raw = await fetchGitHubJson<RawGitHubRepo>(
      `https://api.github.com/repos/${req.owner}/${req.repo}`,
      token
    );
    repoMeta = mapRepo(raw);
    if (!branch) branch = repoMeta.defaultBranch;
  }

  const treeData = await fetchGitHubJson<{
    tree: Array<{ path: string; type: string }>;
    truncated?: boolean;
  }>(
    `https://api.github.com/repos/${req.owner}/${req.repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
    token
  );

  const skills: GitHubDiscoveredSkillDto[] = [];
  const seen = new Set<string>();
  for (const node of treeData.tree ?? []) {
    if (node.type !== 'blob') continue;
    if (!SKILL_MD_REGEX.test(node.path)) continue;
    const dto = buildSkillDto({
      owner: req.owner,
      repo: req.repo,
      branch,
      skillMdPath: node.path,
      description: repoMeta?.description,
      stars: repoMeta?.stars,
      updatedAt: repoMeta?.updatedAt,
      installedSlugs: options.installedSlugs,
    });
    if (seen.has(dto.id)) continue;
    seen.add(dto.id);
    skills.push(dto);
  }

  return skills.sort((a, b) => a.subpath.localeCompare(b.subpath));
}

/**
 * 预览远端 GitHub Skill 的 SKILL.md 内容（带 YAML Frontmatter 解析）
 */
export async function previewGitHubSkillMarkdown(
  req: { owner: string; repo: string; branch: string; subpath: string; skillMdPath?: string },
  options: { githubToken?: string | null }
): Promise<GitHubSkillPreviewDto> {
  const token = options.githubToken?.trim() || null;
  const filePath =
    req.skillMdPath?.replace(/^\/+/, '') ||
    (req.subpath ? `${req.subpath.replace(/^\/+|\/+$/g, '')}/SKILL.md` : 'SKILL.md');

  const data = await fetchGitHubJson<{
    content?: string;
    encoding?: string;
    html_url?: string;
  }>(
    `https://api.github.com/repos/${req.owner}/${req.repo}/contents/${filePath
      .split('/')
      .map(encodeURIComponent)
      .join('/')}?ref=${encodeURIComponent(req.branch)}`,
    token
  );

  const content =
    data.encoding === 'base64' && data.content
      ? Buffer.from(data.content.replace(/\n/g, ''), 'base64').toString('utf8')
      : data.content ?? '';

  let name: string | undefined;
  let description: string | undefined;
  try {
    const parsed = matter(content);
    const meta = parsed.data as Record<string, unknown>;
    if (typeof meta.name === 'string' && meta.name.trim()) name = meta.name.trim();
    if (typeof meta.description === 'string' && meta.description.trim()) {
      description = meta.description.trim();
    }
  } catch {
    // 非法 frontmatter 依然展示原文
  }

  return {
    owner: req.owner,
    repo: req.repo,
    branch: req.branch,
    subpath: req.subpath,
    name,
    description,
    content,
    htmlUrl:
      data.html_url ||
      `https://github.com/${req.owner}/${req.repo}/blob/${req.branch}/${filePath}`,
  };
}
