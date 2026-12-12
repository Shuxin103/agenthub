import fs from 'node:fs';
import path from 'node:path';
import type {
  GitHubDiscoveredSkillDto,
  SkillAlignmentCandidateDto,
  SkillAlignmentConfidence,
  SkillAlignmentHintsDto,
  SkillAlignmentMatchDto,
  SkillAlignmentPreviewDto,
  SkillAlignmentRepoHintDto,
} from '../shared/types';
import { discoverGitHubRepoSkills } from './github_search';
import { findSkillMd } from './skill_validator';
import { parseGitHubUrl, sanitizeSlug } from './sources';

const AGENT_PREFIXES = [
  'claude-code',
  'roo-code',
  'kilo-code',
  'gemini-cli',
  'qwen-code',
  'universal-agents',
  'opencode',
  'codex',
  'claude',
  'cursor',
  'antigravity',
  'windsurf',
  'cline',
  'roo',
  'kilo',
  'kiro',
  'trae',
  'zed',
  'qoder',
  'gemini',
  'goose',
  'amp',
  'qwen',
  'universal',
];

const NON_REPO_OWNERS = new Set([
  'issues',
  'pulls',
  'topics',
  'orgs',
  'settings',
  'sponsors',
  'marketplace',
  'features',
  'pricing',
  'about',
  'login',
  'signup',
  'explore',
  'notifications',
  'search',
  'trending',
  'collections',
  'events',
  'enterprise',
  'security',
  'site',
  'apps',
]);

export interface LocalSkillForAlignment {
  id: string;
  slug: string;
  displayName: string;
  sourceType: string;
  activePath: string;
}

export interface LockfileSkillRecord {
  key: string;
  repoFullName: string;
  repoUrl: string;
  branch: string;
  subpath: string;
  lockfilePath: string;
}

export function extractNormalizedSkillKeys(slug: string): string[] {
  const base = sanitizeSlug(slug);
  const keys = new Set<string>([base]);
  for (const prefix of AGENT_PREFIXES) {
    const p = `${prefix}-`;
    if (base.startsWith(p) && base.length > p.length) {
      keys.add(sanitizeSlug(base.slice(p.length)));
    }
  }
  return Array.from(keys);
}

export function normalizeSkillSlug(slug: string): string {
  const keys = extractNormalizedSkillKeys(slug);
  // 优先返回剥离单个 Agent 前缀后的最短非空名称（如 codex-pdf -> pdf）
  return keys.length > 1 ? keys[keys.length - 1] : keys[0];
}

/**
 * 评估 Skill 仓库子路径的规范性优先级：
 * - 根目录 skills/、.claude/skills/、.agents/skills/ 最高
 * - docs/<locale>/、i18n/、locales/ 等翻译/文档目录显著降权，避免字母序压过主目录
 */
export function subpathPriorityScore(subpath: string): number {
  const norm = subpath.replace(/^\/+|\/+$/g, '');
  if (!norm) return 20;
  if (
    /(?:^|\/)(?:docs|i18n|locales?|translations?)\/(?:[a-z]{2}(?:-[a-z0-9]{2,4})?)(?:\/|$)/i.test(norm) ||
    /^docs\//i.test(norm)
  ) {
    return -100;
  }
  if (/^(?:\.claude\/|\.agents\/)?skills\//i.test(norm)) return 30;
  if (/^library\/.+\/skills\//i.test(norm)) return 15;
  return 0;
}

export function extractGitHubReposFromText(text: string): string[] {
  const found = new Set<string>();
  const regex = /https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const owner = match[1];
    const repo = match[2].replace(/\.git$/i, '').replace(/[.,;:!?)\]]+$/, '');
    if (!owner || !repo) continue;
    if (NON_REPO_OWNERS.has(owner.toLowerCase())) continue;
    if (repo === 'blob' || repo === 'tree' || repo === 'issues' || repo === 'releases') continue;
    found.add(`${owner}/${repo}`);
  }
  return Array.from(found);
}

/**
 * 读取本机常见 Agent Skills lockfile（如 ~/.agents/.skill-lock.json）
 */
