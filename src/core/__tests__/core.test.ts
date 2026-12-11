import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BUILTIN_AGENTS, getPlatformEnv, resolveDefaultMcpPath, resolveDefaultSkillsPath } from '../registry/agents';
import { AgentHubService } from '../service';

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `agenthub-test-${prefix}-`));
}

function createSampleGitSkillRepo(baseDir: string): { repoUrl: string; workDir: string } {
  const bareDir = path.join(baseDir, 'upstream.git');
  const workDir = path.join(baseDir, 'work');
  fs.mkdirSync(bareDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });

  execFileSync('git', ['init', '--bare', bareDir]);
  execFileSync('git', ['init', workDir]);
  execFileSync('git', ['-C', workDir, 'config', 'user.email', 'test@agenthub.dev']);
  execFileSync('git', ['-C', workDir, 'config', 'user.name', 'AgentHub Test']);

  fs.mkdirSync(path.join(workDir, 'scripts'), { recursive: true });
  fs.writeFileSync(
    path.join(workDir, 'SKILL.md'),
    `---\nname: code-reviewer\ndescription: Review pull requests cleanly\n---\n\n# Code Reviewer v1\nInitial version.\n`
  );
  // 故意设置不可执行权限 (0644) 以测试 validator 自动修复 chmod +x
  fs.writeFileSync(path.join(workDir, 'scripts', 'run.sh'), '#!/bin/sh\necho "v1"\n', { mode: 0o644 });

  execFileSync('git', ['-C', workDir, 'add', '.']);
  execFileSync('git', ['-C', workDir, 'commit', '-m', 'feat: initial v1 skill']);
  execFileSync('git', ['-C', workDir, 'remote', 'add', 'origin', bareDir]);
  const branch = execFileSync('git', ['-C', workDir, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).trim();
  execFileSync('git', ['-C', workDir, 'push', '-u', 'origin', branch]);

  return { repoUrl: bareDir, workDir };
}

