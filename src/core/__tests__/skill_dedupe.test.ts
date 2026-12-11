import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentHubService } from '../service';

let root = '';
let home = '';
let svc: AgentHubService;

function writeSkill(dir: string, name: string, body = 'Same skill instructions') {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: Test skill ${name}\n---\n\n${body}\n`
  );
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'scripts', 'run.sh'), '#!/usr/bin/env bash\necho ok\n');
}

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-dedupe-'));
  home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  svc = await AgentHubService.create({
    hubRoot: path.join(root, 'hub'),
    platformEnv: { homeDir: home, platform: 'darwin' },
  });
  svc.updateAgentControl({ agentId: 'claude-code', manageSkills: true });
  svc.updateAgentControl({ agentId: 'codex', manageSkills: true });
  svc.updateAgentControl({ agentId: 'opencode', manageSkills: true });
});

afterEach(() => {
  svc.close();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('Skills deduplication & source-level sharing', () => {
  it('1. merges exact-content duplicate skills, repoints agent symlinks atomically, and inherits GitHub source', async () => {
    const srcA = path.join(root, 'src-research-a');
    const srcB = path.join(root, 'src-research-b');
    writeSkill(srcA, 'research', 'Identical body v1');
    writeSkill(srcB, 'research', 'Identical body v1');

    const s1 = await svc.installSkill({
      sourceType: 'local',
      sourceUrl: srcA,
      slug: 'research',
      bindAgentIds: ['claude-code'],
      installDeps: false,
    });
    const s2 = await svc.installSkill({
      sourceType: 'local',
      sourceUrl: srcB,
      slug: 'codex-research',
      installDeps: false,
    });
    // Bind s2 into codex as ~/.codex/skills/research (matching real takeover naming)
    svc.toggleSkillBinding(
      { assetId: s2.id, agentId: 'codex', enabled: true, conflictStrategy: 'backup_replace' },
      'research'
    );
    // Attach GitHub upstream only on the duplicate copy to verify inheritance
    svc.setSkillSource({
      assetId: s2.id,
      sourceType: 'github',
      sourceUrl: 'https://github.com/acme/skills',
      sourceSubpath: 'skills/research',
    });

    const scan = await svc.scanDuplicateSkills();
    expect(scan.exactGroupCount).toBe(1);
    expect(scan.redundantCount).toBe(1);
    const group = scan.groups[0];
    expect(group.kind).toBe('exact_content');
    expect(group.recommendedPrimaryId).toBe(s1.id);
    expect(group.inheritedSourceUrl).toBe('https://github.com/acme/skills');

    const res = await svc.mergeDuplicateSkills([
      { primaryAssetId: s1.id, duplicateAssetIds: [s2.id] },
    ]);
    expect(res).toMatchObject({
      mergedGroups: 1,
      removedSkills: 1,
      repointedBindings: 1,
      inheritedSources: 1,
      errors: [],
    });

    const afterSkills = svc.listSkills();
    expect(afterSkills).toHaveLength(1);
    const merged = afterSkills[0];
    expect(merged.slug).toBe('research');
    expect(merged.sourceType).toBe('github');
    expect(merged.sourceUrl).toBe('https://github.com/acme/skills');
    expect(merged.sourceSubpath).toBe('skills/research');
    expect(merged.bindings.map((b) => b.agentId).sort()).toEqual(['claude-code', 'codex']);
    expect(merged.bindings.every((b) => b.status === 'active')).toBe(true);

    // Both Agent symlinks keep their original directory name "research" and point to the same active dir
    const claudeLink = path.join(home, '.claude', 'skills', 'research');
    const codexLink = path.join(home, '.codex', 'skills', 'research');
    expect(fs.realpathSync(claudeLink)).toBe(fs.realpathSync(merged.activePath));
    expect(fs.realpathSync(codexLink)).toBe(fs.realpathSync(merged.activePath));

    // Old duplicate store & active link removed
    expect(fs.existsSync(path.join(root, 'hub', 'active', 'skills', 'codex-research'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'hub', 'store', 'skills', 'codex-research'))).toBe(false);
  });

  it('2. separates same-name skills with different content into same_name_diff_content', async () => {
    const src1 = path.join(root, 'x-api-1');
    const src2 = path.join(root, 'x-api-2');
    writeSkill(src1, 'x-api', 'Version A instructions');
    writeSkill(src2, 'x-api', 'Version B instructions (different)');

    await svc.installSkill({
      sourceType: 'local',
      sourceUrl: src1,
      slug: 'x-api',
      bindAgentIds: ['claude-code'],
      installDeps: false,
    });
    await svc.installSkill({
      sourceType: 'local',
      sourceUrl: src2,
      slug: 'codex-x-api',
      bindAgentIds: ['codex'],
      installDeps: false,
    });

    const scan = await svc.scanDuplicateSkills();
    expect(scan.exactGroupCount).toBe(0);
    expect(scan.diffContentGroupCount).toBe(1);
    expect(scan.groups[0].kind).toBe('same_name_diff_content');
    expect(scan.groups[0].baseName).toBe('x-api');
  });

  it('3. merges identical physical copies across agents into ONE skill during takeover scan and subsequent adoption', async () => {
    const claudeDir = path.join(home, '.claude', 'skills', 'shared-tool');
    const codexDir = path.join(home, '.codex', 'skills', 'shared-tool');
    writeSkill(claudeDir, 'shared-tool', 'Exact same tool content');
    writeSkill(codexDir, 'shared-tool', 'Exact same tool content');

    const discovered = svc.scanUnmanagedAssets(['claude-code', 'codex']);
    const skillItems = discovered.filter((d) => d.kind === 'skill');
    // Two separate physical directories with identical content -> merged into ONE discovered item!
    expect(skillItems).toHaveLength(1);
    expect(skillItems[0].foundInAgents.map((a) => a.agentId).sort()).toEqual(['claude-code', 'codex']);

    const adopt1 = await svc.adoptDiscoveredAssets([
      {
        discoveredId: skillItems[0].id,
        kind: 'skill',
        slug: skillItems[0].slug,
        primaryAgentId: skillItems[0].foundInAgents[0].agentId,
        sourcePath: skillItems[0].foundInAgents[0].sourcePath,
        bindAgentIds: skillItems[0].foundInAgents.map((a) => a.agentId),
        entries: skillItems[0].foundInAgents.map((a) => ({
          agentId: a.agentId,
          sourcePath: a.sourcePath,
          resolvedPath: a.resolvedPath,
        })),
        action: 'adopt',
      },
    ]);
    expect(adopt1.errors).toEqual([]);
    expect(svc.listSkills()).toHaveLength(1);
    expect(svc.listSkills()[0].bindings.map((b) => b.agentId).sort()).toEqual(['claude-code', 'codex']);

    // Later, OpenCode also has an identical physical copy -> adopts onto the SAME managed skill!
    const opencodeDir = path.join(home, '.config', 'opencode', 'skills', 'shared-tool');
    writeSkill(opencodeDir, 'shared-tool', 'Exact same tool content');
    const discovered2 = svc.scanUnmanagedAssets(['opencode']);
    expect(discovered2).toHaveLength(1);

    const adopt2 = await svc.adoptDiscoveredAssets([
      {
        discoveredId: discovered2[0].id,
        kind: 'skill',
        slug: discovered2[0].slug,
        primaryAgentId: 'opencode',
        sourcePath: opencodeDir,
        bindAgentIds: ['opencode'],
        entries: [
          {
            agentId: 'opencode',
            sourcePath: opencodeDir,
            resolvedPath: fs.realpathSync(opencodeDir),
          },
        ],
        action: 'adopt',
      },
    ]);
    expect(adopt2.errors).toEqual([]);
    expect(svc.listSkills()).toHaveLength(1);
    expect(svc.listSkills()[0].bindings.map((b) => b.agentId).sort()).toEqual([
      'claude-code',
      'codex',
      'opencode',
    ]);
    expect(fs.realpathSync(opencodeDir)).toBe(fs.realpathSync(claudeDir));
  });
});
