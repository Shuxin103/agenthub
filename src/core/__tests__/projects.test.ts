import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { HubStore } from '../store';
import { ProjectWorkspaces } from '../projects';

let sandbox: string;
let projects: ProjectWorkspaces;

beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-projects-'));
  projects = new ProjectWorkspaces(new HubStore(path.join(sandbox, 'store')));
});

afterEach(() => {
  projects.close();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

function put(root: string, name: string, text: string) {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function content(root: string, name: string): string {
  return fs.readFileSync(path.join(root, name), 'utf8');
}

function git(root: string, ...args: string[]) {
  execFileSync('git', ['-C', root, '-c', 'user.name=AgentHub Test', '-c', 'user.email=fixture@example.invalid', ...args],
    { stdio: 'ignore' });
}

it('imports existing project skills and rules, edits text, and shares within the chosen project', () => {
  const root = path.join(sandbox, 'project');
  put(root, 'CLAUDE.md', '# Common rules');
  put(root, 'module/AGENTS.md', '# Module rules');
  put(root, '.claude/skills/quality/SKILL.md', '# Skill');
  put(root, '.claude/skills/quality/scripts/run.sh', '#!/bin/sh\n');
  put(root, 'src/server.ts', 'outside the workspace');
  const { id } = projects.add(root);
  expect(projects.files(id)).toEqual(expect.arrayContaining([
    { path: 'CLAUDE.md', kind: 'text' },
    { path: 'module/AGENTS.md', kind: 'text' },
    { path: '.claude/skills/quality/scripts/run.sh', kind: 'resource' },
  ]));
  expect(projects.files(id).some((file) => file.path === 'src/server.ts')).toBe(false);
  projects.create(id, 'docs/interface/v1', true);
  projects.create(id, 'docs/interface/v1/notes.txt', false);
  const editor = projects.open(id, 'docs/interface/v1/notes.txt');
  projects.write(id, 'docs/interface/v1/notes.txt', 'notes', editor.revision);
  expect(content(root, 'docs/interface/v1/notes.txt')).toBe('notes');

  put(root, 'docs/interface/v1/notes.txt', 'external edit');
  expect(() => projects.write(id, 'docs/interface/v1/notes.txt', 'overwrite', editor.revision)).toThrow(/外部修改/);
  expect(() => projects.create(id, '../outside.md', false)).toThrow(/相对路径/);
  fs.symlinkSync(sandbox, path.join(root, 'external'), 'dir');
  expect(() => projects.create(id, 'external/unexpected.md', false)).toThrow(/软链接/);

  const rule = projects.link(id, 'CLAUDE.md', 'codex');
  expect(rule.target).toBe('AGENTS.md');
  expect(fs.readlinkSync(path.join(root, 'AGENTS.md'))).toBe('CLAUDE.md');
  const skill = projects.link(id, '.claude/skills/quality/SKILL.md', 'codex');
  expect(content(root, skill.target + '/scripts/run.sh')).toBe('#!/bin/sh\n');
  projects.unlink(id, rule.target);
  expect(fs.existsSync(path.join(root, 'AGENTS.md'))).toBe(false);
  expect(content(root, 'CLAUDE.md')).toBe('# Common rules');
  fs.unlinkSync(path.join(root, skill.target));
  put(root, skill.target + '/SKILL.md', 'local replacement');
  expect(() => projects.unlink(id, skill.target)).toThrow(/目标.*改变/);
});

it('only applies selected upstream changes, supports manual merges, and checks stale previews', async () => {
  const local = path.join(sandbox, 'local');
  const upstream = path.join(sandbox, 'upstream');
  for (const root of [local, upstream]) {
    put(root, 'AGENTS.md', 'common v1\n');
    put(root, 'docs/selected.md', 'selected v1\n');
    put(root, 'docs/unselected.md', 'unselected v1\n');
    put(root, 'docs/deleted.md', 'will be removed\n');
    put(root, '.claude/skills/quality/SKILL.md', '# Quality\n');
    put(root, '.claude/skills/quality/scripts/check.sh', '#!/bin/sh\nexit 0\n');
  }
  put(local, 'docs/local-only.md', 'keep local only\n');
  git(upstream, 'init', '-b', 'main');
  git(upstream, 'add', '.');
  git(upstream, 'commit', '-m', 'base');
  const { id } = projects.add(local);
  projects.setSource(id, { type: 'git', url: upstream, ref: 'main' });
  expect((await projects.preview(id)).changes).toEqual([]);
  put(local, 'AGENTS.md', 'local instructions\n');
  put(upstream, 'AGENTS.md', 'upstream instructions\n');
  put(upstream, 'docs/selected.md', 'selected v2\n');
  put(upstream, 'docs/unselected.md', 'unselected v2\n');
  fs.rmSync(path.join(upstream, 'docs/deleted.md'));
  fs.chmodSync(path.join(upstream, '.claude/skills/quality/scripts/check.sh'), 0o755);
  git(upstream, 'add', '-A');
  git(upstream, 'commit', '-m', 'changes');
  const partial = await projects.preview(id);
  expect(partial.changes).toEqual(expect.arrayContaining([
    { path: 'AGENTS.md', status: 'conflict' },
    { path: 'docs/deleted.md', status: 'removed' },
    { path: '.claude/skills/quality/scripts/check.sh', status: 'updated' },
  ]));
  expect(partial.changes.some((change) => change.path === 'docs/local-only.md')).toBe(false);
  expect(projects.review(id, partial.id, 'AGENTS.md').diff).toContain('upstream instructions');
  put(local, 'docs/unselected.md', 'local change after preview\n');
  const result = projects.apply(id, partial.id, [
    { path: 'docs/selected.md', action: 'replace' },
    { path: 'AGENTS.md', action: 'merge', content: 'merged instructions\n' },
    { path: 'docs/unselected.md', action: 'replace' },
    { path: '.claude/skills/quality/scripts/check.sh', action: 'replace' },
  ]);
  expect(result.applied).toBe(3);
  expect(result.issues[0]?.path).toBe('docs/unselected.md');
  expect(content(local, 'docs/selected.md')).toBe('selected v2\n');
  expect(content(local, 'docs/unselected.md')).toBe('local change after preview\n');
  expect(content(local, 'AGENTS.md')).toBe('merged instructions\n');
  expect(content(local, 'docs/deleted.md')).toBe('will be removed\n');
  expect(fs.statSync(path.join(local, '.claude/skills/quality/scripts/check.sh')).mode & 0o111).toBe(0o111);
  expect((await projects.preview(id)).changes.some((change) => change.path === 'AGENTS.md')).toBe(false);
}, 15_000);

it('browses project directories, previews source text, moves a complete directory and saves deleted files as snapshots', () => {
  const first = path.join(sandbox, 'first');
  const second = path.join(sandbox, 'second');
  put(first, 'handbook/guide.md', '# Overview');
  put(first, 'handbook/nested/data.json', '{"enabled":true}');
  put(second, 'existing/keep.txt', 'existing');
  put(first, '.git/config', 'git internal metadata');
  const origin = projects.add(first);
  const destination = projects.add(second);
  expect(projects.browse(origin.id, '').map((item) => item.path)).toEqual(['handbook']);
  expect(projects.browse(origin.id, 'handbook').map((item) => item.path)).toEqual(['handbook/nested', 'handbook/guide.md']);
  expect(projects.open(origin.id, 'handbook/nested/data.json')).toMatchObject({
    content: '{"enabled":true}', readOnly: true,
  });
  expect(() => projects.move(origin.id, 'handbook', destination.id, 'existing')).toThrow(/目标路径已存在/);
  projects.move(origin.id, 'handbook', destination.id, 'docs/imported');
  expect(fs.existsSync(path.join(first, 'handbook'))).toBe(false);
  expect(content(second, 'docs/imported/nested/data.json')).toBe('{"enabled":true}');
  expect(projects.files(destination.id)).toContainEqual({ path: 'docs/imported/guide.md', kind: 'text' });
  const backup = projects.remove(destination.id, 'docs/imported');
  expect(fs.existsSync(path.join(second, 'docs/imported'))).toBe(false);
  expect(content(backup, 'imported/guide.md')).toBe('# Overview');
  expect(() => projects.remove(origin.id, '.git')).toThrow(/相对路径/);
});
