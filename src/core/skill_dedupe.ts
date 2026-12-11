import type {
  ScanDuplicateSkillsResponse,
  SkillDuplicateGroupDto,
  SkillDuplicateKind,
  SkillDuplicateMemberDto,
  SourceType,
} from '../shared/types';
import { parseGitHubUrl } from './sources';

export interface SkillDedupeCandidate {
  assetId: string;
  slug: string;
  displayName: string;
  sourceType: SourceType;
  sourceUrl: string | null;
  sourceRef: string | null;
  sourceSubpath: string | null;
  canonicalHash: string;
  isDirty: boolean;
  updatedAt: string;
  bindings: SkillDuplicateMemberDto['bindings'];
}

export function normalizeSkillUpstreamKey(item: {
  sourceType: SourceType;
  sourceUrl: string | null;
  sourceSubpath: string | null;
}): string | null {
  const url = item.sourceUrl?.trim();
  if (!url) return null;
  if (item.sourceType === 'github') {
    const parsed = parseGitHubUrl(url);
    if (!parsed) return null;
    const sub = (item.sourceSubpath?.trim() || parsed.subpath || '')
      .replace(/^\/+|\/+$/g, '')
      .toLowerCase();
    return `github:${parsed.owner.toLowerCase()}/${parsed.repo.toLowerCase()}:${sub}`;
  }
  if (item.sourceType === 'git') {
    const normUrl = url.replace(/\/+$/, '').replace(/\.git$/i, '').toLowerCase();
    const sub = (item.sourceSubpath?.trim() || '').replace(/^\/+|\/+$/g, '').toLowerCase();
    return `git:${normUrl}:${sub}`;
  }
  return null;
}

export function stripAgentPrefix(slug: string, agentIds: string[]): string {
  const lower = slug.toLowerCase();
  // 按长度倒序优先匹配较长前缀（例如 claude-code- 优先于 claude-）
  const prefixes = [...new Set([...agentIds, 'claude', 'gemini', 'vscode'])]
    .map((id) => `${id.toLowerCase()}-`)
    .sort((a, b) => b.length - a.length);
  for (const prefix of prefixes) {
    if (lower.startsWith(prefix) && lower.length > prefix.length) {
      return lower.slice(prefix.length).replace(/-\d+$/, '');
    }
  }
  return lower;
}

function hasRemoteUpstream(item: SkillDedupeCandidate): boolean {
  return (item.sourceType === 'github' || item.sourceType === 'git') && Boolean(item.sourceUrl?.trim());
}

function scorePrimaryCandidate(item: SkillDedupeCandidate, baseName: string): number {
  let score = 0;
  if (item.slug.toLowerCase() === baseName) score += 100;
  if (hasRemoteUpstream(item)) score += 40;
  if (!item.isDirty) score += 20;
  if (item.bindings.some((b) => b.agentId === 'claude-code')) score += 8;
  score += Math.min(item.bindings.filter((b) => b.status === 'active').length * 5, 25);
  return score;
}

function pickRecommendedPrimary(members: SkillDedupeCandidate[], baseName: string): SkillDedupeCandidate {
  const sorted = [...members].sort((a, b) => {
    const diff = scorePrimaryCandidate(b, baseName) - scorePrimaryCandidate(a, baseName);
    if (diff !== 0) return diff;
    if (a.slug.length !== b.slug.length) return a.slug.length - b.slug.length;
    return a.slug.localeCompare(b.slug, 'en-US');
  });
  return sorted[0];
}

function buildGroupDto(
  id: string,
  kind: SkillDuplicateKind,
  baseName: string,
  reason: string,
  items: SkillDedupeCandidate[]
): SkillDuplicateGroupDto {
  const primary = pickRecommendedPrimary(items, baseName);
  const inheritedSource = !hasRemoteUpstream(primary)
    ? items.find((m) => m.assetId !== primary.assetId && hasRemoteUpstream(m))
    : undefined;

  const sortedMembers = [...items].sort((a, b) => {
    if (a.assetId === primary.assetId) return -1;
    if (b.assetId === primary.assetId) return 1;
    return a.slug.localeCompare(b.slug, 'en-US');
  });

  return {
    id,
    kind,
    baseName,
    reason,
    recommendedPrimaryId: primary.assetId,
    inheritedSourceUrl: inheritedSource?.sourceUrl ?? null,
    members: sortedMembers.map((m) => ({
      assetId: m.assetId,
      slug: m.slug,
      displayName: m.displayName,
      sourceType: m.sourceType,
      sourceUrl: m.sourceUrl,
      sourceSubpath: m.sourceSubpath,
      contentHash: m.canonicalHash,
      isDirty: m.isDirty,
      updatedAt: m.updatedAt,
      bindings: m.bindings,
      recommendedPrimary: m.assetId === primary.assetId,
    })),
  };
}

