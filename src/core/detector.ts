import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { AgentDefinition, DiscoveredAssetDto } from '../shared/types';
import {
  expandPathTemplate,
  type PlatformEnv,
} from './registry/agents';
import { readExistingMcpEntries, type McpPatchTarget } from './mcp_patcher';
import { readSkillMetadataSync } from './skill_validator';
import { sanitizeSlug } from './sources';

const execFileAsync = promisify(execFile);

/**
 * 只读探测某个内置 Agent 是否已安装在本机
 */
export async function detectAgentInstalled(def: AgentDefinition, env: PlatformEnv): Promise<boolean> {
  const pathList =
    def.detectPaths?.[env.platform as 'darwin' | 'win32' | 'linux'] ??
    def.detectPaths?.linux ??
    [];

  for (const tpl of pathList) {
    const expanded = expandPathTemplate(tpl, env);
    if (expanded && fs.existsSync(expanded)) {
      return true;
    }
  }

  if (def.detectBinaries && def.detectBinaries.length > 0) {
    for (const bin of def.detectBinaries) {
      if (await isBinaryOnPath(bin)) {
        return true;
      }
    }
  }
  return false;
}

export async function isBinaryOnPath(bin: string): Promise<boolean> {
  const cmd = process.platform === 'win32' ? 'where' : 'which';
  try {
    await execFileAsync(cmd, [bin], { timeout: 3_000 });
    return true;
  } catch {
    return false;
  }
}

export async function probeRuntimeVersion(bin: string, args = ['--version']): Promise<string | null> {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, { timeout: 5_000 });
    const line = (stdout || stderr).trim().split('\n')[0];
    return line || null;
  } catch {
    return null;
  }
}

/**
 * 扫描已勾选 Agent 目录里的存量 Skills & MCP（排除已被 AgentHub 托管的软链接和条目）
 */
