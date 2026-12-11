import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { CanonicalMcpSpec, ExternalMcpUpdateDto } from '../shared/types';
import { checkRemoteLatestVersion } from './sources';

const execute = promisify(execFile);
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const npmName = /^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/i;
const pyName = /^[a-z0-9][a-z0-9._-]*$/i;
const npmVersion = /^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?(?:\+[a-z0-9.-]+)?$/i;
const pyVersion = /^\d+(?:\.\d+)*(?:(?:a|b|rc)\d+)?(?:\.post\d+)?(?:\.dev\d+)?(?:\+[a-z0-9.-]+)?$/i;

type LauncherSource = {
  kind: 'npx' | 'uvx';
  name: string;
  currentVersion: string | null;
  index: number;
  separator: '@' | '==';
};
type SystemSource = { kind: 'npm-global'; name: string; currentVersion: string; prefix: string };
type PipSource = { kind: 'pip'; name: string; currentVersion: string; python: string };
type ExternalSource = LauncherSource | SystemSource | PipSource;

function parseReference(value: string, ecosystem: 'npm' | 'pypi'): { name: string; pin: string | null; separator: '@' | '==' } | null {
  const at = value.lastIndexOf('@');
  const equal = value.indexOf('==');
  const separator = ecosystem === 'pypi' && equal > 0 ? '==' : '@';
  const split = separator === '==' ? equal : at;
  const name = split > 0 ? value.slice(0, split) : value;
  const raw = split > 0 ? value.slice(split + separator.length) : null;
  const validName = ecosystem === 'npm' ? npmName : pyName;
  const validVersion = ecosystem === 'npm' ? npmVersion : pyVersion;
  if (!validName.test(name) || (raw !== null && raw !== 'latest' && !validVersion.test(raw))) return null;
  return { name, pin: raw === 'latest' ? null : raw, separator };
}

function namedLauncher(spec: CanonicalMcpSpec): LauncherSource | null {
  const name = path.basename(spec.command ?? '').replace(/\.(?:exe|cmd)$/i, '');
  const args = spec.args ?? [];
  if (name === 'npx') {
    let index = 0;
    while (index < args.length && ['-y', '--yes', '--'].includes(args[index])) index++;
    const reference = parseReference(args[index] ?? '', 'npm');
    return reference && { kind: 'npx', name: reference.name, currentVersion: reference.pin, index, separator: '@' };
  }
  const offset = name === 'uvx' ? 0 : name === 'uv' && args[0] === 'tool' && args[1] === 'run' ? 2 : -1;
  if (offset < 0) return null;
  const from = args[offset] === '--from';
  if (from && (!args[offset + 2] || args[offset + 2].startsWith('-'))) return null;
  const index = from ? offset + 1 : offset;
  const reference = parseReference(args[index] ?? '', 'pypi');
  return reference && { kind: 'uvx', name: reference.name, currentVersion: reference.pin, index,
    separator: from ? '==' : '@' };
}

async function run(command: string, args: string[], cwd?: string, install = false): Promise<string> {
  const { stdout } = await execute(command, args, {
    cwd, timeout: install ? 180_000 : 16_000, maxBuffer: 2 * 1024 * 1024,
    env: { ...process.env, npm_config_update_notifier: 'false', PIP_DISABLE_PIP_VERSION_CHECK: '1' },
  });
  return stdout.trim();
}

function resolveExecutable(command: string, cwd?: string): string | null {
  const candidates = path.isAbsolute(command) ? [command]
    : command.includes('/') || command.includes('\\') ? (cwd ? [path.resolve(cwd, command)] : [])
      : (process.env.PATH ?? '').split(path.delimiter).filter(Boolean).map((dir) => path.resolve(dir, command));
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // The launcher may belong to a different environment.
    }
  }
  return null;
}