/**
 * 扫描并归类全部重复 Skill：
 * 1. exact_content：目录内容 SHA-256 100% 一致（可无损一键合并为同一份文件）
 * 2. same_source：指向同一 GitHub/Git 上游源但本地版本内容存在差异
 * 3. same_name_diff_content：去掉 Agent 前缀后同名但内容存在差异
 */
export function buildSkillDuplicateGroups(
  candidates: SkillDedupeCandidate[],
  agentIds: string[]
): ScanDuplicateSkillsResponse {
  const claimed = new Set<string>();
  const groups: SkillDuplicateGroupDto[] = [];

  // Pass 1: 完全同内容哈希
  const byHash = new Map<string, SkillDedupeCandidate[]>();
  for (const c of candidates) {
    if (!c.canonicalHash) continue;
    const list = byHash.get(c.canonicalHash) ?? [];
    list.push(c);
    byHash.set(c.canonicalHash, list);
  }
  for (const [hash, list] of byHash.entries()) {
    if (list.length < 2) continue;
    for (const item of list) claimed.add(item.assetId);
    const baseName = stripAgentPrefix(list[0].slug, agentIds);
    const upstreamKeys = new Set(list.map(normalizeSkillUpstreamKey).filter(Boolean));
    const reason =
      upstreamKeys.size === 1
        ? '内容 100% 一致且上游来源相同，可无损合并为同一份共享文件'
        : '目录内容 100% 一致，可无损合并为同一份共享文件（各 Agent 软链目录名保持不变）';
    groups.push(buildGroupDto(`exact:${hash.slice(0, 12)}`, 'exact_content', baseName, reason, list));
  }

  // Pass 2: 同上游来源（但内容不同）
  const byUpstream = new Map<string, SkillDedupeCandidate[]>();
  for (const c of candidates) {
    if (claimed.has(c.assetId)) continue;
    const key = normalizeSkillUpstreamKey(c);
    if (!key) continue;
    const list = byUpstream.get(key) ?? [];
    list.push(c);
    byUpstream.set(key, list);
  }
  for (const [key, list] of byUpstream.entries()) {
    if (list.length < 2) continue;
    for (const item of list) claimed.add(item.assetId);
    const baseName = stripAgentPrefix(list[0].slug, agentIds);
    groups.push(
      buildGroupDto(
        `source:${key}`,
        'same_source',
        baseName,
        '指向同一个 GitHub/Git 上游仓库与路径，但本地内容存在版本差异，请指定要保留的主版本',
        list
      )
    );
  }

  // Pass 3: 同基础名但内容不同
  const byBaseName = new Map<string, SkillDedupeCandidate[]>();
  for (const c of candidates) {
    if (claimed.has(c.assetId)) continue;
    const base = stripAgentPrefix(c.slug, agentIds);
    if (!base) continue;
    const list = byBaseName.get(base) ?? [];
    list.push(c);
    byBaseName.set(base, list);
  }
  for (const [base, list] of byBaseName.entries()) {
    if (list.length < 2) continue;
    for (const item of list) claimed.add(item.assetId);
    groups.push(
      buildGroupDto(
        `name:${base}`,
        'same_name_diff_content',
        base,
        '去除 Agent 前缀后同名但内容不同，请确认是否合并并指定要保留的版本',
        list
      )
    );
  }

  // 排序：exact_content 在前，其次 same_source，最后 same_name_diff_content；组内按 baseName 排序
  const order: Record<SkillDuplicateKind, number> = {
    exact_content: 0,
    same_source: 1,
    same_name_diff_content: 2,
  };
  groups.sort((a, b) => {
    const d = order[a.kind] - order[b.kind];
    if (d !== 0) return d;
    return a.baseName.localeCompare(b.baseName, 'en-US');
  });

  const exactGroupCount = groups.filter((g) => g.kind === 'exact_content').length;
  const sameSourceGroupCount = groups.filter((g) => g.kind === 'same_source').length;
  const diffContentGroupCount = groups.filter((g) => g.kind === 'same_name_diff_content').length;
  const redundantCount = groups.reduce((acc, g) => acc + (g.members.length - 1), 0);

  return {
    totalSkills: candidates.length,
    groups,
    exactGroupCount,
    sameSourceGroupCount,
    diffContentGroupCount,
    redundantCount,
  };
}