export function scanUnmanagedAssetsInAgents(params: {
  agents: Array<{
    id: string;
    name: string;
    manageSkills: boolean;
    manageMcp: boolean;
    manageRules: boolean;
    skillsPath: string | null;
    mcpTarget: McpPatchTarget | null;
    rulesPath: string | null;
  }>;
  hubActiveRoot: string;
  managedTargets: Set<string>;
  computeDirectoryHash?: (dir: string) => string;
}): DiscoveredAssetDto[] {
  const skillMap = new Map<string, DiscoveredAssetDto>();
  const skillByResolvedPath = new Map<string, DiscoveredAssetDto>();
  const skillByContentKey = new Map<string, DiscoveredAssetDto>();
  const mcpMap = new Map<string, DiscoveredAssetDto>();
  const ruleMap = new Map<string, DiscoveredAssetDto>();
  const absHubActive = path.resolve(params.hubActiveRoot);

  for (const agent of params.agents) {
    // 1. 扫描存量 Skills
    if (agent.manageSkills && agent.skillsPath && fs.existsSync(agent.skillsPath)) {
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(agent.skillsPath, { withFileTypes: true });
      } catch {
        entries = [];
      }
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        const full = path.join(agent.skillsPath, entry.name);
        let lstat: fs.Stats;
        try {
          lstat = fs.lstatSync(full);
        } catch {
          continue;
        }
        const isSymlink = lstat.isSymbolicLink();
        if (isSymlink) {
          try {
            const target = path.resolve(path.dirname(full), fs.readlinkSync(full));
            if (target.startsWith(absHubActive + path.sep)) {
              // 已经被 AgentHub 托管的软链，跳过
              continue;
            }
          } catch {
            // broken symlink
          }
        } else if (!lstat.isDirectory()) {
          continue;
        }

        const slug = entry.name;
        if (params.managedTargets.has(JSON.stringify(['skill', full, '']))) continue;

        let resolvedPath: string;
        try {
          resolvedPath = fs.realpathSync(full);
          if (!fs.statSync(resolvedPath).isDirectory()) continue;
        } catch {
          continue;
        }
        const meta = readSkillMetadataSync(full, slug);
        const dirHash = params.computeDirectoryHash ? params.computeDirectoryHash(resolvedPath) : '';
        const contentKey = dirHash ? `skill:content:${sanitizeSlug(slug)}:${dirHash}` : null;
        const pathExisting = skillByResolvedPath.get(resolvedPath);
        const contentExisting =
          !pathExisting && contentKey
            ? skillByContentKey.get(contentKey)
            : undefined;
        // 同一个 Agent 内不要跨路径合并，只合并不同 Agent 下的同内容物理副本
        const existing =
          pathExisting ??
          (contentExisting && !contentExisting.foundInAgents.some((a) => a.agentId === agent.id)
            ? contentExisting
            : undefined);

        if (existing) {
          existing.foundInAgents.push({
            agentId: agent.id,
            agentName: agent.name,
            sourcePath: full,
            isSymlink, resolvedPath,
          });
          skillByResolvedPath.set(resolvedPath, existing);
        } else {
          const key = `skill:${resolvedPath}`;
          const item: DiscoveredAssetDto = {
            id: key,
            kind: 'skill',
            slug,
            displayName: meta.name,
            description: meta.description,
            foundInAgents: [
              {
                agentId: agent.id,
                agentName: agent.name,
                sourcePath: full,
                isSymlink, resolvedPath,
              },
            ],
          };
          skillMap.set(key, item);
          skillByResolvedPath.set(resolvedPath, item);
          if (contentKey && !skillByContentKey.has(contentKey)) {
            skillByContentKey.set(contentKey, item);
          }
        }
      }
    }

    // 2. 扫描存量 MCP
    if (agent.manageMcp && agent.mcpTarget && fs.existsSync(agent.mcpTarget.configPath)) {
      const cfg = agent.mcpTarget.configPath;
      let isSymlink: boolean;
      let resolvedPath: string;
      try {
        isSymlink = fs.lstatSync(cfg).isSymbolicLink();
        resolvedPath = fs.realpathSync(cfg);
      } catch {
        continue;
      }
      const entries = readExistingMcpEntries(agent.mcpTarget);
      for (const spec of entries) {
        if (params.managedTargets.has(JSON.stringify(['mcp', agent.mcpTarget.configPath, spec.slug]))) continue;
        const key = JSON.stringify([agent.mcpTarget.configPath, spec.slug]);
        const existing = mcpMap.get(key);
        if (existing) {
          existing.foundInAgents.push({
            agentId: agent.id,
            agentName: agent.name,
            sourcePath: agent.mcpTarget.configPath,
            isSymlink, resolvedPath,
          });
        } else {
          mcpMap.set(key, {
            id: key,
            kind: 'mcp',
            slug: spec.slug,
            displayName: spec.slug,
            description:
              spec.transport === 'stdio'
                ? `${spec.command ?? ''} ${(spec.args ?? []).join(' ')}`.trim()
                : spec.url ?? '',
            foundInAgents: [
              {
                agentId: agent.id,
                agentName: agent.name,
                sourcePath: agent.mcpTarget.configPath,
                isSymlink, resolvedPath,
              },
            ],
            mcpConfig: spec,
          });
        }
      }
    }

    // 3. 扫描存量全局指令文件 (CLAUDE.md / AGENTS.md / GEMINI.md 等)
    if (agent.manageRules && agent.rulesPath) {
      let lstat: fs.Stats | null = null;
      try {
        lstat = fs.lstatSync(agent.rulesPath);
      } catch {
        lstat = null;
      }
      if (lstat) {
        const isSymlink = lstat.isSymbolicLink();
        let managedByHub = false;
        if (isSymlink) {
          try {
            const target = path.resolve(path.dirname(agent.rulesPath), fs.readlinkSync(agent.rulesPath));
            if (target.startsWith(absHubActive + path.sep)) managedByHub = true;
          } catch {
            // broken symlink
          }
        }
        if (!managedByHub && (isSymlink || lstat.isFile())
          && !params.managedTargets.has(JSON.stringify(['rule', agent.rulesPath, '']))) {
          const baseName = path.basename(agent.rulesPath);
          const slug = baseName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || `${agent.id}-rules`;
          {
            let preview = '';
            try {
              preview = fs.readFileSync(agent.rulesPath, 'utf8').trim().slice(0, 120);
            } catch {
              preview = '';
            }
            const key = `rule:${slug}:${agent.id}`;
            ruleMap.set(key, {
              id: key,
              kind: 'rule',
              slug,
              displayName: `${baseName}（来自 ${agent.name}）`,
              description: preview || agent.rulesPath,
              foundInAgents: [
                {
                  agentId: agent.id,
                  agentName: agent.name,
                  sourcePath: agent.rulesPath,
                  isSymlink,
                },
              ],
            });
          }
        }
      }
    }
  }

  return [...skillMap.values(), ...mcpMap.values(), ...ruleMap.values()];
}