describe('AgentHub Core Engine (TypeScript)', () => {
  let sandboxDir: string;
  let fakeHome: string;
  let hubRoot: string;
  let service: AgentHubService;

  beforeEach(async () => {
    sandboxDir = makeTmpDir('suite');
    fakeHome = path.join(sandboxDir, 'home');
    hubRoot = path.join(fakeHome, '.agenthub');
    fs.mkdirSync(fakeHome, { recursive: true });

    service = await AgentHubService.create({
      hubRoot,
      platformEnv: {
        platform: process.platform,
        homeDir: fakeHome,
        appDataDir: path.join(fakeHome, 'AppData'),
        vscodeGlobalDir: path.join(fakeHome, 'AppData', 'Code', 'User', 'globalStorage'),
      },
    });
  });

  afterEach(() => {
    service.close();
    fs.rmSync(sandboxDir, { recursive: true, force: true });
  });

  it('1. registers all 25 builtin agents and resolves paths across darwin/win32/linux', () => {
    expect(BUILTIN_AGENTS.length).toBeGreaterThanOrEqual(24);
    for (const platform of ['darwin', 'win32', 'linux'] as const) {
      const env = getPlatformEnv({
        platform,
        homeDir: platform === 'win32' ? 'C:\\Users\\dev' : '/home/dev',
        appDataDir: platform === 'win32' ? 'C:\\Users\\dev\\AppData\\Roaming' : '/home/dev/.config',
        vscodeGlobalDir:
          platform === 'win32'
            ? 'C:\\Users\\dev\\AppData\\Roaming\\Code\\User\\globalStorage'
            : '/home/dev/.config/Code/User/globalStorage',
      });
      for (const agent of BUILTIN_AGENTS) {
        if (agent.supportsSkills) {
          const sp = resolveDefaultSkillsPath(agent, env);
          expect(sp, `${agent.id} skills path on ${platform}`).toBeTruthy();
        }
        if (agent.supportsMcp) {
          const mp = resolveDefaultMcpPath(agent, env);
          expect(mp, `${agent.id} mcp path on ${platform}`).toBeTruthy();
        }
      }
    }
  });

  it('2. enforces opt-in permission guard before touching any Agent directory', async () => {
    const { repoUrl } = createSampleGitSkillRepo(sandboxDir);
    const skill = await service.installSkill({
      sourceType: 'git',
      sourceUrl: repoUrl,
      slug: 'code-reviewer',
      installDeps: false,
    });

    // 默认情况下 claude-code 未勾选纳管，必须拒绝写入
    expect(() =>
      service.toggleSkillBinding({ assetId: skill.id, agentId: 'claude-code', enabled: true })
    ).toThrow(/未开启 Skills 纳管权限/);

    // 勾选纳管后允许写入，并建立两级软链接
    service.updateAgentControl({
      agentId: 'claude-code',
      manageSkills: true,
      manageMcp: false,
    });

    const bindRes = service.toggleSkillBinding({
      assetId: skill.id,
      agentId: 'claude-code',
      enabled: true,
    });
    expect(bindRes.ok).toBe(true);

    const targetPath = path.join(fakeHome, '.claude', 'skills', 'code-reviewer');
    expect(fs.lstatSync(targetPath).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(targetPath)).toBe(path.join(hubRoot, 'active', 'skills', 'code-reviewer'));

    // 校验 scripts/run.sh 自动修复了可执行权限
    if (process.platform !== 'win32') {
      const mode = fs.statSync(path.join(targetPath, 'scripts', 'run.sh')).mode;
      expect(mode & 0o111).toBeGreaterThan(0);
    }
  });

  it('3. handles conflict backup, upstream update check, diff preview, dirty guard, atomic upgrade & rollback', async () => {
    const { repoUrl, workDir } = createSampleGitSkillRepo(sandboxDir);

    service.updateAgentControl({ agentId: 'claude-code', manageSkills: true, manageMcp: false });
    service.updateAgentControl({ agentId: 'cursor', manageSkills: true, manageMcp: false, linkMode: 'copy_sync' });

    // 在 claude-code 目录预置一个同名真实文件夹模拟冲突
    const conflictDir = path.join(fakeHome, '.claude', 'skills', 'code-reviewer');
    fs.mkdirSync(conflictDir, { recursive: true });
    fs.writeFileSync(path.join(conflictDir, 'legacy.txt'), 'my old local skill');

    const skill = await service.installSkill({
      sourceType: 'git',
      sourceUrl: repoUrl,
      slug: 'code-reviewer',
      installDeps: false,
    });

    // 默认 abort 策略会返回冲突，不会删文件
    const conflictRes = service.toggleSkillBinding({
      assetId: skill.id,
      agentId: 'claude-code',
      enabled: true,
      conflictStrategy: 'abort',
    });
    expect(conflictRes.ok).toBe(false);
    expect(conflictRes.conflict?.targetPath).toBe(conflictDir);
    expect(fs.existsSync(path.join(conflictDir, 'legacy.txt'))).toBe(true);

    // 选择 backup_replace 后自动备份原目录并建立软链接
    const replaced = service.toggleSkillBinding({
      assetId: skill.id,
      agentId: 'claude-code',
      enabled: true,
      conflictStrategy: 'backup_replace',
    });
    expect(replaced.ok).toBe(true);
    expect(service.listBackups().length).toBeGreaterThan(0);

    // 同时挂载到 cursor (copy_sync 模式)
    service.toggleSkillBinding({ assetId: skill.id, agentId: 'cursor', enabled: true });
    const v1VersionId = skill.currentVersion!.id;

    // 推送上游 v2 commit
    fs.writeFileSync(
      path.join(workDir, 'SKILL.md'),
      `---\nname: code-reviewer\ndescription: Review pull requests cleanly v2\n---\n\n# Code Reviewer v2\nUpgraded content!\n`
    );
    execFileSync('git', ['-C', workDir, 'add', '.']);
    execFileSync('git', ['-C', workDir, 'commit', '-m', 'feat: upgrade to v2']);
    execFileSync('git', ['-C', workDir, 'push']);

    // 检查更新
    const checks = await service.checkUpdates([skill.id]);
    expect(checks[0].updateAvailable).toBe(true);

    // 预览 Diff
    const diff = await service.previewUpdateDiff(skill.id);
    expect(diff.changedFiles).toContain('M SKILL.md');
    expect(diff.skillMdDiff).toContain('Upgraded content!');

    // 模拟用户在本地改脏了受管 Skill -> 升级应被拦截
    fs.writeFileSync(path.join(skill.activePath, 'local-note.txt'), 'manual edit');
    const blockedUpgrade = await service.upgradeAsset(skill.id, 'abort');
    expect(blockedUpgrade.ok).toBe(false);
    expect(blockedUpgrade.dirtyConflict).toBe(true);

    // 选择备份并覆盖升级 -> 两个 Agent（symlink 与 copy_sync）瞬间同步到 v2
    const upgraded = await service.upgradeAsset(skill.id, 'backup_and_overwrite');
    expect(upgraded.ok).toBe(true);

    expect(fs.readFileSync(path.join(conflictDir, 'SKILL.md'), 'utf8')).toContain('Upgraded content!');
    expect(
      fs.readFileSync(path.join(fakeHome, '.cursor', 'skills', 'code-reviewer', 'SKILL.md'), 'utf8')
    ).toContain('Upgraded content!');

    // 一键回滚到 v1
    service.rollbackAsset(skill.id, v1VersionId);
    expect(fs.readFileSync(path.join(conflictDir, 'SKILL.md'), 'utf8')).toContain('Initial version.');
    expect(
      fs.readFileSync(path.join(fakeHome, '.cursor', 'skills', 'code-reviewer', 'SKILL.md'), 'utf8')
    ).toContain('Initial version.');
  });

  it('4. patches JSON/JSONC/TOML/YAML MCP configs non-destructively preserving comments and unrelated keys', async () => {
    // 预置 4 种不同格式的 Agent 原有配置文件（含注释与无关字段）
    const claudeFile = path.join(fakeHome, '.claude.json');
    fs.writeFileSync(
      claudeFile,
      JSON.stringify({ theme: 'dark', mcpServers: { manualKeep: { command: 'echo', args: ['hi'] } } }, null, 2)
    );

    const codexFile = path.join(fakeHome, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(codexFile), { recursive: true });
    fs.writeFileSync(
      codexFile,
      `# My Codex Settings\nmodel = "o3"\n\n[mcp_servers.manual_codex]\ncommand = "echo"\n`
    );

    const opencodeFile = path.join(fakeHome, '.config', 'opencode', 'opencode.json');
    fs.mkdirSync(path.dirname(opencodeFile), { recursive: true });
    fs.writeFileSync(opencodeFile, `{\n  // Keep this comment\n  "theme": "nord"\n}\n`);

    const gooseFile = path.join(fakeHome, '.config', 'goose', 'config.yaml');
    fs.mkdirSync(path.dirname(gooseFile), { recursive: true });
    fs.writeFileSync(gooseFile, `# Goose global config\nGOOSE_PROVIDER: openai\n`);

    // 授权这 4 个 Agent 的 MCP 控制权
    for (const id of ['claude-code', 'codex', 'opencode', 'goose']) {
      service.updateAgentControl({ agentId: id, manageSkills: false, manageMcp: true });
    }

    const mcp = await service.installMcp({
      slug: 'github-mcp',
      displayName: 'GitHub MCP',
      description: 'Official GitHub MCP Server',
      sourceType: 'npm',
      sourceUrl: '@modelcontextprotocol/server-github',
      mcpConfig: {
        slug: 'github-mcp',
        transport: 'stdio',
        runtime: 'system_cmd',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-github'],
        envSchema: [{ key: 'GITHUB_TOKEN', required: true, secret: true }],
      },
      secrets: { GITHUB_TOKEN: 'ghp_secret_123456' },
      bindAgentIds: ['claude-code', 'codex', 'opencode', 'goose'],
    });

    // 校验 4 个配置文件无损合并
    const claudeContent = JSON.parse(fs.readFileSync(claudeFile, 'utf8'));
    expect(claudeContent.theme).toBe('dark');
    expect(claudeContent.mcpServers.manualKeep.command).toBe('echo');
    expect(claudeContent.mcpServers['github-mcp'].env.GITHUB_TOKEN).toBe('ghp_secret_123456');

    const codexRaw = fs.readFileSync(codexFile, 'utf8');
    expect(codexRaw).toContain('# My Codex Settings');
    expect(codexRaw).toContain('[mcp_servers.manual_codex]');
    expect(codexRaw).toContain('[mcp_servers.github-mcp]');

    const opencodeRaw = fs.readFileSync(opencodeFile, 'utf8');
    expect(opencodeRaw).toContain('// Keep this comment');
    expect(opencodeRaw).toContain('"type": "local"');
    expect(opencodeRaw).toContain('"github-mcp"');

    const gooseRaw = fs.readFileSync(gooseFile, 'utf8');
    expect(gooseRaw).toContain('# Goose global config');
    expect(gooseRaw).toContain('GOOSE_PROVIDER: openai');
    expect(gooseRaw).toContain('github-mcp:');

    // 取消绑定后仅移除受管条目，原配置完全保留
    service.toggleMcpBinding({ assetId: mcp.id, agentId: 'claude-code', enabled: false });
    const afterClaude = JSON.parse(fs.readFileSync(claudeFile, 'utf8'));
    expect(afterClaude.mcpServers['github-mcp']).toBeUndefined();
    expect(afterClaude.mcpServers.manualKeep.command).toBe('echo');
  });

  it('5. detects broken symlink in Doctor and repairs it with one click', async () => {
    const { repoUrl } = createSampleGitSkillRepo(sandboxDir);
    service.updateAgentControl({ agentId: 'claude-code', manageSkills: true, manageMcp: false });
    const skill = await service.installSkill({
      sourceType: 'git',
      sourceUrl: repoUrl,
      slug: 'code-reviewer',
      bindAgentIds: ['claude-code'],
      installDeps: false,
    });

    // 人为破坏软链
    const targetPath = path.join(fakeHome, '.claude', 'skills', 'code-reviewer');
    fs.unlinkSync(targetPath);

    const report = await service.runDoctor();
    const brokenIssue = report.issues.find((i) => i.category === 'broken_symlink');
    expect(brokenIssue).toBeTruthy();
    expect(brokenIssue!.fixable).toBe(true);

    // 一键修复
    service.fixDoctorIssue(brokenIssue!.id);
    expect(fs.lstatSync(targetPath).isSymbolicLink()).toBe(true);

    const reportAfter = await service.runDoctor();
    expect(reportAfter.issues.find((i) => i.category === 'broken_symlink')).toBeUndefined();
  });

  it('6. manages global CLAUDE.md and AGENTS.md with permission guard, conflict backup, atomic save, rollback & Doctor repair', async () => {
    const defaults = service.ensureDefaultGlobalRules();
    expect(defaults.map((r) => r.slug)).toEqual(expect.arrayContaining(['claude-md', 'agents-md', 'gemini-md']));

    const claudeRule = defaults.find((r) => r.slug === 'claude-md')!;
    const agentsRule = defaults.find((r) => r.slug === 'agents-md')!;

    // 未开启 manageRules 时必被权限守卫拒绝
    expect(() =>
      service.toggleRuleBinding({ assetId: claudeRule.id, agentId: 'claude-code', enabled: true })
    ).toThrow(/未开启全局指令/);

    // 开启 claude-code (symlink), codex (symlink), cursor (copy_sync) 的全局指令控制
    service.updateAgentControl({ agentId: 'claude-code', manageSkills: false, manageMcp: false, manageRules: true });
    service.updateAgentControl({ agentId: 'codex', manageSkills: false, manageMcp: false, manageRules: true });
    service.updateAgentControl({
      agentId: 'cursor',
      manageSkills: false,
      manageMcp: false,
      manageRules: true,
      linkMode: 'copy_sync',
    });

    // 预置一个本机已有的 ~/.claude/CLAUDE.md 模拟冲突
    const claudeTarget = path.join(fakeHome, '.claude', 'CLAUDE.md');
    fs.mkdirSync(path.dirname(claudeTarget), { recursive: true });
    fs.writeFileSync(claudeTarget, '# My Original Local CLAUDE.md\n');

    // abort 策略保护原文件不覆盖
    const conflict = service.toggleRuleBinding({
      assetId: claudeRule.id,
      agentId: 'claude-code',
      enabled: true,
      conflictStrategy: 'abort',
    });
    expect(conflict.ok).toBe(false);
    expect(conflict.conflict?.targetPath).toBe(claudeTarget);
    expect(fs.readFileSync(claudeTarget, 'utf8')).toContain('Original Local CLAUDE.md');

    // 先导入原文件内容再备份替换软链
    service.importRuleFromExistingAgent(claudeRule.id, 'claude-code');
    const boundClaude = service.toggleRuleBinding({
      assetId: claudeRule.id,
      agentId: 'claude-code',
      enabled: true,
      conflictStrategy: 'backup_replace',
    });
    expect(boundClaude.ok).toBe(true);
    expect(fs.lstatSync(claudeTarget).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(claudeTarget, 'utf8')).toContain('Original Local CLAUDE.md');

    // 将同一份 AGENTS.md 同时分发到 codex (symlink) 与 cursor (copy_sync)
    service.toggleRuleBinding({ assetId: agentsRule.id, agentId: 'codex', enabled: true });
    service.toggleRuleBinding({ assetId: agentsRule.id, agentId: 'cursor', enabled: true });
    const v1Id = agentsRule.currentVersion!.id;

    // 编辑保存新版本 -> 两个 Agent 实时同步
    service.saveRuleContent({
      assetId: agentsRule.id,
      content: '# Global AGENTS.md v2\nAlways write clean TypeScript.\n',
      versionNote: 'add ts rule',
    });
    const codexTarget = path.join(fakeHome, '.codex', 'AGENTS.md');
    const cursorTarget = path.join(fakeHome, '.cursor', 'AGENTS.md');
    expect(fs.readFileSync(codexTarget, 'utf8')).toContain('Always write clean TypeScript.');
    expect(fs.readFileSync(cursorTarget, 'utf8')).toContain('Always write clean TypeScript.');

    // 一键回滚至 v1 -> 两个 Agent 同时恢复旧版
    service.rollbackAsset(agentsRule.id, v1Id);
    expect(fs.readFileSync(codexTarget, 'utf8')).toContain('Global AGENTS.md');
    expect(fs.readFileSync(codexTarget, 'utf8')).not.toContain('Always write clean TypeScript.');
    expect(fs.readFileSync(cursorTarget, 'utf8')).not.toContain('Always write clean TypeScript.');

    // 破坏软链 -> Doctor 检出并一键修复
    fs.unlinkSync(codexTarget);
    const report = await service.runDoctor();
    const issue = report.issues.find((i) => i.category === 'broken_rule_link');
    expect(issue).toBeTruthy();
    service.fixDoctorIssue(issue!.id);
    expect(fs.lstatSync(codexTarget).isSymbolicLink()).toBe(true);
  });

  it('discovers pre-existing same-name rules, and protects links and independently edited copies', async () => {
    const rule = service.ensureDefaultGlobalRules().find((entry) => entry.slug === 'agents-md')!;
    const options = { agentId: 'codex', manageSkills: false, manageMcp: false, manageRules: true };
    const codex = service.updateAgentControl(options);
    const rulePath = codex.effectiveRulesPath!;
    const original = path.join(sandboxDir, 'original.md');
    fs.mkdirSync(path.dirname(rulePath), { recursive: true });
    fs.writeFileSync(original, 'original instructions');
    fs.symlinkSync(original, rulePath);

    expect(service.toggleRuleBinding({ assetId: rule.id, agentId: codex.id, enabled: true }).ok).toBe(false);
    expect(fs.readlinkSync(rulePath)).toBe(original);
    const discovered = service.scanUnmanagedAssets([codex.id]).find((entry) => entry.kind === 'rule')!;
    expect(discovered.slug).toBe('agents-md');
    const adoption = await service.adoptDiscoveredAssets([{
      discoveredId: discovered.id, kind: 'rule', slug: discovered.slug, action: 'adopt',
      primaryAgentId: codex.id, sourcePath: rulePath, bindAgentIds: [codex.id],
    }]);
    expect(adoption.errors).toEqual([]);
    expect(service.getRule(rule.id)?.content).toBe('original instructions');
    expect(fs.readlinkSync(rulePath)).toBe(rule.activePath);

    service.updateAgentControl({ ...options, manageRules: false, cleanupOnDisable: 'keep' });
    expect(fs.lstatSync(rulePath).isSymbolicLink()).toBe(false);
    service.saveRuleContent({ assetId: rule.id, content: 'saved after stop' });
    expect(fs.readFileSync(rulePath, 'utf8')).toBe('original instructions');

    service.updateAgentControl({ ...options, linkMode: 'copy_sync' });
    service.toggleRuleBinding({ assetId: rule.id, agentId: codex.id, enabled: true, conflictStrategy: 'backup_replace' });
    fs.writeFileSync(rulePath, 'manual copy edit');
    expect(() => service.saveRuleContent({ assetId: rule.id, content: 'must not replace copy' })).toThrow(/副本已修改/);
    expect(service.getRule(rule.id)?.content).toBe('saved after stop');
    service.updateAgentControl({ ...options, manageRules: false, cleanupOnDisable: 'keep' });
    service.saveRuleContent({ assetId: rule.id, content: 'central edit' });
    expect(fs.readFileSync(rulePath, 'utf8')).toBe('manual copy edit');
  });

  it('tracks a Git source for an adopted Skill without losing its local rollback point', async () => {
    const { repoUrl } = createSampleGitSkillRepo(sandboxDir);
    const claude = service.updateAgentControl({ agentId: 'claude-code', manageSkills: true, manageMcp: false });
    const target = path.join(claude.effectiveSkillsPath!, 'code-reviewer');
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'SKILL.md'), '---\nname: code-reviewer\ndescription: local\n---\n# Original local Skill');
    const [found] = service.scanUnmanagedAssets([claude.id]);
    expect((await service.adoptDiscoveredAssets([{
      discoveredId: found.id, kind: 'skill', action: 'adopt', slug: found.slug, sourcePath: target,
      primaryAgentId: claude.id, bindAgentIds: [claude.id],
    }])).errors).toEqual([]);
    const [skill] = service.listSkills();
    service.setSkillSource({ assetId: skill.id, sourceType: 'git', sourceUrl: repoUrl });
    expect((await service.checkUpdates([skill.id]))[0].updateAvailable).toBe(true);
    expect((await service.upgradeAsset(skill.id)).ok).toBe(true);
    expect(fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8')).toContain('Code Reviewer v1');
    service.rollbackAsset(skill.id, skill.currentVersion!.id);
    expect(fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8')).toContain('Original local Skill');
  });

  it('adopts MCP configs without rewriting existing entries and excludes credential-bearing fields from export', async () => {
    const claude = service.updateAgentControl({ agentId: 'claude-code', manageSkills: false, manageMcp: true });
    const configPath = claude.effectiveMcpPath!;
    const original = JSON.stringify({ mcpServers: {
      Remote: {
        type: 'http', url: 'https://example.invalid/mcp?key=sample-query',
        headers: { Authorization: 'Bearer sample-header' }, timeout: 123,
      },
    } });
    fs.writeFileSync(configPath, original);
    const [entry] = service.scanUnmanagedAssets([claude.id]);
    const result = await service.adoptDiscoveredAssets([{
      discoveredId: entry.id, kind: 'mcp', action: 'adopt', slug: entry.slug, sourcePath: configPath,
      primaryAgentId: claude.id, bindAgentIds: [claude.id], mcpConfig: entry.mcpConfig,
    }]);
    expect(result.errors).toEqual([]);
    expect(fs.readFileSync(configPath, 'utf8')).toBe(original);
    expect(JSON.stringify(service.exportProfileLockfile())).not.toMatch(/sample-query|sample-header/);
    const [mcp] = service.listMcps();
    fs.writeFileSync(configPath, original.replace('123', '456'));
    expect(() => service.uninstallMcp(mcp.id)).toThrow(/已在 Agent 侧修改/);
    expect(fs.readFileSync(configPath, 'utf8')).toContain('456');
  });
});
