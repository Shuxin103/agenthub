import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { applyEdits, modify, parse as parseJsonc } from 'jsonc-parser';
import * as TOML from 'smol-toml';
import YAML from 'yaml';
import type {
  CanonicalMcpSpec,
  McpConfigFormat,
  McpSchemaAdapter,
} from '../shared/types';
import { HubStore } from './store';

export interface McpPatchTarget {
  configPath: string;
  format: McpConfigFormat;
  rootKey: string;
  adapter: McpSchemaAdapter;
}

/**
 * 将 CanonicalMcpSpec 翻译为特定 Agent 所需的条目结构
 */
export function translateMcpEntry(
  spec: CanonicalMcpSpec,
  adapter: McpSchemaAdapter,
  resolvedEnv: Record<string, string>
): Record<string, unknown> {
  const hasEnv = Object.keys(resolvedEnv).length > 0;
  const hasHeaders = spec.headers && Object.keys(spec.headers).length > 0;

  switch (adapter) {
    case 'windsurf': {
      if (spec.transport !== 'stdio' && spec.url) {
        return {
          serverUrl: spec.url,
          ...(hasHeaders ? { headers: spec.headers } : {}),
        };
      }
      return {
        command: spec.command ?? '',
        args: spec.args ?? [],
        ...(hasEnv ? { env: resolvedEnv } : {}),
      };
    }

    case 'vscode': {
      if (spec.transport !== 'stdio' && spec.url) {
        return {
          type: 'http',
          url: spec.url,
          ...(hasHeaders ? { headers: spec.headers } : {}),
        };
      }
      return {
        type: 'stdio',
        command: spec.command ?? '',
        args: spec.args ?? [],
        ...(hasEnv ? { env: resolvedEnv } : {}),
      };
    }

    case 'opencode': {
      if (spec.transport !== 'stdio' && spec.url) {
        return {
          type: 'remote',
          url: spec.url,
          enabled: true,
          ...(hasHeaders ? { headers: spec.headers } : {}),
        };
      }
      return {
        type: 'local',
        command: [spec.command ?? '', ...(spec.args ?? [])].filter(Boolean),
        enabled: true,
        ...(hasEnv ? { environment: resolvedEnv } : {}),
      };
    }

    case 'zed': {
      if (spec.transport !== 'stdio' && spec.url) {
        return {
          url: spec.url,
          ...(hasHeaders ? { headers: spec.headers } : {}),
        };
      }
      return {
        command: {
          path: spec.command ?? '',
          args: spec.args ?? [],
          ...(hasEnv ? { env: resolvedEnv } : {}),
        },
      };
    }

    case 'goose': {
      if (spec.transport !== 'stdio' && spec.url) {
        return {
          name: spec.slug,
          type: 'sse',
          uri: spec.url,
          enabled: true,
          ...(hasEnv ? { envs: resolvedEnv } : {}),
        };
      }
      return {
        name: spec.slug,
        type: 'stdio',
        cmd: spec.command ?? '',
        args: spec.args ?? [],
        enabled: true,
        ...(hasEnv ? { envs: resolvedEnv } : {}),
      };
    }

    case 'codex': {
      if (spec.transport !== 'stdio' && spec.url) {
        return {
          url: spec.url,
          ...(hasHeaders ? { http_headers: spec.headers } : {}),
        };
      }
      return {
        command: spec.command ?? '',
        ...(spec.cwd ? { cwd: spec.cwd } : {}),
        args: spec.args ?? [],
        ...(hasEnv ? { env: resolvedEnv } : {}),
      };
    }

    case 'amp':
    case 'standard':
    default: {
      if (spec.transport !== 'stdio' && spec.url) {
        return {
          url: spec.url,
          ...(spec.transport === 'sse' ? { type: 'sse' } : { type: 'http' }),
          ...(hasHeaders ? { headers: spec.headers } : {}),
        };
      }
      return {
        command: spec.command ?? '',
        ...(spec.cwd ? { cwd: spec.cwd } : {}),
        args: spec.args ?? [],
        ...(hasEnv ? { env: resolvedEnv } : {}),
      };
    }
  }
}

/**
 * 反向解析任意 Agent 配置文件中现有的 MCP 条目（用于存量接管扫描）
 */
export function readExistingMcpEntries(target: McpPatchTarget): CanonicalMcpSpec[] {
  if (!fs.existsSync(target.configPath)) return [];
  const raw = fs.readFileSync(target.configPath, 'utf8');
  if (!raw.trim()) return [];

  let container: Record<string, unknown>;
  try {
    container = readMcpContainer(raw, target);
  } catch {
    return [];
  }

  const results: CanonicalMcpSpec[] = [];
  for (const [slug, val] of Object.entries(container as Record<string, unknown>)) {
    if (!val || typeof val !== 'object') continue;
    const obj = val as Record<string, unknown>;
    const spec = reverseParseEntry(slug, obj, target.adapter);
    if (spec) results.push(spec);
  }
  return results;
}

