import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { AgentHubService } from '../service';
import { fetchSourceIntoStaging, type BatchRepoCloneCache } from '../sources';

it('continues after an invalid upstream and preserves locally edited and stale Skills', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-batch-upgrade-'));
  const service = await AgentHubService.create({ hubRoot: path.join(root, 'hub'), platformEnv: { homeDir: root } });
  const repo = path.join(root, 'upstream');
  const names = ['broken', 'dirty', 'good', 'stale'];
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args],
    { stdio: 'ignore' });
  try {
    service.updateSettings({ autoInstallSkillDeps: false });
    fs.mkdirSync(repo);
    git('init', '-b', 'main');
    for (const name of names) {
      fs.mkdirSync(path.join(repo, name));
      fs.writeFileSync(path.join(repo, name, 'SKILL.md'), '# Version one ' + name);
    }
    git('add', '.');
    git('commit', '-m', 'first');
    const installed = [];
    for (const name of names) {
      installed.push(await service.installSkill({ sourceType: 'git', sourceUrl: repo, sourceRef: 'main', sourceSubpath: name, slug: name, installDeps: false }));
    }

    fs.rmSync(path.join(repo, 'broken', 'SKILL.md'));
    fs.writeFileSync(path.join(repo, 'broken', 'README.md'), 'Folder without a Skill');
    for (const name of names.slice(1)) fs.writeFileSync(path.join(repo, name, 'SKILL.md'), '# Version two ' + name);
    git('add', '-A');
    git('commit', '-m', 'second');
    fs.writeFileSync(path.join(installed[1].activePath, 'SKILL.md'), 'local edits');

    const checks = await service.checkUpdates(installed.map((asset) => asset.id));
    expect(checks.every((check) => check.updateAvailable)).toBe(true);
    const targets = installed.map((asset) => ({
      assetId: asset.id, version: checks.find((check) => check.assetId === asset.id)!.latestVersion!,
    }));
    targets[3].version = 'outdated-check';
    const progress: number[] = [];
    const request = { operationId: 'batch-skills', kind: 'skill' as const, targets: [...targets, targets[2]] };
    const pending = service.upgradeBatch(request, (event) => progress.push(event.processed));
    await expect(service.upgradeBatch(request)).rejects.toThrow(/已有批量更新/);
    const result = await pending;
    expect(result.map((item) => item.status)).toEqual(['failed', 'skipped', 'updated', 'skipped']);
    expect(result[0].message).toContain('缺少 SKILL.md');
    expect(result[1].message).toContain('本地修改');
    expect(result[3].message).toContain('重新检查');
    expect(progress).toEqual([0, 1, 2, 3, 4]);
    expect(installed.map((asset) => fs.readFileSync(path.join(asset.activePath, 'SKILL.md'), 'utf8'))).toEqual([
      '# Version one broken', 'local edits', '# Version two good', '# Version one stale',
    ]);
    expect(service.getSkill(installed[2].id)?.updateAvailable).toBe(false);
  } finally {
    service.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

it('reuses a single read-only repo clone across same-repo skills and cleans staging cache afterwards', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-batch-cache-'));
  const hubRoot = path.join(root, 'hub');
  const service = await AgentHubService.create({ hubRoot, platformEnv: { homeDir: root } });
  const repo = path.join(root, 'monorepo');
  const names = ['alpha', 'beta', 'gamma'];
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], {
      stdio: 'ignore',
    });

  try {
    service.updateSettings({ autoInstallSkillDeps: false, keepVersionHistory: 1 });
    fs.mkdirSync(repo);
    git('init', '-b', 'main');
    for (const name of names) {
      fs.mkdirSync(path.join(repo, 'skills', name), { recursive: true });
      fs.writeFileSync(path.join(repo, 'skills', name, 'SKILL.md'), `# v1 ${name}`);
    }
    git('add', '.');
    git('commit', '-m', 'v1');

    // 1. Direct cache reuse & payload isolation check
    const cacheRoot = path.join(root, 'direct-cache');
    fs.mkdirSync(cacheRoot, { recursive: true });
    const cache: BatchRepoCloneCache = { cacheRoot, repos: new Map() };
    const stageA = path.join(root, 'stage-a');
    const stageB = path.join(root, 'stage-b');
    fs.mkdirSync(stageA, { recursive: true });
    fs.mkdirSync(stageB, { recursive: true });

    const resA = await fetchSourceIntoStaging({
      sourceType: 'git',
      sourceUrl: repo,
      sourceRef: 'main',
      sourceSubpath: 'skills/alpha',
      stagingDir: stageA,
      repoCloneCache: cache,
    });
    expect(cache.repos.size).toBe(1);
    // Mutate extracted payload A -> must not pollute cache
    fs.writeFileSync(path.join(resA.fetchedDir, 'SKILL.md'), 'mutated payload A');

    const resB = await fetchSourceIntoStaging({
      sourceType: 'git',
      sourceUrl: repo,
      sourceRef: 'main',
      sourceSubpath: 'skills/beta',
      stagingDir: stageB,
      repoCloneCache: cache,
    });
    expect(cache.repos.size).toBe(1);
    expect(resB.commitSha).toBe(resA.commitSha);
    expect(fs.readFileSync(path.join(resB.fetchedDir, 'SKILL.md'), 'utf8')).toBe('# v1 beta');

    // 2. End-to-end upgradeBatch across 3 monorepo skills
    const installed = [];
    for (const name of names) {
      installed.push(
        await service.installSkill({
          sourceType: 'git',
          sourceUrl: repo,
          sourceRef: 'main',
          sourceSubpath: `skills/${name}`,
          slug: name,
          installDeps: false,
        })
      );
    }

    for (const name of names) {
      fs.writeFileSync(path.join(repo, 'skills', name, 'SKILL.md'), `# v2 ${name}`);
    }
    git('add', '-A');
    git('commit', '-m', 'v2');

    const checks = await service.checkUpdates(installed.map((a) => a.id));
    expect(checks.every((c) => c.updateAvailable)).toBe(true);

    const results = await service.upgradeBatch({
      operationId: 'batch-monorepo',
      kind: 'skill',
      targets: installed.map((a) => ({
        assetId: a.id,
        version: checks.find((c) => c.assetId === a.id)!.latestVersion!,
      })),
    });
    expect(results.every((r) => r.status === 'updated')).toBe(true);
    for (const a of installed) {
      expect(fs.readFileSync(path.join(a.activePath, 'SKILL.md'), 'utf8')).toBe(`# v2 ${a.slug}`);
      expect(service.listAssetVersions(a.id)).toHaveLength(1);
    }

    // Ensure staging/ has no leftover batch-repo-cache directories
    const stagingEntries = fs.readdirSync(path.join(hubRoot, 'staging'));
    expect(stagingEntries).toEqual([]);
  } finally {
    service.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 20_000);
