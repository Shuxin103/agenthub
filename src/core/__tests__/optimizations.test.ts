import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HubDatabase } from '../db/database';
import { AgentHubService } from '../service';
import { HubStore } from '../store';

const tempDirs: string[] = [];

function mkTmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-opt-test-'));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const d of tempDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('Scale performance optimizations', () => {
  it('1. HubStore.computeDirectoryHash caches unchanged directories and invalidates on edits', () => {
    const root = mkTmp();
    const store = new HubStore(path.join(root, 'hub'));
    const skillDir = path.join(root, 'cached-skill');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: cached\n---\nhello world\n');

    const firstHash = store.computeDirectoryHash(skillDir);

    const readSpy = vi.spyOn(fs, 'readFileSync');
    const secondHash = store.computeDirectoryHash(skillDir);
    expect(secondHash).toBe(firstHash);
    expect(readSpy).not.toHaveBeenCalled();

    // Same-length overwrite must invalidate cache via nanosecond mtime/ctime metadata
    readSpy.mockRestore();
    const filePath = path.join(skillDir, 'SKILL.md');
    fs.writeFileSync(filePath, '---\nname: cached\n---\nHELLO WORLD\n');
    // Ensure mtime shifts even on coarse filesystems
    const stat = fs.statSync(filePath);
    fs.utimesSync(filePath, stat.atime, new Date(stat.mtimeMs + 1000));

    const thirdHash = store.computeDirectoryHash(skillDir);
    expect(thirdHash).not.toBe(firstHash);

    // Adding a new file must also invalidate cache
    fs.writeFileSync(path.join(skillDir, 'extra.txt'), 'new file');
    const fourthHash = store.computeDirectoryHash(skillDir);
    expect(fourthHash).not.toBe(thirdHash);
  });

  it('2. checkUpdates uses repo-level HEAD pre-check to skip per-subpath API calls when unchanged', async () => {
    const root = mkTmp();
    const hubRoot = path.join(root, 'hub');
    const shaV1 = '1111111111111111111111111111111111111111';
    const shaV2 = '2222222222222222222222222222222222222222';

    // Install two skills pointing at the same GitHub monorepo
    const service1 = await AgentHubService.create({ hubRoot, platformEnv: { homeDir: root } });
    const srcA = path.join(root, 'src-alpha');
    const srcB = path.join(root, 'src-beta');
    fs.mkdirSync(srcA, { recursive: true });
    fs.mkdirSync(srcB, { recursive: true });
    fs.writeFileSync(path.join(srcA, 'SKILL.md'), '---\nname: alpha\n---\nAlpha');
    fs.writeFileSync(path.join(srcB, 'SKILL.md'), '---\nname: beta\n---\nBeta');

    const alpha = await service1.installSkill({
      sourceType: 'local',
      sourceUrl: srcA,
      slug: 'alpha',
      installDeps: false,
    });
    const beta = await service1.installSkill({
      sourceType: 'local',
      sourceUrl: srcB,
      slug: 'beta',
      installDeps: false,
    });

    service1.setSkillSource({
      assetId: alpha.id,
      sourceType: 'github',
      sourceUrl: 'https://github.com/acme/monorepo',
      sourceRef: 'main',
      sourceSubpath: 'skills/alpha',
    });
    service1.setSkillSource({
      assetId: beta.id,
      sourceType: 'github',
      sourceUrl: 'https://github.com/acme/monorepo',
      sourceRef: 'main',
      sourceSubpath: 'skills/beta',
    });
    service1.close();

    // Seed installed version commit_sha = shaV1 for both skills
    const db = await HubDatabase.open(new HubStore(hubRoot).paths.dbPath);
    for (const id of [alpha.id, beta.id]) {
      const asset = db.getAsset(id)!;
      const ver = db.getVersion(asset.current_version_id!)!;
      db.insertVersion({
        ...ver,
        id: `${ver.id}-v1`,
        version_label: shaV1.slice(0, 7),
        commit_sha: shaV1,
      });
      db.updateAsset(id, { current_version_id: `${ver.id}-v1` });
    }
    db.close();

    const service2 = await AgentHubService.create({ hubRoot, platformEnv: { homeDir: root } });
    try {
      let repoHeadSha = shaV1;
      const requestedUrls: string[] = [];

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        requestedUrls.push(urlStr);
        const u = new URL(urlStr);
        const subpath = u.searchParams.get('path');
        if (!subpath) {
          return new Response(
            JSON.stringify([{ sha: repoHeadSha, commit: { message: 'head commit' } }]),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        // Only alpha changed in shaV2; at shaV1 both alpha and beta were at shaV1
        const requestedSha = u.searchParams.get('sha');
        const shaForPath =
          subpath === 'skills/alpha' && requestedSha !== shaV1 ? repoHeadSha : shaV1;
        return new Response(
          JSON.stringify([{ sha: shaForPath, commit: { message: `update ${subpath}` } }]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      });

      // Case A: Repo HEAD equals installed commit_sha -> only 1 repo-level HEAD call, 0 subpath calls
      const firstCheck = await service2.checkUpdates([alpha.id, beta.id]);
      expect(requestedUrls).toHaveLength(1);
      expect(new URL(requestedUrls[0]).searchParams.get('path')).toBeNull();
      expect(firstCheck).toHaveLength(2);
      expect(firstCheck.every((r) => !r.updateAvailable && !r.error)).toBe(true);

      // Case B: Repo HEAD advances -> falls through to per-subpath checks
      requestedUrls.length = 0;
      repoHeadSha = shaV2;
      const secondCheck = await service2.checkUpdates([alpha.id, beta.id]);
      const byId = new Map(secondCheck.map((r) => [r.assetId, r]));
      expect(byId.get(alpha.id)?.updateAvailable).toBe(true);
      expect(byId.get(alpha.id)?.latestVersion).toBe(shaV2.slice(0, 7));
      expect(byId.get(beta.id)?.updateAvailable).toBe(false);
    } finally {
      service2.close();
    }
  });
});
