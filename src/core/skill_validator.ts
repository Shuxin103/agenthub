import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import matter from 'gray-matter';

const execFileAsync = promisify(execFile);

export interface SkillValidationResult {
  valid: boolean;
  name: string;
  description: string;
  warnings: string[];
  scriptsChmodCount: number;
  depsInstalled: string[];
  skillMdContent: string;
}

const SCRIPT_EXTENSIONS = new Set(['.sh', '.bash', '.zsh', '.py', '.rb', '.pl', '.mjs', '.cjs']);

/**
 * 解析并校验 Skill 目录，确保在所有 Agent 中 100% 完美可用：
 * 1. 校验 SKILL.md 与 YAML Frontmatter
 * 2. 自动为 scripts/ 及含 shebang 的脚本补齐 chmod +x
 * 3. 可选在隔离目录安装 package.json / pyproject.toml 私有依赖
 */
export async function validateAndPrepareSkillDir(
  skillDir: string,
  fallbackSlug: string,
  options?: { installDeps?: boolean }
): Promise<SkillValidationResult> {
  const warnings: string[] = [];
  const skillMdPath = findSkillMd(skillDir);
  let name = fallbackSlug;
  let description = '';
  let skillMdContent = '';

  if (!skillMdPath) {
    warnings.push('未在 Skill 根目录找到 SKILL.md，部分 Agent 可能无法识别该 Skill');
  } else {
    skillMdContent = fs.readFileSync(skillMdPath, 'utf8');
    try {
      const parsed = matter(skillMdContent);
      const data = parsed.data as Record<string, unknown>;
      if (typeof data.name === 'string' && data.name.trim()) {
        name = data.name.trim();
      } else {
        warnings.push('SKILL.md frontmatter 缺少 name 字段，已回退使用目录名');
      }
      if (typeof data.description === 'string' && data.description.trim()) {
        description = data.description.trim();
      } else {
        warnings.push('SKILL.md frontmatter 缺少 description 字段，Agent 可能无法精准触发该 Skill');
      }
    } catch (err) {
      warnings.push(`SKILL.md frontmatter YAML 解析失败: ${(err as Error).message}`);
    }
  }

  // 自动修复脚本执行权限（Unix）
  const scriptsChmodCount = fixScriptPermissions(skillDir);

  // 可选：安装 Skill 私有依赖
  const depsInstalled: string[] = [];
  if (options?.installDeps) {
    const pkgJsonPath = path.join(skillDir, 'package.json');
    if (fs.existsSync(pkgJsonPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
        if (pkg.dependencies && Object.keys(pkg.dependencies).length > 0) {
          const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
          const hasLock = fs.existsSync(path.join(skillDir, 'package-lock.json'));
          await execFileAsync(
            npmCmd,
            [hasLock ? 'ci' : 'install', '--omit=dev', '--no-audit', '--no-fund'],
            { cwd: skillDir, timeout: 120_000 }
          );
          depsInstalled.push('npm');
        }
      } catch (err) {
        warnings.push(`Node 私有依赖自动安装失败（不影响安装）: ${(err as Error).message}`);
      }
    }

    const reqTxt = path.join(skillDir, 'requirements.txt');
    const pyproject = path.join(skillDir, 'pyproject.toml');
    if (fs.existsSync(pyproject) || fs.existsSync(reqTxt)) {
      try {
        await execFileAsync('uv', ['--version'], { timeout: 5_000 });
        if (fs.existsSync(pyproject)) {
          await execFileAsync('uv', ['sync', '--no-dev'], { cwd: skillDir, timeout: 120_000 });
          depsInstalled.push('uv-sync');
        } else {
          await execFileAsync('uv', ['venv', '.venv'], { cwd: skillDir, timeout: 30_000 });
          await execFileAsync('uv', ['pip', 'install', '-r', 'requirements.txt'], {
            cwd: skillDir,
            timeout: 120_000,
          });
          depsInstalled.push('uv-pip');
        }
      } catch {
        // uv 不可用或安装失败时静默记录警告，不阻断 Skill 安装
        warnings.push('检测到 Python 依赖声明，但未自动初始化 .venv（可按需手动安装）');
      }
    }
  }

  return {
    valid: Boolean(skillMdPath),
    name,
    description,
    warnings,
    scriptsChmodCount,
    depsInstalled,
    skillMdContent,
  };
}

