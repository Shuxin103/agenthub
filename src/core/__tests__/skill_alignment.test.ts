import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentHubService } from '../service';
import { extractNormalizedSkillKeys, normalizeSkillSlug, subpathPriorityScore } from '../skill_alignment';

let sandbox: string;
let fakeHome: string;
let service: AgentHubService;

beforeEach(async () => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-align-'));
  fakeHome = path.join(sandbox, 'home');
  fs.mkdirSync(fakeHome, { recursive: true });
  service = await AgentHubService.create({
    hubRoot: path.join(fakeHome, '.agenthub'),
    platformEnv: { homeDir: fakeHome },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  service.close();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

describe('Local Skills batch alignment with GitHub', () => {
  it('1. normalizes agent takeover prefixes cleanly', () => {
    expect(normalizeSkillSlug('codex-pdf')).toBe('pdf');
    expect(normalizeSkillSlug('opencode-frontend-design')).toBe('frontend-design');
    expect(extractNormalizedSkillKeys('claude-code-review')).toEqual(
      expect.arrayContaining(['claude-code-review', 'code-review', 'review'])
    );
    expect(normalizeSkillSlug('my-custom-skill')).toBe('my-custom-skill');
  });

  it('2. discovers local lockfile & SKILL.md hints, previews tiered matches, and applies sources without modifying local files', async () => {
    // 准备本机 lockfile (~/.agents/.skill-lock.json)
    const lockDir = path.join(fakeHome, '.agents');
    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(
      path.join(lockDir, '.skill-lock.json'),
      JSON.stringify({
        skills: {
          'openspec-explore': {
            source: 'Fission-AI/OpenSpec',
            sourceType: 'github',
            sourceUrl: 'https://github.com/Fission-AI/OpenSpec.git',
            ref: 'v2.1.0',
            skillPath: 'skills/openspec-explore/SKILL.md',
          },
        },
      })
    );

    // 准备 3 个本地已导入的 Skills（含 codex- 前缀与 SKILL.md 仓库引用）
    const makeLocalSkill = (dirName: string, content: string) => {
      const d = path.join(sandbox, 'src-skills', dirName);
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'SKILL.md'), content);
      return d;
    };

    const s1 = await service.installSkill({
      sourceType: 'local',
      sourceUrl: makeLocalSkill(
        'openspec-explore',
        '---\nname: openspec-explore\ndescription: OpenSpec explore\n---\nLocal copy 1\n'
      ),
      slug: 'openspec-explore',
      installDeps: false,
    });
    const s2 = await service.installSkill({
      sourceType: 'local',
      sourceUrl: makeLocalSkill(
        'codex-pdf',
        '---\nname: pdf\ndescription: PDF helper\n---\nSource: https://github.com/anthropics/skills\n'
      ),
      slug: 'codex-pdf',
      installDeps: false,
    });
    const s3 = await service.installSkill({
      sourceType: 'local',
      sourceUrl: makeLocalSkill(
        'opencode-frontend-design',
        '---\nname: frontend-design\ndescription: Frontend design\n---\nCustom local notes\n'
      ),
      slug: 'opencode-frontend-design',
      installDeps: false,
    });

    // 1. 离线线索发现（0 网络请求）
    const hints = service.discoverSkillAlignmentHints();
    expect(hints.unboundSkillsCount).toBe(3);
    expect(hints.lockfileEntriesCount).toBe(1);
    expect(hints.suggestedRepos.map((r) => r.fullName)).toEqual(
      expect.arrayContaining(['Fission-AI/OpenSpec', 'anthropics/skills'])
    );

    // 2. Mock GitHub 仓库元数据与 Git Tree 扫描
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === 'https://api.github.com/repos/anthropics/skills') {
          return new Response(
            JSON.stringify({
              full_name: 'anthropics/skills',
              name: 'skills',
              owner: { login: 'anthropics' },
              default_branch: 'main',
              stargazers_count: 5000,
              html_url: 'https://github.com/anthropics/skills',
            }),
            { status: 200 }
          );
        }
        if (url.includes('/repos/anthropics/skills/git/trees/main?recursive=1')) {
          return new Response(
            JSON.stringify({
              tree: [
                { path: 'skills/pdf/SKILL.md', type: 'blob' },
                { path: 'skills/frontend-design/SKILL.md', type: 'blob' },
              ],
            }),
            { status: 200 }
          );
        }
        throw new Error(`Unexpected fetch: ${url}`);
      })
    );

    const preview = await service.previewGitHubSkillAlignment({
      repos: ['anthropics/skills'],
      includeLockfiles: true,
    });

    expect(preview.lockfileMatchesCount).toBe(1);
    expect(preview.matches).toHaveLength(3);

    const m1 = preview.matches.find((m) => m.assetId === s1.id)!;
    expect(m1.candidates[0]).toMatchObject({
      repoFullName: 'Fission-AI/OpenSpec',
      branch: 'v2.1.0',
      subpath: 'skills/openspec-explore',
      confidence: 'exact',
    });

    const m2 = preview.matches.find((m) => m.assetId === s2.id)!;
    expect(m2.candidates[0]).toMatchObject({
      repoFullName: 'anthropics/skills',
      branch: 'main',
      subpath: 'skills/pdf',
      confidence: 'exact', // 因为 SKILL.md 正文提到了 anthropics/skills
    });

    const m3 = preview.matches.find((m) => m.assetId === s3.id)!;
    expect(m3.candidates[0]).toMatchObject({
      repoFullName: 'anthropics/skills',
      branch: 'main',
      subpath: 'skills/frontend-design',
      confidence: 'high',
    });

    // 3. 批量应用更新来源，验证只同步链接而不改写本地文件
    const applyRes = await service.applyGitHubSkillAlignment(
      preview.matches.map((m) => ({
        assetId: m.assetId,
        sourceUrl: m.candidates[0].repoUrl,
        sourceRef: m.candidates[0].branch,
        sourceSubpath: m.candidates[0].subpath,
      }))
    );
    expect(applyRes.updatedCount).toBe(3);
    expect(applyRes.failed).toEqual([]);

    const updatedS2 = service.getSkill(s2.id)!;
    expect(updatedS2.sourceType).toBe('github');
    expect(updatedS2.sourceUrl).toBe('https://github.com/anthropics/skills');
    expect(updatedS2.sourceSubpath).toBe('skills/pdf');

    // 验证本地 SKILL.md 文件原封不动
    expect(fs.readFileSync(path.join(updatedS2.activePath, 'SKILL.md'), 'utf8')).toContain(
      'Source: https://github.com/anthropics/skills'
    );
    expect(fs.readFileSync(path.join(service.getSkill(s3.id)!.activePath, 'SKILL.md'), 'utf8')).toContain(
      'Custom local notes'
    );
  });

  it('3. prefers canonical skills/ paths over localized docs/<locale>/skills/ paths in the same repo', async () => {
    expect(subpathPriorityScore('skills/lead-intelligence')).toBeGreaterThan(
      subpathPriorityScore('docs/ja-JP/skills/lead-intelligence')
    );
    expect(subpathPriorityScore('docs/es/skills/laravel-patterns')).toBeLessThan(0);

    const localDir = path.join(sandbox, 'src-skills', 'lead-intelligence');
    fs.mkdirSync(localDir, { recursive: true });
    fs.writeFileSync(
      path.join(localDir, 'SKILL.md'),
      '---\nname: lead-intelligence\ndescription: Lead intelligence\n---\nEnglish body\n'
    );
    await service.installSkill({
      sourceType: 'local',
      sourceUrl: localDir,
      slug: 'lead-intelligence',
      installDeps: false,
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === 'https://api.github.com/repos/affaan-m/everything-claude-code') {
          return new Response(
            JSON.stringify({
              full_name: 'affaan-m/everything-claude-code',
              name: 'everything-claude-code',
              owner: { login: 'affaan-m' },
              default_branch: 'main',
              stargazers_count: 1000,
              html_url: 'https://github.com/affaan-m/everything-claude-code',
            }),
            { status: 200 }
          );
        }
        if (url.includes('/git/trees/main?recursive=1')) {
          return new Response(
            JSON.stringify({
              tree: [
                // GitHub tree returns docs/... alphabetically BEFORE skills/...
                { path: 'docs/es/skills/lead-intelligence/SKILL.md', type: 'blob' },
                { path: 'docs/ja-JP/skills/lead-intelligence/SKILL.md', type: 'blob' },
                { path: 'skills/lead-intelligence/SKILL.md', type: 'blob' },
              ],
            }),
            { status: 200 }
          );
        }
        return new Response('not found', { status: 404 });
      })
    );

    const preview = await service.previewGitHubSkillAlignment({
      repos: ['affaan-m/everything-claude-code'],
    });
    expect(preview.matches).toHaveLength(1);
    expect(preview.matches[0].candidates[0].subpath).toBe('skills/lead-intelligence');
    expect(preview.matches[0].candidates[0].confidence).toBe('high');
  });
});
