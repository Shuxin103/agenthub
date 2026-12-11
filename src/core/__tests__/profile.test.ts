import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AgentHubService } from '../service';
import { parseGitHubUrl } from '../sources';
import { unpackSnapshot } from '../profile_snapshot';
import { normalizeRepository } from '../profile_git';

const password = 'fixture profile password';
let root: string;
const services: AgentHubService[] = [];
const fixtureSkill = (label: string) => `---\nname: personal-skill\ndescription: snapshot fixture\n---\n# ${label}\n`;

async function open(name: string) {
  const homeDir = path.join(root, name);
  fs.mkdirSync(homeDir);
  const service = await AgentHubService.create({ hubRoot: path.join(homeDir, 'hub'), platformEnv: { homeDir } });
  services.push(service);
  return { service, homeDir };
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-profile-test-'));
  for (const person of ['AUTHOR', 'COMMITTER']) {
    vi.stubEnv(`GIT_${person}_NAME`, 'AgentHub test');
    vi.stubEnv(`GIT_${person}_EMAIL`, 'fixture@example.invalid');
  }
});

afterEach(() => {
  for (const service of services.splice(0)) service.close();
  fs.rmSync(root, { force: true, recursive: true });
  vi.unstubAllEnvs();
});

it('publishes encrypted Skill files and MCP settings to Git and restores them on another device', async () => {
  const source = await open('source');
  const agent = source.service.updateAgentControl({
    agentId: 'claude-code', manageSkills: true, manageMcp: true, manageRules: true,
    skillsPathOverride: path.join(source.homeDir, 'skills'),
  });
  const payload = path.join(root, 'skill-source');
  fs.mkdirSync(path.join(payload, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(payload, 'SKILL.md'), fixtureSkill('Original'));
  fs.writeFileSync(path.join(payload, 'scripts', 'run.sh'), '#!/bin/sh\nprintf fixture\n', { mode: 0o755 });
  fs.symlinkSync('scripts/run.sh', path.join(payload, 'run'));
  const skill = await source.service.installSkill({
    sourceType: 'local', sourceUrl: payload, bindAgentIds: [agent.id], slug: 'personal-skill', installDeps: false,
  });
  source.service.setSkillSource({
    assetId: skill.id, sourceType: 'github', sourceUrl: 'owner/repo', sourceRef: 'main', sourceSubpath: 'skills/personal-skill',
  });

  const config = agent.effectiveMcpPath!;
  fs.writeFileSync(config, JSON.stringify({ mcpServers: {
    'Personal-Remote': { url: 'https://example.invalid/mcp', headers: { Authorization: 'Bearer private-header' }, timeout: 7200 },
  } }));
  const incoming = source.service.scanUnmanagedAssets([agent.id]).find((x) => x.kind === 'mcp')!;
  expect((await source.service.adoptDiscoveredAssets([{
    discoveredId: incoming.id, kind: 'mcp', slug: incoming.slug, action: 'adopt',
    primaryAgentId: agent.id, sourcePath: config, bindAgentIds: [agent.id], mcpConfig: incoming.mcpConfig,
  }])).errors).toEqual([]);
  const local = await source.service.installMcp({
    slug: 'local-server', sourceType: 'local', bindAgentIds: [agent.id],
    mcpConfig: { slug: 'local-server', transport: 'stdio', runtime: 'system_cmd', command: 'echo',
      args: ['sample'], envSchema: [{ key: 'SECRET_TOKEN', secret: true, required: true }] },
    secrets: { SECRET_TOKEN: 'private-token' },
  });
  const rule = source.service.ensureDefaultGlobalRules().find((x) => x.slug === 'claude-md')!;
  source.service.saveRuleContent({ assetId: rule.id, content: '# Private instructions' });
  expect(source.service.toggleRuleBinding({ assetId: rule.id, agentId: agent.id, enabled: true }).ok).toBe(true);

  const repo = { url: path.join(root, 'remote.git'), branch: 'agenthub-backup' };
  execFileSync('git', ['init', '--bare', repo.url], { stdio: 'ignore' });
  const first = await source.service.backupProfile(password, { repo });
  expect(first.commit).toMatch(/^[a-f0-9]{40,64}$/);
  const blob = execFileSync('git', ['--git-dir', repo.url, 'show', `${repo.branch}:agenthub-profile/part-000000`]);
  expect(blob.toString()).not.toMatch(/private-header|private-token|Private instructions|Original/);

  const dest = await open('destination');
  dest.service.ensureDefaultGlobalRules();
  await expect(dest.service.previewProfile('wrong password', { repo })).rejects.toThrow(/口令不正确/);
  expect(dest.service.listSkills()).toHaveLength(0);
  const firstPreview = await dest.service.previewProfile(password, { repo });
  expect(firstPreview).toMatchObject({ skills: 1, mcps: 2, rules: 3 });
  const result = await dest.service.restoreProfile(firstPreview.id, true, false);
  expect(result).toMatchObject({ restored: 6, bindings: 4, issues: [] });
  const destAgent = dest.service.getAgentStatus(agent.id)!;
  const target = path.join(dest.homeDir, 'skills', 'personal-skill');
  expect(fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8')).toContain('# Original');
  expect(fs.readlinkSync(path.join(target, 'run'))).toBe('scripts/run.sh');
  expect(fs.statSync(path.join(target, 'scripts', 'run.sh')).mode & 0o111).toBeGreaterThan(0);
  expect(fs.readFileSync(destAgent.effectiveRulesPath!, 'utf8')).toBe('# Private instructions');
  const configText = fs.readFileSync(destAgent.effectiveMcpPath!, 'utf8');
  expect(JSON.parse(configText).mcpServers['Personal-Remote'].timeout).toBe(7200);
  expect(configText).toContain('private-header');
  expect(configText).toContain('private-token');
  expect(dest.service.listSkills()[0]).toMatchObject({ sourceUrl: 'owner/repo', sourceSubpath: 'skills/personal-skill' });
  expect(dest.service.listMcps().find((x) => x.slug === local.slug)?.secretKeysSet).toEqual(['SECRET_TOKEN']);

  fs.writeFileSync(path.join(skill.activePath, 'SKILL.md'), fixtureSkill('Changed after backup'));
  source.service.saveRuleContent({ assetId: rule.id, content: '# Updated instructions' });
  const second = await source.service.backupProfile(password, { repo });
  expect(second.commit).not.toBe(first.commit);
  const secondPreview = await dest.service.previewProfile(password, { repo });
  const updated = await dest.service.restoreProfile(secondPreview.id, true, false, true);
  expect(updated.issues).toEqual([]);
  expect(fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8')).toContain('# Changed after backup');
  expect(fs.readFileSync(destAgent.effectiveRulesPath!, 'utf8')).toBe('# Updated instructions');
  const [restoredSkill] = dest.service.listSkills();
  const ruleRestored = dest.service.listRules().find((entry) => entry.slug === 'claude-md')!;
  expect(dest.service.listAssetVersions(ruleRestored.id).some((entry) => entry.versionLabel === 'v2')).toBe(true);
  const original = dest.service.listAssetVersions(restoredSkill.id).find((x) => !x.isCurrent)!;
  dest.service.rollbackAsset(restoredSkill.id, original.id);
  expect(fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8')).toContain('# Original');
});

it('allows portable file restore without writing Agent paths and preserves local conflicts', async () => {
  const from = await open('file-source');
  from.service.ensureDefaultGlobalRules();
  const agent = from.service.updateAgentControl({ agentId: 'codex', manageSkills: false, manageMcp: false, manageRules: true });
  const rule = from.service.listRules().find((x) => x.slug === 'agents-md')!;
  from.service.saveRuleContent({ assetId: rule.id, content: '# Recovery file' });
  from.service.toggleRuleBinding({ assetId: rule.id, agentId: agent.id, enabled: true });
  const file = path.join(root, 'my-profile.agenthub');
  await from.service.backupProfile(password, { file });
  const extracted = path.join(root, 'verify-library');
  fs.mkdirSync(extracted);
  const manifest = await unpackSnapshot(file, password, extracted);
  expect(manifest.library).toBeTruthy();
  expect(fs.readFileSync(path.join(extracted, 'assets', 'library', 'database', 'db.sqlite')))
    .toEqual(fs.readFileSync(from.service.store.paths.dbPath));
  const item = manifest.assets.find((entry) => entry.slug === 'agents-md')!;
  expect(item.stored?.history).toHaveLength(1);
  expect(fs.readFileSync(path.join(extracted, 'assets', 'library', 'store', item.stored!.current.location, 'RULE.md'), 'utf8'))
    .toBe('# Recovery file');

  const without = await open('without-bindings');
  const preview = await without.service.previewProfile(password, { file });
  expect((await without.service.restoreProfile(preview.id, false, false)).issues).toEqual([]);
  expect(fs.existsSync(without.service.getAgentStatus(agent.id)!.effectiveRulesPath!)).toBe(false);
  expect(without.service.listRules().find((x) => x.slug === 'agents-md')?.content).toBe('# Recovery file');

  const withExisting = await open('with-existing');
  const target = withExisting.service.getAgentStatus(agent.id)!.effectiveRulesPath!;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, '# Existing instruction');
  const confirmed = await withExisting.service.previewProfile(password, { file });
  const result = await withExisting.service.restoreProfile(confirmed.id, true, false);
  expect(result.issues).toHaveLength(1);
  expect(fs.readFileSync(target, 'utf8')).toBe('# Existing instruction');
});

it('accepts a GitHub URL pointing directly at SKILL.md', () => {
  expect(parseGitHubUrl('https://github.com/owner/repo/blob/main/skills/example/SKILL.md'))
    .toMatchObject({ cloneUrl: 'https://github.com/owner/repo.git', branch: 'main', subpath: 'skills/example' });
});


it('normalizes GitHub owner/repository references and rejects embedded repository credentials', () => {
  expect(normalizeRepository({ url: 'octocat/my-backups', branch: 'agenthub-backup' }).url)
    .toBe('https://github.com/octocat/my-backups.git');
  expect(() => normalizeRepository({ url: 'https://token@github.com/octocat/private', branch: 'main' })).toThrow();
});

it('only publishes eligible Skill text and authenticates the plaintext files during Git restore', async () => {
  const origin = await open('selective');
  const payload = path.join(root, 'selective-source');
  fs.mkdirSync(payload);
  fs.writeFileSync(path.join(payload, 'SKILL.md'), '# Public fixture\r\n');
  fs.writeFileSync(path.join(payload, 'config.json'), '{"customName":"never-publish-config"}');
  fs.writeFileSync(path.join(payload, 'example.py'), "api_key = 'never-publish-key'\n");
  await origin.service.installSkill({
    sourceType: 'local', sourceUrl: payload, slug: 'selective', installDeps: false,
  });
  const repo = { url: path.join(root, 'selective.git'), branch: 'agenthub-backup' };
  execFileSync('git', ['init', '--bare', repo.url], { stdio: 'ignore' });
  const pushed = await origin.service.backupProfile(password, { repo, plaintextSkills: true });
  expect(pushed.plaintextFiles).toBe(1);
  const files = execFileSync('git', ['--git-dir', repo.url, 'ls-tree', '-r', '--name-only', repo.branch], { encoding: 'utf8' });
  const normal = files.split('\n').find((name) => name.endsWith('/SKILL.md'))!;
  expect(normal).toContain('agenthub-profile/skills/selective/');
  expect(files).not.toMatch(/config\.json|example\.py|db\.sqlite/);
  expect(execFileSync('git', ['--git-dir', repo.url, 'show', `${repo.branch}:${normal}`], { encoding: 'utf8' }))
    .toBe('# Public fixture\r\n');

  const destination = await open('selective-result');
  const preview = await destination.service.previewProfile(password, { repo });
  expect((await destination.service.restoreProfile(preview.id, false, false)).issues).toEqual([]);
  const [skill] = destination.service.listSkills();
  expect(fs.readFileSync(path.join(skill.activePath, 'config.json'), 'utf8')).toContain('never-publish-config');
  expect(fs.readFileSync(path.join(skill.activePath, 'example.py'), 'utf8')).toContain('never-publish-key');

  const gitWork = path.join(root, 'tampered');
  execFileSync('git', ['clone', '-b', repo.branch, repo.url, gitWork], { stdio: 'ignore' });
  fs.writeFileSync(path.join(gitWork, normal), '# Replaced outside AgentHub');
  execFileSync('git', ['-C', gitWork, 'commit', '-am', 'Change public file'], { stdio: 'ignore' });
  execFileSync('git', ['-C', gitWork, 'push'], { stdio: 'ignore' });
  await expect(destination.service.previewProfile(password, { repo })).rejects.toThrow(/明文 Skill 文件校验失败/);
});
