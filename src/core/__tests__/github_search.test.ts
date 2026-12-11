import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  discoverGitHubRepoSkills,
  previewGitHubSkillMarkdown,
  searchGitHubSkills,
} from '../github_search';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('GitHub Skills search & discovery', () => {
  it('1. searches SKILL.md via GitHub Code Search when token is present and marks installed slugs', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      expect(url).toContain('https://api.github.com/search/code?q=');
      expect(decodeURIComponent(url)).toContain('playwright filename:SKILL.md');
      return new Response(
        JSON.stringify({
          total_count: 2,
          items: [
            {
              path: 'skills/playwright-qa/SKILL.md',
              repository: {
                full_name: 'acme/agent-skills',
                name: 'agent-skills',
                owner: { login: 'acme' },
                description: 'Curated skills',
                stargazers_count: 420,
                default_branch: 'main',
                updated_at: '2026-12-01T00:00:00Z',
                html_url: 'https://github.com/acme/agent-skills',
              },
            },
            {
              path: 'SKILL.md',
              repository: {
                full_name: 'solo/playwright-helper',
                name: 'playwright-helper',
                owner: { login: 'solo' },
                description: 'Single skill repo',
                stargazers_count: 15,
                default_branch: 'master',
                updated_at: '2026-12-02T00:00:00Z',
                html_url: 'https://github.com/solo/playwright-helper',
              },
            },
          ],
        }),
        { status: 200 }
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await searchGitHubSkills(
      { query: 'playwright', mode: 'skill' },
      { githubToken: 'ghp_test_token', installedSlugs: new Set(['playwright-qa']) }
    );

    expect(res.effectiveMode).toBe('skill');
    expect(res.needsTokenForCodeSearch).toBe(false);
    expect(res.skills).toHaveLength(2);
    expect(res.skills[0]).toMatchObject({
      slug: 'playwright-qa',
      subpath: 'skills/playwright-qa',
      alreadyInstalled: true,
      branch: 'main',
    });
    expect(res.skills[1]).toMatchObject({
      slug: 'playwright-helper',
      subpath: '',
      alreadyInstalled: false,
      branch: 'master',
    });
  });

  it('2. gracefully falls back to repo search when searching skill keyword without token', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      expect(url).toContain('https://api.github.com/search/repositories?');
      return new Response(
        JSON.stringify({
          total_count: 1,
          items: [
            {
              full_name: 'nextlevelbuilder/ui-ux-pro-max-skill',
              name: 'ui-ux-pro-max-skill',
              owner: { login: 'nextlevelbuilder' },
              description: 'UI UX skill',
              stargazers_count: 1200,
              default_branch: 'main',
              updated_at: '2026-12-05T00:00:00Z',
              html_url: 'https://github.com/nextlevelbuilder/ui-ux-pro-max-skill',
              topics: ['claude-skills'],
            },
          ],
        }),
        { status: 200 }
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await searchGitHubSkills(
      { query: 'ui-ux', mode: 'skill' },
      { githubToken: null, installedSlugs: new Set() }
    );

    expect(res.effectiveMode).toBe('repo');
    expect(res.needsTokenForCodeSearch).toBe(true);
    expect(res.fallbackNotice).toBeTruthy();
    expect(res.repos).toHaveLength(1);
    expect(res.repos[0].fullName).toBe('nextlevelbuilder/ui-ux-pro-max-skill');
  });

  it('3. discovers all SKILL.md subpaths in a monorepo and supports direct owner/repo query', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === 'https://api.github.com/repos/anthropics/skills') {
        return new Response(
          JSON.stringify({
            full_name: 'anthropics/skills',
            name: 'skills',
            owner: { login: 'anthropics' },
            description: 'Official skills',
            stargazers_count: 9999,
            default_branch: 'main',
            updated_at: '2026-12-09T00:00:00Z',
            html_url: 'https://github.com/anthropics/skills',
          }),
          { status: 200 }
        );
      }
      if (url.includes('/git/trees/main?recursive=1')) {
        return new Response(
          JSON.stringify({
            tree: [
              { path: 'README.md', type: 'blob' },
              { path: 'skills/pdf/SKILL.md', type: 'blob' },
              { path: 'skills/frontend-design/SKILL.md', type: 'blob' },
              { path: 'skills/pdf/scripts/run.py', type: 'blob' },
            ],
          }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await searchGitHubSkills(
      { query: 'anthropics/skills', mode: 'repo' },
      { githubToken: null, installedSlugs: new Set(['pdf']) }
    );
    expect(res.skills.map((s) => s.slug)).toEqual(['frontend-design', 'pdf']);
    expect(res.skills.find((s) => s.slug === 'pdf')?.alreadyInstalled).toBe(true);

    const direct = await discoverGitHubRepoSkills(
      { owner: 'anthropics', repo: 'skills', branch: 'main' },
      { githubToken: null, installedSlugs: new Set() }
    );
    expect(direct).toHaveLength(2);
  });

  it('4. previews SKILL.md content and parses YAML frontmatter', async () => {
    const rawMd = `---\nname: ffmpeg-skill\ndescription: Edit video and audio locally\n---\n\n# FFmpeg Skill\n`;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            encoding: 'base64',
            content: Buffer.from(rawMd, 'utf8').toString('base64'),
            html_url: 'https://github.com/demo/repo/blob/main/skills/ffmpeg/SKILL.md',
          }),
          { status: 200 }
        )
      )
    );

    const preview = await previewGitHubSkillMarkdown(
      { owner: 'demo', repo: 'repo', branch: 'main', subpath: 'skills/ffmpeg' },
      { githubToken: null }
    );
    expect(preview.name).toBe('ffmpeg-skill');
    expect(preview.description).toBe('Edit video and audio locally');
    expect(preview.content).toContain('# FFmpeg Skill');
  });
});
