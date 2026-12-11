import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HubStore } from '../store';
import { inspectSkillDirLayout } from '../skill_validator';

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
});
