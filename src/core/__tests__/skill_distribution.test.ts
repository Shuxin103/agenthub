import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AgentHubService } from '../service';

let root: string;
let service: AgentHubService;
const agentId = 'claude-code';

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-distribution-'));
  service = await AgentHubService.create({ hubRoot: path.join(root, 'hub'), platformEnv: { homeDir: root } });
});

afterEach(() => {
  vi.restoreAllMocks();
  service.close();
  fs.rmSync(root, { recursive: true, force: true });
});

function makeSkill(slug: string, hasEntry = true) {
  const source = service.store.getStoreDir('skill', slug, 'v1');
  fs.mkdirSync(source, { recursive: true });
  if (hasEntry) fs.writeFileSync(path.join(source, 'SKILL.md'), '# ' + slug);
  service.linker.atomicSwitchActive(service.store.getActivePath('skill', slug), source);
  return service.db.insertAsset({
    id: slug, kind: 'skill', slug, display_name: slug, description: '', source_type: 'local',
    source_url: null, source_ref: null, source_subpath: null, current_version_id: null,
    latest_remote_ver: null, latest_remote_msg: null, update_available: 0, remote_etag: null,
    last_checked_at: null, mcp_config_json: null, external_update_json: null,
  }).id;
}

function request(...skillIds: string[]) {
  return { operationId: 'test-distribution', agentId, skillIds };
}

it('requires authorization and distributes only eligible Skills without replacing existing files', async () => {
  const first = makeSkill('first');
  const second = makeSkill('second');
  const conflict = makeSkill('conflict');
  const invalid = makeSkill('invalid', false);
  const agentDir = path.join(root, 'claude-skills');
  await expect(service.distributeSkills(request(first))).rejects.toThrow(/未开启 Skills/);
  expect(fs.existsSync(agentDir)).toBe(false);

  service.updateAgentControl({ agentId, manageSkills: true, manageMcp: false, skillsPathOverride: agentDir });
  fs.mkdirSync(agentDir);
  fs.writeFileSync(path.join(agentDir, conflict), 'user file');
  const progress = vi.fn();
  const result = await service.distributeSkills(request(first, second, first, invalid, conflict), progress);
  expect(result).toMatchObject({ total: 4, linked: 2, alreadyLinked: 0 });
  expect(result.issues).toEqual([
    { assetId: invalid, name: invalid, reason: expect.stringContaining('SKILL.md') },
    { assetId: conflict, name: conflict, reason: expect.stringContaining('同名') },
  ]);
  expect(progress).toHaveBeenLastCalledWith({ operationId: 'test-distribution', processed: 4, total: 4 });
  for (const id of [first, second]) {
    expect(fs.readlinkSync(path.join(agentDir, id))).toBe(service.store.getActivePath('skill', id));
  }
  expect(fs.readFileSync(path.join(agentDir, conflict), 'utf8')).toBe('user file');
  expect(fs.existsSync(path.join(agentDir, invalid))).toBe(false);

  expect(await service.distributeSkills(request(first, second))).toEqual({ total: 2, linked: 0, alreadyLinked: 2, issues: [] });
  fs.unlinkSync(path.join(agentDir, second));
  expect((await service.distributeSkills(request(second))).issues[0]?.reason).toContain('目标异常');
  expect(fs.existsSync(path.join(agentDir, second))).toBe(false);
});

it('honors copy-sync and removes fresh mounts when persisting a chunk fails', async () => {
  const good = makeSkill('copy-me');
  const failing = makeSkill('cannot-save');
  const agent = service.updateAgentControl({ agentId, manageSkills: true, manageMcp: false, linkMode: 'copy_sync' });
  expect(await service.distributeSkills(request(good))).toMatchObject({ linked: 1, issues: [] });
  const dir = agent.effectiveSkillsPath!;
  expect(fs.lstatSync(path.join(dir, good)).isSymbolicLink()).toBe(false);
  expect(fs.readFileSync(path.join(dir, good, 'SKILL.md'), 'utf8')).toBe('# copy-me');

  vi.spyOn(service.db, 'save').mockImplementationOnce(() => { throw new Error('fixture disk full'); });
  const result = await service.distributeSkills(request(failing));
  expect(result).toMatchObject({ linked: 0, stopped: 'fixture disk full' });
  expect(service.db.getBinding(failing, agentId)).toBeNull();
  expect(fs.existsSync(path.join(dir, failing))).toBe(false);
  expect(await service.distributeSkills(request(failing))).toMatchObject({ linked: 1, issues: [] });
});

