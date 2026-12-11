import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { AgentHubService } from '../service';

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