export function readLocalSkillLockfiles(homeDir: string): Map<string, LockfileSkillRecord> {
  const map = new Map<string, LockfileSkillRecord>();
  const candidates = [
    path.join(homeDir, '.agents', '.skill-lock.json'),
    path.join(homeDir, '.claude', '.skill-lock.json'),
    path.join(homeDir, '.codex', '.skill-lock.json'),
    path.join(homeDir, '.config', 'opencode', '.skill-lock.json'),
  ];

  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as {
        skills?: Record<
          string,
          {
            source?: string;
            sourceType?: string;
            sourceUrl?: string;
            ref?: string;
            branch?: string;
            skillPath?: string;
          }
        >;
      };
      const entries = parsed?.skills;
      if (!entries || typeof entries !== 'object') continue;
      for (const [key, entry] of Object.entries(entries)) {
        if (!entry || typeof entry !== 'object') continue;
        const rawUrl = entry.sourceUrl || entry.source || '';
        const gh = parseGitHubUrl(rawUrl);
        if (!gh) continue;
        const repoFullName = `${gh.owner}/${gh.repo}`;
        const repoUrl = `https://github.com/${repoFullName}`;
        const branch = entry.ref || entry.branch || gh.branch || 'main';
        const rawSkillPath = (entry.skillPath || gh.subpath || '').replace(/^\/+/, '');
        const subpath = /\/?skill\.md$/i.test(rawSkillPath)
          ? rawSkillPath.replace(/\/?skill\.md$/i, '').replace(/\/+$/, '')
          : rawSkillPath.replace(/\/+$/, '');

        const normKey = sanitizeSlug(key);
        if (!map.has(normKey)) {
          map.set(normKey, {
            key,
            repoFullName,
            repoUrl,
            branch,
            subpath,
            lockfilePath: filePath,
          });
        }
      }
    } catch {
      // 单个 lockfile 损坏时忽略
    }
  }
  return map;
}

function readSkillMdMentionedRepos(activePath: string): Set<string> {
  const result = new Set<string>();
  const mdPath = findSkillMd(activePath);
  if (!mdPath) return result;
  try {
    // 仅读前 8KB，兼顾速度与覆盖率
    const fd = fs.openSync(mdPath, 'r');
    const buf = Buffer.alloc(8192);
    const bytes = fs.readSync(fd, buf, 0, 8192, 0);
    fs.closeSync(fd);
    const text = buf.subarray(0, bytes).toString('utf8');
    for (const repo of extractGitHubReposFromText(text)) {
      result.add(repo.toLowerCase());
    }
  } catch {
    // ignore read error
  }
  return result;
}

/**
 * 离线扫描本机未绑定上游的 Skills，提取所有推荐用于批量对齐的 GitHub 仓库与 lockfile 条目数
 */
export function discoverLocalAlignmentHints(params: {
  localSkills: LocalSkillForAlignment[];
  homeDir: string;
}): SkillAlignmentHintsDto {
  const unbound = params.localSkills.filter(
    (s) => s.sourceType !== 'github' && s.sourceType !== 'git'
  );
  const lockfileMap = readLocalSkillLockfiles(params.homeDir);

  const repoCounts = new Map<string, { display: string; count: number; fromLockfile: boolean }>();

  const bumpRepo = (fullName: string, fromLockfile: boolean) => {
    const lower = fullName.toLowerCase();
    const existing = repoCounts.get(lower);
    if (existing) {
      existing.count += 1;
      existing.fromLockfile = existing.fromLockfile || fromLockfile;
    } else {
      repoCounts.set(lower, { display: fullName, count: 1, fromLockfile });
    }
  };

  for (const rec of lockfileMap.values()) {
    bumpRepo(rec.repoFullName, true);
  }

  for (const skill of unbound) {
    const mdPath = findSkillMd(skill.activePath);
    if (!mdPath) continue;
    try {
      const fd = fs.openSync(mdPath, 'r');
      const buf = Buffer.alloc(8192);
      const bytes = fs.readSync(fd, buf, 0, 8192, 0);
      fs.closeSync(fd);
      const text = buf.subarray(0, bytes).toString('utf8');
      for (const repo of extractGitHubReposFromText(text)) {
        bumpRepo(repo, false);
      }
    } catch {
      // ignore
    }
  }

  const suggestedRepos: SkillAlignmentRepoHintDto[] = Array.from(repoCounts.values())
    .sort((a, b) => {
      if (a.fromLockfile !== b.fromLockfile) return a.fromLockfile ? -1 : 1;
      return b.count - a.count || a.display.localeCompare(b.display);
    })
    .slice(0, 40)
    .map((item) => ({
      fullName: item.display,
      repoUrl: `https://github.com/${item.display}`,
      mentionCount: item.count,
      fromLockfile: item.fromLockfile,
    }));

  return {
    unboundSkillsCount: unbound.length,
    lockfileEntriesCount: lockfileMap.size,
    suggestedRepos,
  };
}