export function findSkillMd(dir: string): string | null {
  for (const name of ['SKILL.md', 'skill.md', 'Skill.md']) {
    const candidate = path.join(dir, name);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

export interface SkillDirLayoutInfo {
  status: 'ok' | 'empty' | 'nested_skill_md' | 'missing_skill_md';
  nestedPaths: string[];
}

const SKIP_SCAN_DIRS = new Set(['.git', 'node_modules', '.venv', '__pycache__', '.pytest_cache']);

/**
 * 进一步诊断缺少根目录 SKILL.md 的目录类型：空目录 vs 子目录含 SKILL.md（未展开源码包/整仓）vs 其它
 */
export function inspectSkillDirLayout(dir: string): SkillDirLayoutInfo {
  if (findSkillMd(dir)) {
    return { status: 'ok', nestedPaths: [] };
  }
  let topEntries: fs.Dirent[];
  try {
    topEntries = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.name !== '.DS_Store' && e.name !== '.git');
  } catch {
    return { status: 'missing_skill_md', nestedPaths: [] };
  }
  if (topEntries.length === 0) {
    return { status: 'empty', nestedPaths: [] };
  }

  const nestedPaths: string[] = [];
  const walk = (cur: string, relBase: string, depth: number) => {
    if (depth > 3 || nestedPaths.length >= 5) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (nestedPaths.length >= 5) return;
      if (SKIP_SCAN_DIRS.has(entry.name) || entry.name === '.DS_Store') continue;
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        walk(full, rel, depth + 1);
      } else if (depth > 0 && /^skill\.md$/i.test(entry.name)) {
        nestedPaths.push(rel);
      }
    }
  };
  walk(dir, '', 0);

  if (nestedPaths.length > 0) {
    return { status: 'nested_skill_md', nestedPaths };
  }
  return { status: 'missing_skill_md', nestedPaths: [] };
}

export function readSkillMetadataSync(dir: string, fallbackSlug: string): {
  name: string;
  description: string;
  hasSkillMd: boolean;
  content: string;
} {
  const skillMd = findSkillMd(dir);
  if (!skillMd) {
    return { name: fallbackSlug, description: '', hasSkillMd: false, content: '' };
  }
  const content = fs.readFileSync(skillMd, 'utf8');
  try {
    const parsed = matter(content);
    const data = parsed.data as Record<string, unknown>;
    return {
      name: typeof data.name === 'string' && data.name.trim() ? data.name.trim() : fallbackSlug,
      description: typeof data.description === 'string' ? data.description.trim() : '',
      hasSkillMd: true,
      content,
    };
  } catch {
    return { name: fallbackSlug, description: '', hasSkillMd: true, content };
  }
}

export function fixScriptPermissions(rootDir: string): number {
  if (process.platform === 'win32') return 0;
  let fixed = 0;

  const walk = (cur: string, insideScriptsDir: boolean) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '.venv') {
        continue;
      }
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        walk(full, insideScriptsDir || entry.name === 'scripts' || entry.name === 'bin');
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        const shouldExec = insideScriptsDir || SCRIPT_EXTENSIONS.has(ext) || hasShebang(full);
        if (shouldExec) {
          try {
            const st = fs.statSync(full);
            if ((st.mode & 0o111) === 0) {
              fs.chmodSync(full, st.mode | 0o755);
              fixed++;
            }
          } catch {
            // ignore chmod failure
          }
        }
      }
    }
  };

  walk(rootDir, false);
  return fixed;
}

function hasShebang(filePath: string): boolean {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(2);
    const bytes = fs.readSync(fd, buf, 0, 2, 0);
    fs.closeSync(fd);
    return bytes === 2 && buf[0] === 0x23 && buf[1] === 0x21; // #!
  } catch {
    return false;
  }
}

const stubReasonCache = new Map<string, { sig: string; reason: string | null }>();

/**
 * 识别明显不可直接执行的空壳/占位 Skill（基于文件元数据缓存，重复调用零文件内容读取）：
 * 1. OpenDesign catalog-only 索引条目（仅含目录说明，未打包完整上游工作流）
 * 2. 未完成的翻译 WIP 占位文件（如「日本語翻訳が必要です」）
 */
export function detectSkillStubReason(skillDir: string): string | null {
  const mdPath = findSkillMd(skillDir);
  if (!mdPath) return null;
  let st: fs.BigIntStats;
  try {
    st = fs.statSync(mdPath, { bigint: true });
  } catch {
    return null;
  }
  const sig = `${st.size}:${st.mtimeNs}:${st.ctimeNs}:${st.ino}`;
  const cached = stubReasonCache.get(mdPath);
  if (cached && cached.sig === sig) {
    return cached.reason;
  }

  let reason: string | null = null;
  // 空壳/目录占位文件通常小于 8 KB，大文件直接跳过正文读取
  if (st.size <= 8192n) {
    try {
      const content = fs.readFileSync(mdPath, 'utf8');
      const lower = content.toLowerCase();
      if (
        lower.includes('this catalogue entry advertises the skill') ||
        lower.includes('catalog-only') ||
        lower.includes('not bundled in opendesign')
      ) {
        reason = 'OpenDesign catalog-only 目录占位（不含完整上游工作流）';
      } else if (
        content.includes('日本語翻訳が必要です') ||
        content.includes('このファイルの翻訳は実装中です')
      ) {
        reason = '未完成的翻译占位文件（建议切回上游主目录重新更新）';
      }
    } catch {
      reason = null;
    }
  }

  if (stubReasonCache.size >= 5000) {
    const oldest = stubReasonCache.keys().next().value;
    if (oldest !== undefined) stubReasonCache.delete(oldest);
  }
  stubReasonCache.set(mdPath, { sig, reason });
  return reason;
}