function readMcpContainer(raw: string, target: McpPatchTarget): Record<string, unknown> {
  if (!raw.trim()) return {};
  let parsed: unknown;
  if (target.format === 'json' || target.format === 'jsonc') {
    const errors: Parameters<typeof parseJsonc>[1] = [];
    parsed = parseJsonc(raw, errors, { allowTrailingComma: target.format === 'jsonc' });
    if (errors.length) throw new Error(`MCP 配置格式无效：${target.configPath}`);
  } else if (target.format === 'yaml') {
    parsed = YAML.parse(raw);
  } else {
    parsed = TOML.parse(raw);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`MCP 配置顶层须为对象：${target.configPath}`);
  }
  const container = (parsed as Record<string, unknown>)[target.rootKey];
  if (container === undefined) return {};
  if (!container || typeof container !== 'object' || Array.isArray(container)) {
    throw new Error(`MCP 配置容器格式无效：${target.configPath}`);
  }
  return container as Record<string, unknown>;
}

function reverseParseEntry(
  slug: string,
  obj: Record<string, unknown>,
  adapter: McpSchemaAdapter
): CanonicalMcpSpec | null {
  // Remote URL 检测
  const remoteUrl =
    (typeof obj.url === 'string' && obj.url) ||
    (typeof obj.serverUrl === 'string' && obj.serverUrl) ||
    (typeof obj.uri === 'string' && obj.uri) ||
    null;

  if (remoteUrl) {
    const headers =
      (obj.headers as Record<string, string>) ||
      (obj.http_headers as Record<string, string>) ||
      undefined;
    return {
      slug,
      transport: obj.type === 'sse' ? 'sse' : 'streamable_http',
      runtime: 'remote_url',
      url: remoteUrl,
      headers,
      envSchema: [],
    };
  }

  // Stdio 解析
  let command = '';
  let args: string[] = [];
  let envObj: Record<string, string> = {};

  if (adapter === 'opencode' && Array.isArray(obj.command)) {
    command = String(obj.command[0] ?? '');
    args = obj.command.slice(1).map(String);
    envObj = (obj.environment as Record<string, string>) ?? {};
  } else if (adapter === 'zed' && obj.command && typeof obj.command === 'object') {
    const cmdObj = obj.command as Record<string, unknown>;
    command = String(cmdObj.path ?? '');
    args = Array.isArray(cmdObj.args) ? cmdObj.args.map(String) : [];
    envObj = (cmdObj.env as Record<string, string>) ?? {};
  } else if (adapter === 'goose') {
    command = String(obj.cmd ?? obj.command ?? '');
    args = Array.isArray(obj.args) ? obj.args.map(String) : [];
    envObj = (obj.envs as Record<string, string>) ?? {};
  } else {
    command = String(obj.command ?? '');
    args = Array.isArray(obj.args) ? obj.args.map(String) : [];
    envObj = (obj.env as Record<string, string>) ?? {};
  }

  if (!command) return null;

  const envSchema = Object.keys(envObj).map((k) => ({
    key: k,
    required: false,
    secret: /key|token|secret|pass|auth/i.test(k),
  }));

  return {
    slug,
    transport: 'stdio',
    runtime: 'system_cmd',
    command,
    ...(typeof obj.cwd === 'string' ? { cwd: obj.cwd } : {}),
    args,
    envSchema,
    plainEnv: envObj,
  };
}

/**
 * 非侵入式写入或删除单个 MCP 条目：
 * - 写前自动备份原配置文件（首次或每次变更）
 * - JSON/JSONC 使用 jsonc-parser modify，保留原注释与所有无关字段
 * - YAML 使用 yaml Document AST，保留原注释与所有无关字段
 * - TOML 精准读写 [mcp_servers.<slug>]，保留原文件其他段落与注释
 * - 原子写盘（tmp + rename）
 */
export class McpConfigPatcher {
  constructor(private store: HubStore) {}

  upsertMcp(
    target: McpPatchTarget,
    spec: CanonicalMcpSpec,
    resolvedEnv: Record<string, string>
  ): { backupPath: string | null } {
    const entry = translateMcpEntry(spec, target.adapter, resolvedEnv);
    return this.mutateFile(target, spec.slug, entry);
  }

  removeMcp(target: McpPatchTarget, slug: string): { backupPath: string | null } {
    if (!fs.existsSync(target.configPath)) {
      return { backupPath: null };
    }
    return this.mutateFile(target, slug, undefined);
  }

  hasMcpEntry(target: McpPatchTarget, slug: string): boolean {
    try {
      return this.entryHash(target, slug) !== null;
    } catch {
      return false;
    }
  }

  readEntry(target: McpPatchTarget, slug: string): Record<string, unknown> | null {
    if (!this.store.existsLstat(target.configPath)) return null;
    const entries = readMcpContainer(fs.readFileSync(target.configPath, 'utf8'), target);
    const entry = Object.hasOwn(entries, slug) ? entries[slug] : null;
    return entry && typeof entry === 'object' && !Array.isArray(entry)
      ? entry as Record<string, unknown> : null;
  }

