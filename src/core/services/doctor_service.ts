import fs from 'node:fs';
import path from 'node:path';
import type {
  AgentStatusDto,
  DoctorIssueDto,
  DoctorReportDto,
  McpItemDto,
  RuleItemDto,
  SkillItemDto,
} from '../../shared/types';
import { probeRuntimeVersion } from '../detector';
import { detectSkillStubReason, inspectSkillDirLayout } from '../skill_validator';

export interface DoctorServiceDeps {
  listAgents: () => AgentStatusDto[];
  listSkillsResponsive: () => Promise<SkillItemDto[]>;
  listMcpsResponsive: () => Promise<McpItemDto[]>;
  listRules: () => RuleItemDto[];
}

export async function runDoctorDiagnostics(deps: DoctorServiceDeps): Promise<DoctorReportDto> {
  const [git, node, npm, python, uv] = await Promise.all([
    probeRuntimeVersion('git'),
    probeRuntimeVersion('node'),
    probeRuntimeVersion(process.platform === 'win32' ? 'npm.cmd' : 'npm'),
    probeRuntimeVersion('python3'),
    probeRuntimeVersion('uv'),
  ]);

  const issues: DoctorIssueDto[] = [];

  if (!git) {
    issues.push({
      id: 'runtime:git',
      severity: 'error',
      category: 'missing_runtime',
      title: '未检测到 Git',
      description: '从 GitHub / Git 安装和升级 Skills 需要本机安装 git',
      fixable: false,
    });
  }

  // 检查 Universal Skills 重叠提醒
  const agents = deps.listAgents();
  const universalAgent = agents.find((a) => a.id === 'universal-agents');
  if (universalAgent?.manageSkills) {
    const overlapped = agents.filter((a) => a.manageSkills && a.readsUniversalSkills);
    if (overlapped.length > 0) {
      issues.push({
        id: 'universal:overlap',
        severity: 'info',
        category: 'universal_overlap',
        title: 'Universal 目录与专属目录同时启用',
        description: `${overlapped.map((o) => o.name).join('、')} 会自动读取 ~/.agents/skills，建议同一 Skill 不要同时挂载到 Universal 和它们的专属目录`,
        fixable: false,
      });
    }
  }

  // 检查全部 Skills
  const allSkills = await deps.listSkillsResponsive();
  const boundStubSlugs: string[] = [];
  const isolatedStubSlugs: string[] = [];
  const agentSkillStats = new Map<string, { count: number; descChars: number }>();

  for (const skill of allSkills) {
    const layout = inspectSkillDirLayout(skill.activePath);
    if (layout.status === 'empty') {
      issues.push({
        id: `skill_md:${skill.id}`,
        severity: 'warning',
        category: 'missing_skill_md',
        title: `Skill「${skill.slug}」是空目录（无任何文件）`,
        description: `路径 ${skill.activePath} 为空目录，不含 SKILL.md 或任何文件，建议在 Skills 中心清理`,
        fixable: false,
      });
    } else if (layout.status === 'nested_skill_md') {
      const preview =
        layout.nestedPaths.slice(0, 2).join('、') + (layout.nestedPaths.length > 2 ? ' 等' : '');
      issues.push({
        id: `skill_md:${skill.id}`,
        severity: 'warning',
        category: 'missing_skill_md',
        title: `Skill「${skill.slug}」根目录缺少 SKILL.md（子目录中存在）`,
        description: `在子目录中发现 ${preview}，可能是未展开的源码包或整仓；多数 Agent 只识别根目录下的 SKILL.md`,
        fixable: false,
      });
    } else if (layout.status === 'missing_skill_md') {
      issues.push({
        id: `skill_md:${skill.id}`,
        severity: 'warning',
        category: 'missing_skill_md',
        title: `Skill「${skill.slug}」缺少 SKILL.md`,
        description: `路径 ${skill.activePath} 中未找到 SKILL.md，多数 Agent 将忽略该目录`,
        fixable: false,
      });
    }
    const stubReason = skill.stubReason ?? detectSkillStubReason(skill.activePath);
    if (stubReason) {
      if (skill.bindings.length > 0) boundStubSlugs.push(skill.slug);
      else isolatedStubSlugs.push(skill.slug);
    }
    if (skill.isDirty) {
      issues.push({
        id: `dirty:${skill.id}`,
        severity: 'warning',
        category: 'dirty_skill',
        title: `Skill「${skill.slug}」存在本地手动修改`,
        description: '当前目录内容与安装快照不一致，升级前将触发保护确认',
        fixable: false,
      });
    }
    for (const b of skill.bindings) {
      const stat = agentSkillStats.get(b.agentId) ?? { count: 0, descChars: 0 };
      stat.count++;
      stat.descChars += (skill.description ?? '').length;
      agentSkillStats.set(b.agentId, stat);

      if (b.status === 'broken' || b.status === 'conflict') {
        issues.push({
          id: `rebind_skill:${skill.id}:${b.agentId}`,
          severity: 'error',
          category: 'broken_symlink',
          title: `Skill「${skill.slug}」在 ${b.agentId} 的软链接失效 (${b.status})`,
          description: `目标路径 ${b.targetPath} 未正确指向 ${skill.activePath}`,
          fixable: true,
          meta: { assetId: skill.id, agentId: b.agentId },
        });
      }
    }
  }

  // 汇总空壳/占位 Skill 告警
  if (boundStubSlugs.length > 0) {
    const sample = boundStubSlugs.slice(0, 5).join('、') + (boundStubSlugs.length > 5 ? ' 等' : '');
    issues.push({
      id: 'skill_stub:bound',
      severity: 'warning',
      category: 'skill_stub',
      title: `有 ${boundStubSlugs.length} 个空壳/占位 Skill 已挂载到 Agent`,
      description: `检测到 ${sample} 属于目录占位或未完成翻译占位，无法直接执行完整工作流且会消耗上下文预算。请在 Skills 中心筛选「空壳占位」并点击「批量解绑」隔离，或重新安装完整上游。`,
      fixable: false,
    });
  } else if (isolatedStubSlugs.length > 0) {
    issues.push({
      id: 'skill_stub:isolated',
      severity: 'info',
      category: 'skill_stub',
      title: `库内有 ${isolatedStubSlugs.length} 个空壳/占位 Skill 已隔离（未挂载任何 Agent）`,
      description: '它们仅保留在托管库中，不占用各 Agent 上下文预算；如需释放列表空间，可在 Skills 中心筛选「空壳占位」批量卸载。',
      fixable: false,
    });
  }

  // 检查各 Agent 的 Skill 数量 / 上下文描述预算 & 目录内非技能散落文件
  const seenSkillDirs = new Set<string>();
  for (const agent of agents) {
    if (!agent.manageSkills || !agent.supportsSkills) continue;

    if (agent.id !== 'universal-agents') {
      const stat = agentSkillStats.get(agent.id);
      if (stat && (stat.count > 200 || stat.descChars > 30_000)) {
        issues.push({
          id: `context_budget:${agent.id}`,
          severity: 'warning',
          category: 'context_budget',
          title: `${agent.name} 挂载了 ${stat.count} 个 Skills（描述约 ${(stat.descChars / 1000).toFixed(1)}k 字符），超出上下文预算`,
          description: '过多 Skill 描述会被 Agent 自动截断并降低自动触发率。建议在 Skills 中心使用「批量解绑」将该 Agent 精简至 100–200 个高频技能（实体文件保留在托管库，随时可一键恢复）。',
          fixable: false,
        });
      }
    }

    const dir = agent.effectiveSkillsPath;
    if (!dir || !fs.existsSync(dir)) continue;
    let realDir = dir;
    try {
      realDir = fs.realpathSync(dir);
    } catch {
      continue;
    }
    if (seenSkillDirs.has(realDir)) continue;
    seenSkillDirs.add(realDir);

    try {
      const stray: string[] = [];
      for (const name of fs.readdirSync(realDir)) {
        if (name.startsWith('.')) continue;
        const full = path.join(realDir, name);
        try {
          const st = fs.statSync(full);
          if (st.isFile()) stray.push(name);
        } catch {
          // broken symlink is handled by binding checks
        }
      }
      if (stray.length > 0) {
        const preview = stray.slice(0, 4).join('、') + (stray.length > 4 ? ' 等' : '');
        issues.push({
          id: `stray_files:${agent.id}`,
          severity: 'info',
          category: 'stray_files',
          title: `${agent.name} 的 Skills 目录混入了 ${stray.length} 个非技能文件`,
          description: `目录 ${dir} 下存在非目录文件（${preview}），建议移至独立文档目录以保持 Skills 目录整洁。`,
          fixable: false,
        });
      }
    } catch {
      // ignore unreadable directory
    }
  }

  // 检查全部 MCP
  for (const mcp of await deps.listMcpsResponsive()) {
    for (const envItem of mcp.mcpConfig.envSchema) {
      if (envItem.required && envItem.secret && !mcp.secretKeysSet.includes(envItem.key)) {
        issues.push({
          id: `secret:${mcp.id}:${envItem.key}`,
          severity: 'warning',
          category: 'missing_secret',
          title: `MCP「${mcp.slug}」缺少必填密钥 ${envItem.key}`,
          description: '请在 MCP 中心填写该环境变量密钥并保存同步',
          fixable: false,
        });
      }
    }
    for (const b of mcp.bindings) {
      if (b.status === 'broken') {
        issues.push({
          id: `rebind_mcp:${mcp.id}:${b.agentId}`,
          severity: 'error',
          category: 'config_missing',
          title: `MCP「${mcp.slug}」未出现在 ${b.agentId} 配置文件中`,
          description: `配置文件 ${b.targetPath} 中缺失该受管条目，可一键重新写入`,
          fixable: true,
          meta: { assetId: mcp.id, agentId: b.agentId },
        });
      } else if (b.status === 'dirty') {
        issues.push({
          id: `dirty_mcp:${mcp.id}:${b.agentId}`,
          severity: 'warning',
          category: 'config_missing',
          title: `MCP「${mcp.slug}」在 ${b.agentId} 侧有外部修改`,
          description: `配置文件 ${b.targetPath} 中的条目与上次同步不一致，请在 MCP 服务页面选择「以 Agent 侧配置重新接管」或「备份后覆盖升级」`,
          fixable: false,
          meta: { assetId: mcp.id, agentId: b.agentId },
        });
      }
    }
  }

  // 检查全部全局指令 (CLAUDE.md / AGENTS.md / GEMINI.md)
  for (const rule of deps.listRules()) {
    for (const b of rule.bindings) {
      if (b.status === 'broken' || b.status === 'conflict' || b.status === 'dirty') {
        issues.push({
          id: `rebind_rule:${rule.id}:${b.agentId}`,
          severity: b.status === 'dirty' ? 'warning' : 'error',
          category: 'broken_rule_link',
          title: `全局指令「${rule.displayName}」在 ${b.agentId} 的链接异常 (${b.status})`,
          description: `目标路径 ${b.targetPath} 未正确同步自 ${rule.activePath}`,
          fixable: true,
          meta: { assetId: rule.id, agentId: b.agentId },
        });
      }
    }
  }

  // 按严重级别和类别封顶扣分，避免同类非致命警告把健康分扣成 0
  const categoryPenalty = new Map<string, number>();
  let hasError = false;
  for (const issue of issues) {
    if (issue.severity === 'info') continue;
    if (issue.severity === 'error') hasError = true;
    const key = `${issue.severity}:${issue.category}`;
    const step = issue.severity === 'error' ? 18 : 5;
    const cap = issue.severity === 'error' ? 54 : 15;
    categoryPenalty.set(key, Math.min(cap, (categoryPenalty.get(key) ?? 0) + step));
  }
  const penalty = Array.from(categoryPenalty.values()).reduce((acc, v) => acc + v, 0);
  const rawScore = Math.max(0, 100 - penalty);
  const score = hasError ? rawScore : Math.max(60, rawScore);

  return {
    score,
    checkedAt: new Date().toISOString(),
    runtimes: { git, node, npm, python, uv },
    issues,
  };
}
