import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { DiscoveredAssetDto } from '../../shared/types';
import { AgentHubService } from '../service';

let root: string;
let service: AgentHubService;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-restore-test-'));
  service = await AgentHubService.create({ hubRoot: path.join(root, 'hub'), platformEnv: { homeDir: root } });
});
afterEach(() => {
  service.close();
  fs.rmSync(root, { recursive: true, force: true });
});

function adopt(entries: DiscoveredAssetDto[]) {
  return service.adoptDiscoveredAssets(entries.map((item) => ({
    discoveredId: item.id, kind: item.kind, slug: item.slug, action: 'adopt' as const,
    primaryAgentId: item.foundInAgents[0].agentId, sourcePath: item.foundInAgents[0].sourcePath,
    bindAgentIds: item.foundInAgents.map((location) => location.agentId),
    mcpConfig: item.mcpConfig, entries: item.foundInAgents,
  })));
}

it('shares different Agent links to one directory and restores their original relative targets', async () => {
  const source = path.join(root, 'upstream', 'fixture');
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(path.join(source, 'SKILL.md'), '# Real source');
  const agents = ['codex', 'claude-code'].map((id) => service.updateAgentControl({
    agentId: id, manageSkills: true, manageMcp: false,
  }));
  const paths = agents.map((agent, i) => path.join(agent.effectiveSkillsPath!, `shortcut-${i}`));
  const targets = paths.map((target) => path.relative(path.dirname(target), source));
  for (const [i, target] of paths.entries()) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.symlinkSync(targets[i], target, 'dir');
  }
  const found = service.scanUnmanagedAssets().filter((entry) => entry.kind === 'skill');
  expect(found).toHaveLength(1);
  expect(found[0].foundInAgents).toHaveLength(2);
  const result = await adopt(found);
  expect(result).toEqual({ adoptedCount: 1, skippedCount: 0, errors: [] });
  const [skill] = service.listSkills();
  expect(skill.bindings).toHaveLength(2);
  expect(paths.map((p) => fs.readlinkSync(p))).toEqual([skill.activePath, skill.activePath]);
  expect(await service.restoreAgentControl(agents[0].id, 'skill')).toEqual({ restored: 1, disabled: true, issues: [] });
  expect(fs.readlinkSync(paths[0])).toBe(targets[0]);
  expect(fs.readlinkSync(paths[1])).toBe(skill.activePath);
  expect(await service.restoreAgentControl(agents[1].id, 'skill')).toEqual({ restored: 1, disabled: true, issues: [] });
  expect(fs.readlinkSync(paths[1])).toBe(targets[1]);
  expect(fs.readFileSync(path.join(source, 'SKILL.md'), 'utf8')).toBe('# Real source');
});

it('restores original directory content and mode, and reports replaced Agent targets without overwriting them', async () => {
  const agent = service.updateAgentControl({ agentId: 'codex', manageSkills: true, manageMcp: false });
  for (const name of ['real-original', 'conflict']) {
    const target = path.join(agent.effectiveSkillsPath!, name);
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'SKILL.md'), `Original ${name}`, { mode: 0o600 });
  }
  expect((await adopt(service.scanUnmanagedAssets())).errors).toEqual([]);
  const original = path.join(agent.effectiveSkillsPath!, 'real-original');
  const conflict = path.join(agent.effectiveSkillsPath!, 'conflict');
  fs.unlinkSync(conflict);
  fs.mkdirSync(conflict);
  fs.writeFileSync(path.join(conflict, 'SKILL.md'), 'my local changes');
  const result = await service.restoreAgentControl(agent.id, 'skill');
  expect(result.restored).toBe(1);
  expect(result.disabled).toBe(false);
  expect(result.issues[0]).toMatchObject({ targetPath: conflict });
  expect(fs.lstatSync(original).isDirectory()).toBe(true);
  expect(fs.readFileSync(path.join(original, 'SKILL.md'), 'utf8')).toBe('Original real-original');
  expect(fs.statSync(path.join(original, 'SKILL.md')).mode & 0o777).toBe(0o600);
  expect(fs.readFileSync(path.join(conflict, 'SKILL.md'), 'utf8')).toBe('my local changes');
  expect(service.getAgentStatus(agent.id)?.manageSkills).toBe(true);
});