  upsertEntry(target: McpPatchTarget, slug: string, value: Record<string, unknown>): { backupPath: string | null } {
    return this.mutateFile(target, slug, value);
  }

  entryHash(target: McpPatchTarget, slug: string): string | null {
    if (!this.store.existsLstat(target.configPath)) return null;
    const entries = readMcpContainer(fs.readFileSync(target.configPath, 'utf8'), target);
    if (!Object.hasOwn(entries, slug)) return null;
    return createHash('sha256').update(JSON.stringify(entries[slug])).digest('hex');
  }

  private mutateFile(
    target: McpPatchTarget,
    slug: string,
    newEntry: Record<string, unknown> | undefined
  ): { backupPath: string | null } {
    fs.mkdirSync(path.dirname(target.configPath), { recursive: true });
    let backupPath: string | null = null;
    const existed = this.store.existsLstat(target.configPath);
    const stat = existed ? fs.lstatSync(target.configPath) : null;
    if (stat && !stat.isFile()) throw new Error(`MCP 配置路径需要是普通文件：${target.configPath}`);
    if (existed) {
      backupPath = this.store.backupPath(
        target.configPath,
        `mcp_${path.basename(target.configPath, path.extname(target.configPath))}_${slug}`
      );
    }

    const original = existed ? fs.readFileSync(target.configPath, 'utf8') : '';
    readMcpContainer(original, target);
    let updated: string;

    if (target.format === 'json' || target.format === 'jsonc') {
      updated = patchJsoncContent(original, target.rootKey, slug, newEntry);
    } else if (target.format === 'yaml') {
      updated = patchYamlContent(original, target.rootKey, slug, newEntry);
    } else {
      updated = patchTomlContent(original, target.rootKey, slug, newEntry);
    }

    const tmp = `${target.configPath}.agenthub-tmp-${process.pid}-${Date.now()}`;
    const entries = readMcpContainer(updated, target);
    if ((newEntry !== undefined) !== Object.hasOwn(entries, slug)) throw new Error('配置补丁结果校验失败');
    try {
      fs.writeFileSync(tmp, updated, { encoding: 'utf8', mode: stat ? stat.mode & 0o777 : 0o600 });
      fs.renameSync(tmp, target.configPath);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    return { backupPath };
  }
}

export function patchJsoncContent(
  original: string,
  rootKey: string,
  slug: string,
  newEntry: Record<string, unknown> | undefined
): string {
  const baseText = original.trim() ? original : '{}\n';
  const edits = modify(baseText, [rootKey, slug], newEntry, {
    formattingOptions: {
      insertSpaces: true,
      tabSize: 2,
      eol: '\n',
    },
  });
  const result = applyEdits(baseText, edits);
  return result.endsWith('\n') ? result : `${result}\n`;
}

export function patchYamlContent(
  original: string,
  rootKey: string,
  slug: string,
  newEntry: Record<string, unknown> | undefined
): string {
  const doc = original.trim() ? YAML.parseDocument(original) : new YAML.Document({});
  if (newEntry === undefined) {
    doc.deleteIn([rootKey, slug]);
  } else {
    doc.setIn([rootKey, slug], newEntry);
  }
  const out = doc.toString();
  return out.endsWith('\n') ? out : `${out}\n`;
}

/**
 * TOML 无损补丁：保留原文件注释与其他 section，仅替换或追加 [rootKey.slug] 及其子表 [rootKey.slug.env]
 */
export function patchTomlContent(
  original: string,
  rootKey: string,
  slug: string,
  newEntry: Record<string, unknown> | undefined
): string {
  // 1. 先移除原文件中属于 [rootKey.slug] 及 [rootKey.slug.*] 的块
  const lines = original ? original.replace(/\r\n/g, '\n').split('\n') : [];
  const escapedRoot = escapeRegex(rootKey);
  const escapedSlug = escapeRegex(slug);
  const sectionHeaderRegex = new RegExp(
    `^\\s*\\[${escapedRoot}\\.(?:"${escapedSlug}"|'${escapedSlug}'|${escapedSlug})(?:\\.[^\\]]+)?\\]\\s*(?:#.*)?$`
  );
  const anyHeaderRegex = /^\s*\[[^\]]+\]\s*(?:#.*)?$/;

  const kept: string[] = [];
  let skipping = false;
  for (const line of lines) {
    if (sectionHeaderRegex.test(line)) {
      skipping = true;
      continue;
    }
    if (skipping && anyHeaderRegex.test(line)) {
      skipping = false;
    }
    if (!skipping) {
      kept.push(line);
    }
  }

  let body = kept.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();

  if (newEntry !== undefined) {
    const serialized = TOML.stringify({
      [rootKey]: {
        [slug]: newEntry,
      },
    }).trim();
    body = body ? `${body}\n\n${serialized}\n` : `${serialized}\n`;
  } else {
    body = body ? `${body}\n` : '';
  }
  return body;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