const CONFIDENCE_RANK: Record<SkillAlignmentConfidence, number> = {
  exact: 3,
  high: 2,
  medium: 1,
};

/**
 * 按选定的 GitHub 仓库列表 + 本机 lockfile，与本地全部未绑定 Skills 执行高精度批量对齐预览
 */
export async function previewGitHubSkillAlignment(params: {
  repos: string[];
  includeLockfiles: boolean;
  includeAlreadyBound: boolean;
  localSkills: LocalSkillForAlignment[];
  homeDir: string;
  githubToken?: string | null;
}): Promise<SkillAlignmentPreviewDto> {
  const targetSkills = params.includeAlreadyBound
    ? params.localSkills
    : params.localSkills.filter((s) => s.sourceType !== 'github' && s.sourceType !== 'git');

  const lockfileMap = params.includeLockfiles
    ? readLocalSkillLockfiles(params.homeDir)
    : new Map<string, LockfileSkillRecord>();

  // 规范化并去重待扫描的 GitHub 仓库列表
  const parsedRepos: Array<{ key: string; owner: string; repo: string; branch?: string }> = [];
  const seenRepos = new Set<string>();
  const repoErrors: Array<{ repo: string; error: string }> = [];

  for (const raw of params.repos) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const gh = parseGitHubUrl(trimmed);
    if (!gh) {
      repoErrors.push({ repo: trimmed, error: '无法解析为有效的 GitHub 仓库地址（支持 owner/repo 或完整 URL）' });
      continue;
    }
    const key = `${gh.owner.toLowerCase()}/${gh.repo.toLowerCase()}`;
    if (seenRepos.has(key)) continue;
    seenRepos.add(key);
    parsedRepos.push({ key, owner: gh.owner, repo: gh.repo, branch: gh.branch });
  }

  // 限制并发度为 4，批量通过 Git Trees API 获取每个仓库内全部 SKILL.md
  const remoteBySlug = new Map<string, GitHubDiscoveredSkillDto[]>();
  const singleSkillRepoMap = new Map<string, GitHubDiscoveredSkillDto>();
  const installedSlugSet = new Set(params.localSkills.map((s) => s.slug));

  const concurrency = 4;
  for (let i = 0; i < parsedRepos.length; i += concurrency) {
    const batch = parsedRepos.slice(i, i + concurrency);
    await Promise.all(
      batch.map(async (item) => {
        try {
          const discovered = await discoverGitHubRepoSkills(
            { owner: item.owner, repo: item.repo, branch: item.branch },
            { githubToken: params.githubToken, installedSlugs: installedSlugSet }
          );
          for (const d of discovered) {
            const k = sanitizeSlug(d.slug);
            const arr = remoteBySlug.get(k);
            if (arr) arr.push(d);
            else remoteBySlug.set(k, [d]);
          }
          if (discovered.length === 1 && !discovered[0].subpath) {
            singleSkillRepoMap.set(sanitizeSlug(item.repo), discovered[0]);
          }
        } catch (err) {
          repoErrors.push({
            repo: `${item.owner}/${item.repo}`,
            error: (err as Error).message,
          });
        }
      })
    );
  }

  // 在本地内存中高速对齐全部目标 Skills
  const matches: SkillAlignmentMatchDto[] = [];
  let lockfileMatchesCount = 0;

  for (const skill of targetSkills) {
    const normSlug = normalizeSkillSlug(skill.slug);
    const candidateKeys = Array.from(
      new Set([
        ...extractNormalizedSkillKeys(skill.slug),
        ...(skill.displayName ? extractNormalizedSkillKeys(skill.displayName) : []),
      ].filter(Boolean))
    );

    const candidates: SkillAlignmentCandidateDto[] = [];
    const seenCand = new Set<string>();

    const pushCandidate = (cand: SkillAlignmentCandidateDto) => {
      const id = `${cand.repoFullName.toLowerCase()}:${cand.subpath}`;
      if (seenCand.has(id)) return;
      seenCand.add(id);
      candidates.push(cand);
    };

    // 1. Lockfile 精确匹配（100% 权威）
    let matchedLockfile = false;
    for (const key of candidateKeys) {
      const rec = lockfileMap.get(key);
      if (rec) {
        matchedLockfile = true;
        pushCandidate({
          repoFullName: rec.repoFullName,
          repoUrl: rec.repoUrl,
          branch: rec.branch,
          subpath: rec.subpath,
          remoteSlug: key,
          confidence: 'exact',
          reason: `来自本机锁文件 ${path.basename(rec.lockfilePath)}`,
        });
        break;
      }
    }
    if (matchedLockfile) lockfileMatchesCount++;

    // 2. 与已扫描仓库目录树中的 SKILL.md 精确/高置信度对齐
    const mentionedRepos =
      parsedRepos.length > 0 ? readSkillMdMentionedRepos(skill.activePath) : new Set<string>();

    for (const key of candidateKeys) {
      const hits = remoteBySlug.get(key) ?? [];
      for (const hit of hits) {
        const repoLower = hit.fullName.toLowerCase();
        const mentioned = mentionedRepos.has(repoLower);
        const exactSlug = sanitizeSlug(skill.slug) === sanitizeSlug(hit.slug);
        const isLocalized = subpathPriorityScore(hit.subpath) < 0;
        const baseReason = mentioned
          ? 'SKILL.md 正文引用了该仓库且目录名完全一致'
          : exactSlug
            ? '本地目录名与远端 Skill 名称完全一致'
            : `去前缀/名称归一化 (${normSlug}) 与远端 Skill 名称一致`;
        pushCandidate({
          repoFullName: hit.fullName,
          repoUrl: hit.repoUrl,
          branch: hit.branch,
          subpath: hit.subpath,
          remoteSlug: hit.slug,
          confidence: isLocalized ? 'medium' : mentioned ? 'exact' : 'high',
          reason: isLocalized ? `${baseReason}（文档/翻译子目录，优先级已降权）` : baseReason,
        });
      }

      // 3. 单 Skill 仓库名匹配（例如 ui-ux-pro-max-skill 仓库根目录下只有 1 个 SKILL.md）
      const singleHit = singleSkillRepoMap.get(key);
      if (singleHit) {
        const mentioned = mentionedRepos.has(singleHit.fullName.toLowerCase());
        pushCandidate({
          repoFullName: singleHit.fullName,
          repoUrl: singleHit.repoUrl,
          branch: singleHit.branch,
          subpath: singleHit.subpath,
          remoteSlug: singleHit.slug,
          confidence: mentioned ? 'exact' : 'medium',
          reason: mentioned
            ? 'SKILL.md 引用了该单 Skill 仓库'
            : '仓库名与本地 Skill 名称匹配（单 Skill 仓库）',
        });
      }
    }

    if (candidates.length > 0) {
      candidates.sort((a, b) => {
        const aScore = subpathPriorityScore(a.subpath);
        const bScore = subpathPriorityScore(b.subpath);
        const aNonLocal = aScore >= 0 ? 1 : 0;
        const bNonLocal = bScore >= 0 ? 1 : 0;
        if (bNonLocal !== aNonLocal) return bNonLocal - aNonLocal;
        if (CONFIDENCE_RANK[b.confidence] !== CONFIDENCE_RANK[a.confidence]) {
          return CONFIDENCE_RANK[b.confidence] - CONFIDENCE_RANK[a.confidence];
        }
        if (bScore !== aScore) return bScore - aScore;
        if (a.subpath.length !== b.subpath.length) return a.subpath.length - b.subpath.length;
        return a.repoFullName.localeCompare(b.repoFullName);
      });
      matches.push({
        assetId: skill.id,
        slug: skill.slug,
        displayName: skill.displayName,
        normalizedSlug: normSlug,
        alreadyHasSource: skill.sourceType === 'github' || skill.sourceType === 'git',
        candidates,
      });
    }
  }

  // 按最高置信度倒序展示（exact -> high -> medium）
  matches.sort(
    (a, b) =>
      CONFIDENCE_RANK[b.candidates[0].confidence] - CONFIDENCE_RANK[a.candidates[0].confidence] ||
      a.slug.localeCompare(b.slug)
  );

  return {
    scannedLocalSkills: targetSkills.length,
    scannedRepos: parsedRepos.length,
    lockfileMatchesCount,
    repoErrors,
    matches,
  };
}
