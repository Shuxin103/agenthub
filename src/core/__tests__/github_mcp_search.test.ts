import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  extractMcpCandidatesFromReadme,
  inspectGitHubMcpRepo,
  searchGitHubMcps,
} from '../github_mcp_search';
import type { GitHubRepoSearchItemDto } from '../../shared/types';

afterEach(() => {
  vi.unstubAllGlobals();
});

function b64Json(content: string, htmlUrl = 'https://github.com/acme/repo/blob/main/file'): Response {
  return new Response(
    JSON.stringify({
      encoding: 'base64',
      content: Buffer.from(content, 'utf8').toString('base64'),
      html_url: htmlUrl,
    }),
    { status: 200 }
  );
}

const sampleRepo: GitHubRepoSearchItemDto = {
  owner: 'acme',
  repo: 'mcp-demo',
  fullName: 'acme/mcp-demo',
  description: 'Demo MCP server',
  stars: 320,
  defaultBranch: 'main',
  updatedAt: '2026-12-10T00:00:00Z',
  htmlUrl: 'https://github.com/acme/mcp-demo',
  topics: ['mcp'],
};

describe('GitHub MCP search & auto-inspection', () => {
  it('1. augments query in mcp mode and preserves raw query in repo mode', async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        requestedUrls.push(url);
        return new Response(
          JSON.stringify({
            total_count: 1,
            items: [
              {
                full_name: 'modelcontextprotocol/servers',
                name: 'servers',
                owner: { login: 'modelcontextprotocol' },
                description: 'Official MCP servers',
                stargazers_count: 50000,
                default_branch: 'main',
                updated_at: '2026-12-09T00:00:00Z',
                html_url: 'https://github.com/modelcontextprotocol/servers',
                topics: ['mcp', 'model-context-protocol'],
              },
            ],
          }),
          { status: 200 }
        );
      })
    );

    const mcpRes = await searchGitHubMcps(
      { query: 'playwright', mode: 'mcp', sort: 'stars' },
      { installedSlugs: new Set() }
    );
    expect(mcpRes.repos).toHaveLength(1);
    const mcpUrl = new URL(requestedUrls[0]);
    expect(mcpUrl.searchParams.get('q')).toBe(
      'playwright (mcp OR "model-context-protocol" OR "mcp-server")'
    );
    expect(mcpUrl.searchParams.get('sort')).toBe('stars');

    const repoRes = await searchGitHubMcps(
      { query: 'playwright', mode: 'repo', sort: 'best-match' },
      { installedSlugs: new Set() }
    );
    expect(repoRes.repos).toHaveLength(1);
    const repoUrl = new URL(requestedUrls[1]);
    expect(repoUrl.searchParams.get('q')).toBe('playwright');
    expect(repoUrl.searchParams.get('sort')).toBeNull();
  });

  it('2. extracts stdio npm/uvx + env secrets and remote HTTP/SSE candidates from JSONC README', () => {
    const readme = `
# Demo MCP

\`\`\`jsonc
{
  // Claude Desktop config
  "mcpServers": {
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github@1.2.0"],
      "env": {
        "GITHUB_PERSONAL_ACCESS_TOKEN": "<YOUR_TOKEN>",
        "LOG_LEVEL": "info",
      }
    },
    "git-helper": {
      "command": "uvx",
      "args": ["--from", "mcp-server-git==2026.11.27", "mcp-server-git", "--repository", "/tmp"]
    },
    "context7-remote": {
      "url": "https://mcp.context7.com/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_API_KEY"
      }
    }
  }
}
\`\`\`
`;

    const candidates = extractMcpCandidatesFromReadme(
      readme,
      sampleRepo,
      new Set(['github'])
    );

    expect(candidates).toHaveLength(3);

    const gh = candidates.find((c) => c.slug === 'github')!;
    expect(gh).toMatchObject({
      sourceType: 'npm',
      packageName: '@modelcontextprotocol/server-github',
      canManagedInstall: true,
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github@1.2.0'],
      alreadyInstalled: true,
      defaultEnv: { LOG_LEVEL: 'info' },
    });
    expect(gh.envSchema).toEqual([
      {
        key: 'GITHUB_PERSONAL_ACCESS_TOKEN',
        required: true,
        secret: true,
        description: '示例占位符: <YOUR_TOKEN>',
      },
      {
        key: 'LOG_LEVEL',
        required: false,
        secret: false,
        description: undefined,
      },
    ]);

    const git = candidates.find((c) => c.slug === 'git-helper')!;
    expect(git).toMatchObject({
      sourceType: 'pypi',
      packageName: 'mcp-server-git',
      canManagedInstall: true,
      transport: 'stdio',
      command: 'uvx',
      alreadyInstalled: false,
    });

    const remote = candidates.find((c) => c.slug === 'context7-remote')!;
    expect(remote).toMatchObject({
      sourceType: 'local',
      canManagedInstall: false,
      transport: 'streamable_http',
      url: 'https://mcp.context7.com/mcp',
      headers: { Authorization: 'Bearer YOUR_API_KEY' },
    });
  });

  it('3. supports direct owner/repo query and extracts root package.json & pyproject.toml without duplicating README packages', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === 'https://api.github.com/repos/acme/dual-mcp') {
          return new Response(
            JSON.stringify({
              full_name: 'acme/dual-mcp',
              name: 'dual-mcp',
              owner: { login: 'acme' },
              description: 'Dual package MCP',
              stargazers_count: 88,
              default_branch: 'main',
              updated_at: '2026-12-10T00:00:00Z',
              html_url: 'https://github.com/acme/dual-mcp',
            }),
            { status: 200 }
          );
        }
        if (url.includes('/contents/README.md?')) {
          return b64Json(
            '```json\n{"mcpServers":{"dual":{"command":"npx","args":["-y","@acme/dual-mcp"]}}}\n```',
            'https://github.com/acme/dual-mcp/blob/main/README.md'
          );
        }
        if (url.includes('/contents/package.json?')) {
          return b64Json(
            JSON.stringify({
              name: '@acme/dual-mcp',
              description: 'Same package as README',
              bin: { 'dual-mcp': 'dist/index.js' },
            })
          );
        }
        if (url.includes('/contents/pyproject.toml?')) {
          return b64Json(
            '[project]\nname = "acme-dual-py"\ndescription = "Python MCP"\n\n[project.scripts]\nacme-dual-py = "acme:main"\n'
          );
        }
        return new Response('Not Found', { status: 404 });
      })
    );

    const res = await searchGitHubMcps(
      { query: 'https://github.com/acme/dual-mcp', mode: 'mcp' },
      { installedSlugs: new Set(['acme-dual-py']) }
    );

    expect(res.directInspect).toBeDefined();
    expect(res.directInspect!.candidates).toHaveLength(2);
    expect(res.directInspect!.candidates[0]).toMatchObject({
      detectedFrom: 'readme',
      sourceType: 'npm',
      packageName: '@acme/dual-mcp',
      alreadyInstalled: false,
    });
    expect(res.directInspect!.candidates[1]).toMatchObject({
      detectedFrom: 'pyproject',
      sourceType: 'pypi',
      packageName: 'acme-dual-py',
      alreadyInstalled: true,
    });
  });

  it('4. falls back to monorepo sub-manifests when root README and manifests yield no candidates', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === 'https://api.github.com/repos/org/mcp-monorepo') {
          return new Response(
            JSON.stringify({
              full_name: 'org/mcp-monorepo',
              name: 'mcp-monorepo',
              owner: { login: 'org' },
              description: 'Monorepo',
              stargazers_count: 999,
              default_branch: 'main',
              updated_at: '2026-12-10T00:00:00Z',
              html_url: 'https://github.com/org/mcp-monorepo',
            }),
            { status: 200 }
          );
        }
        if (url.includes('/contents/README.md?')) {
          return b64Json('# Monorepo\nSee subdirectories for servers.');
        }
        if (url.includes('/git/trees/main?recursive=1')) {
          return new Response(
            JSON.stringify({
              tree: [
                { path: 'src/fetch/pyproject.toml', type: 'blob' },
                { path: 'src/filesystem/package.json', type: 'blob' },
                { path: 'src/docs/package.json', type: 'blob' },
              ],
            }),
            { status: 200 }
          );
        }
        if (url.includes('/contents/src/fetch/pyproject.toml?')) {
          return b64Json(
            '[project]\nname = "mcp-server-fetch"\ndescription = "Fetch MCP"\n\n[project.scripts]\nmcp-server-fetch = "mcp_server_fetch:main"\n'
          );
        }
        if (url.includes('/contents/src/filesystem/package.json?')) {
          return b64Json(
            JSON.stringify({
              name: '@org/server-filesystem',
              description: 'Filesystem MCP',
              bin: 'dist/index.js',
            })
          );
        }
        if (url.includes('/contents/src/docs/package.json?')) {
          // No bin field -> ignored
          return b64Json(JSON.stringify({ name: 'docs-site', private: true }));
        }
        return new Response('Not Found', { status: 404 });
      })
    );

    const inspected = await inspectGitHubMcpRepo(
      { owner: 'org', repo: 'mcp-monorepo' },
      { installedSlugs: new Set() }
    );

    expect(inspected.candidates).toHaveLength(2);
    expect(inspected.candidates.map((c) => `${c.detectedFrom}:${c.sourceType}:${c.packageName}`)).toEqual([
      'monorepo:pypi:mcp-server-fetch',
      'monorepo:npm:@org/server-filesystem',
    ]);
  });
});