it('preserves shared MCP links, restores the exact original configuration, and retains unrelated later edits', async () => {
  const real = path.join(root, 'original-mcp.json');
  const alias = path.join(root, 'agent-mcp.json');
  const initial = '{\n   "mcpServers": {"remote": {"url": "https://original.invalid"}}\n}\n';
  fs.writeFileSync(real, initial, { mode: 0o600 });
  fs.symlinkSync(path.basename(real), alias);
  const agent = service.addCustomAgent({ name: 'External Agent', mcpPath: alias });
  const found = service.scanUnmanagedAssets([agent.id]);
  expect(found[0].foundInAgents[0]).toMatchObject({ isSymlink: true, resolvedPath: fs.realpathSync(real) });
  expect((await adopt(found)).errors).toEqual([]);
  let [remote] = service.listMcps();
  service.updateMcpConfig({ assetId: remote.id, mcpConfig: { ...remote.mcpConfig, url: 'https://managed.invalid' } });
  expect(fs.readlinkSync(alias)).toBe(path.basename(real));
  expect(fs.readFileSync(real, 'utf8')).toContain('managed.invalid');
  expect(await service.restoreAgentControl(agent.id, 'mcp')).toEqual({ restored: 1, disabled: true, issues: [] });
  expect(fs.readFileSync(real, 'utf8')).toBe(initial);
  expect(fs.statSync(real).mode & 0o777).toBe(0o600);

  service.updateAgentControl({ agentId: agent.id, manageSkills: false, manageMcp: true });
  expect((await adopt(service.scanUnmanagedAssets([agent.id]))).errors).toEqual([]);
  remote = service.listMcps().find((row) => row.bindings.length > 0)!;
  service.updateMcpConfig({ assetId: remote.id, mcpConfig: { ...remote.mcpConfig, url: 'https://managed.invalid' } });
  const after = JSON.parse(fs.readFileSync(real, 'utf8'));
  after.userSetting = 'local edit retained';
  fs.writeFileSync(real, JSON.stringify(after));
  expect(await service.restoreAgentControl(agent.id, 'mcp')).toEqual({ restored: 1, disabled: true, issues: [] });
  expect(JSON.parse(fs.readFileSync(real, 'utf8'))).toEqual({
    mcpServers: { remote: { url: 'https://original.invalid' } }, userSetting: 'local edit retained',
  });
  expect(fs.readlinkSync(alias)).toBe(path.basename(real));
});

it('uses a custom snapshot directory and restores its entries after returning to the default', async () => {
  const custom = path.join(root, 'archive');
  fs.mkdirSync(custom);
  const probe = path.join(root, 'before.txt');
  fs.writeFileSync(probe, 'default snapshot');
  const previous = service.store.backupPath(probe, 'previous');
  service.store.setSnapshotDirectory(custom);
  expect(service.getSettings().snapshotDirectory).toBe(fs.realpathSync(custom));
  expect(() => service.store.setSnapshotDirectory(probe)).toThrow(/目录/);
  expect(() => service.store.backupPath(root, 'would-recurse')).toThrow(/待备份的目录/);
  const agent = service.updateAgentControl({ agentId: 'codex', manageSkills: true, manageMcp: false });
  const original = path.join(agent.effectiveSkillsPath!, 'original');
  fs.mkdirSync(original, { recursive: true });
  fs.writeFileSync(path.join(original, 'SKILL.md'), '# Restorable');
  expect((await adopt(service.scanUnmanagedAssets())).errors).toEqual([]);
  expect(service.listBackups().some((snapshot) => snapshot.fullPath.startsWith(fs.realpathSync(custom) + path.sep))).toBe(true);

  service.store.setSnapshotDirectory(null);
  expect(service.getSettings().snapshotDirectory).toBeUndefined();
  expect(service.listBackups().some((snapshot) => snapshot.fullPath === previous)).toBe(true);
  expect(service.store.listBackupPage()).toMatchObject({ total: 2, page: 0, pageSize: 10, entries: [expect.anything(), expect.anything()] });
  expect(await service.restoreAgentControl(agent.id, 'skill')).toEqual({ restored: 1, disabled: true, issues: [] });
  expect(fs.readFileSync(path.join(original, 'SKILL.md'), 'utf8')).toBe('# Restorable');
});