function underneath(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

async function detectGlobalNpm(file: string, cwd?: string): Promise<SystemSource | null> {
  const executable = fs.realpathSync(file);
  // npm global executables on Unix normally link through bin into lib/node_modules.
  if (!executable.split(path.sep).includes('node_modules')) return null;
  const prefix = await run(npm, ['prefix', '-g'], cwd);
  const modules = fs.realpathSync(await run(npm, ['root', '-g'], cwd));
  if (!underneath(modules, executable)) return null;
  const binRoot = process.platform === 'win32' ? prefix : path.join(prefix, 'bin');
  if (!underneath(fs.realpathSync(binRoot), path.join(fs.realpathSync(path.dirname(file)), path.basename(file)))) return null;
  const segments = path.relative(modules, executable).split(path.sep);
  const name = segments[0].startsWith('@') ? segments.slice(0, 2).join('/') : segments[0];
  if (!npmName.test(name)) return null;
  const packageRoot = path.join(modules, name);
  if (!underneath(fs.realpathSync(packageRoot), executable) || !underneath(modules, fs.realpathSync(packageRoot))) return null;
  const data = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8')) as {
    version?: string; name?: string; _from?: string;
  };
  if (data.name !== name || !data.version || !npmVersion.test(data.version)) return null;
  if (data._from && data._from !== name && !data._from.startsWith(name + '@')) return null;
  if (data._from?.startsWith(name + '@') && /[:/#]/.test(data._from.slice(name.length + 1))) return null;
  return { kind: 'npm-global', name, currentVersion: data.version, prefix };
}

async function detectVenvPip(file: string, args: string[], cwd?: string): Promise<PipSource | null> {
  if (!/^python(?:3(?:\.\d+)?)?(?:\.exe)?$/i.test(path.basename(file))
    || args[0] !== '-m' || !/^[a-zA-Z_]\w*(?:\.\w+)*$/.test(args[1] ?? '')) return null;
  const venv = path.dirname(path.dirname(file));
  if (!fs.existsSync(path.join(venv, 'pyvenv.cfg'))) return null;
  const query = [
    'import importlib.metadata as m, json, sys',
    'module=sys.argv[1].split(".")[0]',
    'out=[]',
    'for d in m.distributions():',
    ' if (d.read_text("INSTALLER") or "").strip()!="pip" or d.read_text("direct_url.json"): continue',
    ' top=(d.read_text("top_level.txt") or "").split()',
    ' if not top: top={str(f).split("/")[0].rsplit(".py",1)[0] for f in (d.files or [])}',
    ' if module in top: out.append((d.metadata["Name"],d.version))',
    'print(json.dumps(out))',
  ].join('\n');
  const packages = JSON.parse(await run(file, ['-I', '-c', query, args[1]], cwd)) as Array<[string, string]>;
  if (packages.length !== 1) return null;
  const [name, currentVersion] = packages[0];
  return pyName.test(name) && pyVersion.test(currentVersion) ? { kind: 'pip', name, currentVersion, python: file } : null;
}

export async function detectExternalMcp(spec: CanonicalMcpSpec): Promise<ExternalSource | null> {
  if (spec.runtime !== 'system_cmd' || spec.transport !== 'stdio' || !spec.command) return null;
  const launcher = namedLauncher(spec);
  if (launcher) return launcher;
  // Parsed launcher options must be understood before looking for an installed package.
  if (/^(?:npx|uv|uvx|npm)(?:\.(?:cmd|exe))?$/i.test(path.basename(spec.command))) return null;
  const executable = resolveExecutable(spec.command, spec.cwd);
  if (!executable) return null;
  return await detectGlobalNpm(executable, spec.cwd) ?? await detectVenvPip(executable, spec.args ?? [], spec.cwd);
}

function compareReleases(a: string, b: string): number {
  // Registry releases use different suffix rules. Compare stable dotted releases and known prereleases.
  function parts(value: string) {
    const match = /^(\d+(?:\.\d+)*)(.*)$/.exec(value)!;
    const tag = match[2].replace(/\+.*/, '');
    const rank = !tag ? 0 : tag.startsWith('.post') ? 1 : -1;
    return { number: match[1].split('.').map(Number), tag, rank };
  }
  const x = parts(a), y = parts(b);
  for (let i = 0; i < Math.max(x.number.length, y.number.length); i++) {
    const delta = (x.number[i] ?? 0) - (y.number[i] ?? 0);
    if (delta) return delta;
  }
  return x.rank - y.rank || x.tag.localeCompare(y.tag, 'en', { numeric: true });
}

export async function inspectExternalMcp(spec: CanonicalMcpSpec, source: ExternalSource): Promise<ExternalMcpUpdateDto> {
  const js = source.kind === 'npx' || source.kind === 'npm-global';
  let latest: unknown;
  if (js) {
    const launcherPath = source.kind === 'npx' ? resolveExecutable(spec.command!, spec.cwd) : null;
    const sameInstall = launcherPath && resolveExecutable(path.join(path.dirname(launcherPath), npm));
    latest = JSON.parse(await run(sameInstall || npm, ['view', source.name, 'version', '--json'], spec.cwd)) as unknown;
  } else if (source.kind === 'pip') {
    const versions = await run(source.python, ['-m', 'pip', 'index', 'versions', source.name], spec.cwd);
    latest = /^.+? \(([^)]+)\)$/m.exec(versions)?.[1];
  } else {
    latest = (await checkRemoteLatestVersion({ sourceType: 'pypi', sourceUrl: source.name, sourceRef: null, sourceSubpath: null, etag: null }))?.versionLabel;
  }
  if (typeof latest !== 'string' || !(js ? npmVersion : pyVersion).test(latest)) throw new Error('上游没有返回可升级的明确版本');
  return {
    method: source.kind, packageName: source.name, currentVersion: source.currentVersion, latestVersion: latest,
    updateAvailable: source.currentVersion === null || compareReleases(latest, source.currentVersion) > 0,
  };
}

export function withExternalPin(spec: CanonicalMcpSpec, source: LauncherSource, version: string): CanonicalMcpSpec {
  const args = [...(spec.args ?? [])];
  args[source.index] = source.name + source.separator + version;
  return { ...spec, args };
}

export async function installOriginalMcpVersion(spec: CanonicalMcpSpec, source: SystemSource | PipSource, version: string): Promise<void> {
  if (source.kind === 'npm-global') {
    if (!npmVersion.test(version)) throw new Error('npm 上游版本无效');
    await run(npm, ['install', '-g', '--prefix', source.prefix, '--', `${source.name}@${version}`], spec.cwd, true);
  } else {
    if (!pyVersion.test(version)) throw new Error('PyPI 上游版本无效');
    await run(source.python, ['-m', 'pip', 'install', '--upgrade', `${source.name}==${version}`], spec.cwd, true);
  }
}