it('does not overwrite a file created after the batch first checked the destination', async () => {
  const id = makeSkill('race');
  const agent = service.updateAgentControl({ agentId, manageSkills: true, manageMcp: false });
  const target = path.join(agent.effectiveSkillsPath!, id);
  const original = service.store.computeDirectoryHash.bind(service.store);
  vi.spyOn(service.store, 'computeDirectoryHash').mockImplementationOnce((directory) => {
    fs.writeFileSync(target, 'created concurrently', { flag: 'wx' });
    return original(directory);
  });
  const result = await service.distributeSkills(request(id));
  expect(result).toMatchObject({ linked: 0, issues: [{ name: id, reason: expect.stringContaining('同名') }] });
  expect(fs.readFileSync(target, 'utf8')).toBe('created concurrently');
  expect(service.db.getBinding(id, agentId)).toBeNull();
});

it('stops before the next chunk if the approved Agent directory is redirected', async () => {
  const before = path.join(root, 'before');
  const after = path.join(root, 'after');
  const alias = path.join(root, 'alias');
  fs.mkdirSync(before);
  fs.mkdirSync(after);
  fs.symlinkSync(before, alias, 'dir');
  service.updateAgentControl({ agentId, manageSkills: true, manageMcp: false, skillsPathOverride: alias });
  const ids = service.db.batchWrites(() => Array.from({ length: 51 }, (_, index) => makeSkill('skill-' + index)));
  let completed = 0;
  const result = await service.distributeSkills(request(...ids), (progress) => {
    if (completed) return;
    completed = progress.processed;
    fs.unlinkSync(alias);
    fs.symlinkSync(after, alias, 'dir');
  });
  expect(completed).toBeGreaterThan(0);
  expect(completed).toBeLessThan(ids.length);
  expect(result).toMatchObject({ linked: completed, stopped: expect.stringContaining('目录或挂载方式已变更') });
  expect(fs.readdirSync(after)).toEqual([]);
  expect(fs.readdirSync(before)).toHaveLength(completed);
});

it('supports batch unbinding for a single Agent or all managed Agents without deleting store files', async () => {
  const first = makeSkill('unbind-one');
  const second = makeSkill('unbind-two');
  const a1 = service.updateAgentControl({ agentId: 'claude-code', manageSkills: true, manageMcp: false });
  const a2 = service.updateAgentControl({ agentId: 'codex', manageSkills: true, manageMcp: false });

  await service.distributeSkills({ operationId: 'bind-1', agentId: 'claude-code', skillIds: [first, second] });
  await service.distributeSkills({ operationId: 'bind-2', agentId: 'codex', skillIds: [first, second] });

  // Unbind only claude-code for `first`
  const singleRes = await service.distributeSkills({
    operationId: 'unbind-single',
    agentId: 'claude-code',
    skillIds: [first],
    mode: 'unbind',
  });
  expect(singleRes).toEqual({ total: 1, linked: 1, alreadyLinked: 0, issues: [] });
  expect(fs.existsSync(path.join(a1.effectiveSkillsPath!, first))).toBe(false);
  expect(fs.existsSync(path.join(a2.effectiveSkillsPath!, first))).toBe(true);
  // Store files remain intact
  expect(service.getSkill(first)).not.toBeNull();
  expect(fs.existsSync(service.getSkill(first)!.activePath)).toBe(true);

  // Unbind `__all__` for both skills
  const allRes = await service.distributeSkills({
    operationId: 'unbind-all',
    agentId: '__all__',
    skillIds: [first, second],
    mode: 'unbind',
  });
  expect(allRes).toEqual({ total: 2, linked: 2, alreadyLinked: 0, issues: [] });
  expect(service.getSkill(first)!.bindings).toHaveLength(0);
  expect(service.getSkill(second)!.bindings).toHaveLength(0);
  expect(fs.existsSync(path.join(a1.effectiveSkillsPath!, second))).toBe(false);
  expect(fs.existsSync(path.join(a2.effectiveSkillsPath!, second))).toBe(false);
  // Re-running unbind reports alreadyLinked (no-op)
  const noopRes = await service.distributeSkills({
    operationId: 'unbind-noop',
    agentId: '__all__',
    skillIds: [first],
    mode: 'unbind',
  });
  expect(noopRes).toEqual({ total: 1, linked: 0, alreadyLinked: 1, issues: [] });
});
