import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HubStore } from '../store';
import { detectSkillStubReason, inspectSkillDirLayout } from '../skill_validator';
import { AgentHubService } from '../service';

const tempDirs: string[] = [];

function mkTmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-doc-test-'));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('Directory hash stability & Skill layout inspection', () => {
  it('1. computeDirectoryHash is deterministic and matchesDirectoryHash stays compatible with legacy zh-CN hashes', () => {
    const root = mkTmp();
    const store = new HubStore(path.join(root, 'hub'));
    const skillDir = path.join(root, 'mixed-lang-skill');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'alpha.md'), 'hello');
    fs.writeFileSync(path.join(skillDir, '中文文档.md'), '你好');
    fs.writeFileSync(path.join(skillDir, 'zeta.md'), 'world');

    const enHash = store.computeDirectoryHash(skillDir, 'en-US');
    const zhHash = store.computeDirectoryHash(skillDir, 'zh-CN');

    // Default uses fixed en-US regardless of process locale
    expect(store.computeDirectoryHash(skillDir)).toBe(enHash);
    expect(store.matchesDirectoryHash(skillDir, enHash)).toBe(true);
    expect(store.matchesDirectoryHash(skillDir, zhHash)).toBe(true);

    // Real file modification must still be detected as dirty
    fs.writeFileSync(path.join(skillDir, 'alpha.md'), 'modified');
    expect(store.matchesDirectoryHash(skillDir, enHash)).toBe(false);
    expect(store.matchesDirectoryHash(skillDir, zhHash)).toBe(false);
  });

  it('2. inspectSkillDirLayout distinguishes ok, empty, nested_skill_md, and missing_skill_md', () => {
    const root = mkTmp();

    const okDir = path.join(root, 'ok');
    fs.mkdirSync(okDir, { recursive: true });
    fs.writeFileSync(path.join(okDir, 'SKILL.md'), '# Ok');
    expect(inspectSkillDirLayout(okDir)).toEqual({ status: 'ok', nestedPaths: [] });

    const emptyDir = path.join(root, 'empty');
    fs.mkdirSync(emptyDir, { recursive: true });
    expect(inspectSkillDirLayout(emptyDir)).toEqual({ status: 'empty', nestedPaths: [] });

    const nestedDir = path.join(root, 'nested');
    fs.mkdirSync(path.join(nestedDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(nestedDir, 'INSTALL.md'), '# Install');
    fs.writeFileSync(path.join(nestedDir, 'src', 'SKILL.md'), '# Nested');
    expect(inspectSkillDirLayout(nestedDir)).toEqual({
      status: 'nested_skill_md',
      nestedPaths: ['src/SKILL.md'],
    });

    const otherDir = path.join(root, 'other');
    fs.mkdirSync(path.join(otherDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(otherDir, 'README.md'), '# Command pack');
    expect(inspectSkillDirLayout(otherDir)).toEqual({
      status: 'missing_skill_md',
      nestedPaths: [],
    });
  });

  it('3. runs monthly full backup when due, skips within 30 days, and lists archive in backups', async () => {
    const root = mkTmp();
    const svc = await AgentHubService.create({
      hubRoot: path.join(root, 'hub'),
      platformEnv: { homeDir: path.join(root, 'home'), platform: 'darwin' },
    });
    try {
      const first = await svc.runMonthlyBackupIfDue(false);
      expect(first.ran).toBe(true);
      expect(first.backupPath).toBeTruthy();
      expect(fs.existsSync(path.join(first.backupPath!, 'agenthub-monthly-backup.tar.gz'))).toBe(true);
      expect(fs.existsSync(path.join(first.backupPath!, 'manifest.json'))).toBe(true);

      const second = await svc.runMonthlyBackupIfDue(false);
      expect(second.ran).toBe(false);
      expect(second.skippedReason).toBe('not_due');

      expect(svc.listBackups().some((b) => b.fullPath === first.backupPath)).toBe(true);
    } finally {
      svc.close();
    }
  });

  it('4. deleteBackups removes disk files safely and blocks outside paths; deleteLogs/clearLogs remove audit rows', async () => {
    const root = mkTmp();
    const svc = await AgentHubService.create({
      hubRoot: path.join(root, 'hub'),
      platformEnv: { homeDir: path.join(root, 'home'), platform: 'darwin' },
    });
    try {
      const sampleFile = path.join(root, 'outside-keep.txt');
      fs.writeFileSync(sampleFile, 'important data');
      const outsideDir = path.join(root, 'outside-dir');
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(outsideDir, 'keep.txt'), 'keep me');

      const backupPath = svc.store.backupPath(sampleFile, 'test_backup');
      expect(backupPath).toBeTruthy();
      expect(fs.existsSync(backupPath!)).toBe(true);

      const res = svc.deleteBackups([backupPath!, outsideDir]);
      expect(res.deleted).toBe(1);
      expect(res.freedBytes).toBeGreaterThan(0);
      expect(res.failed).toHaveLength(1);
      expect(fs.existsSync(backupPath!)).toBe(false);
      // Outside directory must remain completely untouched
      expect(fs.existsSync(path.join(outsideDir, 'keep.txt'))).toBe(true);

      // Audit logs deletion & clear
      svc.db.addLog({ action: 'test_a', targetSummary: 'row a', success: true });
      svc.db.addLog({ action: 'test_b', targetSummary: 'row b', success: true });
      const beforeLogs = svc.listLogs(20);
      expect(beforeLogs.length).toBeGreaterThanOrEqual(2);
      const delOne = svc.deleteLogs([beforeLogs[0].id]);
      expect(delOne.deleted).toBe(1);
      expect(svc.listLogs(20).some((l) => l.id === beforeLogs[0].id)).toBe(false);

      const cleared = svc.clearLogs();
      expect(cleared.deleted).toBeGreaterThanOrEqual(1);
      expect(svc.listLogs(20)).toHaveLength(0);
    } finally {
      svc.close();
    }
  });

  it('5. detects OpenDesign catalog-only stubs, Japanese WIP stubs, and stray non-skill files in Doctor', async () => {
    const root = mkTmp();
    const svc = await AgentHubService.create({
      hubRoot: path.join(root, 'hub'),
      platformEnv: { homeDir: path.join(root, 'home'), platform: 'darwin' },
    });
    try {
      const agent = svc.updateAgentControl({ agentId: 'claude-code', manageSkills: true, manageMcp: false });
      const stubSrc = path.join(root, 'fal-stub');
      fs.mkdirSync(stubSrc, { recursive: true });
      fs.writeFileSync(
        path.join(stubSrc, 'SKILL.md'),
        '---\nname: fal-stub\ndescription: Stub\n---\nThis catalogue entry advertises the skill in OpenDesign.'
      );
      const jpSrc = path.join(root, 'jp-stub');
      fs.mkdirSync(jpSrc, { recursive: true });
      fs.writeFileSync(
        path.join(jpSrc, 'SKILL.md'),
        '---\nname: jp-stub\ndescription: 日本語翻訳：このファイルは jp-stub 用の日本語翻訳が必要です\n---\n'
      );
      const realSrc = path.join(root, 'real-skill');
      fs.mkdirSync(realSrc, { recursive: true });
      fs.writeFileSync(
        path.join(realSrc, 'SKILL.md'),
        '---\nname: real-skill\ndescription: Real working skill\n---\nFull instructions here.'
      );

      expect(detectSkillStubReason(stubSrc)).toContain('catalog-only');
      expect(detectSkillStubReason(jpSrc)).toContain('翻译占位');
      expect(detectSkillStubReason(realSrc)).toBeNull();

      const s1 = await svc.installSkill({ sourceType: 'local', sourceUrl: stubSrc, slug: 'fal-stub', bindAgentIds: ['claude-code'], installDeps: false });
      const s2 = await svc.installSkill({ sourceType: 'local', sourceUrl: jpSrc, slug: 'jp-stub', bindAgentIds: ['claude-code'], installDeps: false });
      const s3 = await svc.installSkill({ sourceType: 'local', sourceUrl: realSrc, slug: 'real-skill', bindAgentIds: ['claude-code'], installDeps: false });

      expect(s1.stubReason).toContain('catalog-only');
      expect(s2.stubReason).toContain('翻译占位');
      expect(s3.stubReason).toBeNull();

      // Add a stray HTML file in managed agent skills directory
      fs.writeFileSync(path.join(agent.effectiveSkillsPath!, 'guide.html'), '<html>notes</html>');

      const report = await svc.runDoctor();
      expect(report.issues.some((i) => i.category === 'skill_stub' && i.severity === 'warning' && i.title.includes('2 个'))).toBe(true);
      expect(report.issues.some((i) => i.category === 'stray_files' && i.description.includes('guide.html'))).toBe(true);

      // After batch unbinding stubs, Doctor downgrades stub alert to info (isolated)
      await svc.distributeSkills({ operationId: 'iso', agentId: '__all__', skillIds: [s1.id, s2.id], mode: 'unbind' });
      const afterReport = await svc.runDoctor();
      expect(afterReport.issues.some((i) => i.category === 'skill_stub' && i.severity === 'info')).toBe(true);
    } finally {
      svc.close();
    }
  });
});
