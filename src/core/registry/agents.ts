import os from 'node:os';
import path from 'node:path';
import type { AgentDefinition } from '../../shared/types';

export interface PlatformEnv {
  platform: NodeJS.Platform;
  homeDir: string;
  appDataDir: string;
  vscodeGlobalDir: string;
}

export function getPlatformEnv(overrides?: Partial<PlatformEnv>): PlatformEnv {
  const platform = overrides?.platform ?? process.platform;
  const homeDir = overrides?.homeDir ?? os.homedir();
  const appDataDir =
    overrides?.appDataDir ??
    (platform === 'darwin'
      ? path.join(homeDir, 'Library', 'Application Support')
      : platform === 'win32'
        ? process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming')
        : path.join(homeDir, '.config'));
  const vscodeGlobalDir =
    overrides?.vscodeGlobalDir ?? path.join(appDataDir, 'Code', 'User', 'globalStorage');

  return { platform, homeDir, appDataDir, vscodeGlobalDir };
}

export function expandPathTemplate(template: string | undefined, env: PlatformEnv): string | null {
  if (!template) return null;
  let resolved = template;
  if (resolved.startsWith('~/') || resolved === '~') {
    resolved = path.join(env.homeDir, resolved.slice(2));
  }
  resolved = resolved
    .replace(/\$VSCODE_GLOBAL/g, env.vscodeGlobalDir)
    .replace(/\$APPDATA/g, env.appDataDir)
    .replace(/\$HOME/g, env.homeDir);

  return env.platform === 'win32'
    ? resolved.replace(/\//g, '\\')
    : path.normalize(resolved);
}

function plat(common: string): { darwin: string; win32: string; linux: string } {
  return { darwin: common, win32: common, linux: common };
}

/**
 * 市面主流 25 个 AI Coding / Desktop Agent 内置注册表
 * 包含 Skills 目录、MCP 配置文件、全局指令文件（CLAUDE.md / AGENTS.md / GEMINI.md 等）
 */
export const BUILTIN_AGENTS: AgentDefinition[] = [
  // ===================== A. AI 原生 IDE (7) =====================
  {
    id: 'cursor',
    name: 'Cursor',
    category: 'ide',
    description: 'Cursor AI 代码编辑器',
    supportsSkills: true,
    supportsMcp: true,
    supportsRules: true,
    readsUniversalSkills: true,
    mcpFormat: 'json',
    mcpRootKey: 'mcpServers',
    mcpSchemaAdapter: 'standard',
    defaultSkillsPath: plat('~/.cursor/skills'),
    defaultMcpPath: plat('~/.cursor/mcp.json'),
    defaultRulesPath: plat('~/.cursor/AGENTS.md'),
    detectPaths: {
      darwin: ['/Applications/Cursor.app', '~/.cursor', '$APPDATA/Cursor'],
      win32: ['~/.cursor', '$APPDATA/Cursor'],
      linux: ['~/.cursor', '$APPDATA/Cursor'],
    },
  },
  {
    id: 'windsurf',
    name: 'Windsurf',
    category: 'ide',
    description: 'Codeium / Windsurf AI IDE',
    supportsSkills: true,
    supportsMcp: true,
    supportsRules: true,
    readsUniversalSkills: true,
    mcpFormat: 'json',
    mcpRootKey: 'mcpServers',
    mcpSchemaAdapter: 'windsurf',
    defaultSkillsPath: plat('~/.codeium/windsurf/skills'),
    defaultMcpPath: plat('~/.codeium/windsurf/mcp_config.json'),
    defaultRulesPath: plat('~/.codeium/windsurf/memories/global_rules.md'),
    detectPaths: {
      darwin: ['/Applications/Windsurf.app', '~/.codeium/windsurf'],
      win32: ['~/.codeium/windsurf', '$APPDATA/Windsurf'],
      linux: ['~/.codeium/windsurf', '$APPDATA/Windsurf'],
    },
  },
  {
    id: 'antigravity',
    name: 'Antigravity',
    category: 'ide',
    description: 'Google Antigravity Agentic IDE',
    supportsSkills: true,
    supportsMcp: true,
    supportsRules: true,
    readsUniversalSkills: true,
    mcpFormat: 'json',
    mcpRootKey: 'mcpServers',
    mcpSchemaAdapter: 'standard',
    defaultSkillsPath: plat('~/.gemini/config/skills'),
    defaultMcpPath: plat('~/.gemini/antigravity/mcp_config.json'),
    defaultRulesPath: plat('~/.gemini/GEMINI.md'),
    detectPaths: {
      darwin: ['/Applications/Antigravity.app', '~/.gemini/antigravity', '~/.gemini/config'],
      win32: ['~/.gemini/antigravity', '~/.gemini/config'],
      linux: ['~/.gemini/antigravity', '~/.gemini/config'],
    },
  },
  {
    id: 'trae',
    name: 'Trae / Trae CN',
    category: 'ide',
    description: '字节跳动 Trae AI IDE',
    supportsSkills: true,
    supportsMcp: true,
    supportsRules: true,
    readsUniversalSkills: true,
    mcpFormat: 'json',
    mcpRootKey: 'mcpServers',
    mcpSchemaAdapter: 'standard',
    defaultSkillsPath: plat('~/.trae/skills'),
    defaultMcpPath: plat('$APPDATA/Trae/User/mcp.json'),
    defaultRulesPath: plat('~/.trae/AGENTS.md'),
    detectPaths: {
      darwin: ['/Applications/Trae.app', '/Applications/Trae CN.app', '~/.trae', '$APPDATA/Trae'],
      win32: ['~/.trae', '$APPDATA/Trae'],
      linux: ['~/.trae', '$APPDATA/Trae'],
    },
  },
  {
    id: 'kiro',
    name: 'Kiro',
    category: 'ide',
    description: 'AWS Kiro Spec-driven AI IDE',
    supportsSkills: true,
    supportsMcp: true,
    supportsRules: true,
    readsUniversalSkills: true,
    mcpFormat: 'json',
    mcpRootKey: 'mcpServers',
    mcpSchemaAdapter: 'standard',
    defaultSkillsPath: plat('~/.kiro/skills'),
    defaultMcpPath: plat('~/.kiro/settings/mcp.json'),
    defaultRulesPath: plat('~/.kiro/steering/AGENTS.md'),
    detectPaths: {
      darwin: ['/Applications/Kiro.app', '~/.kiro'],
      win32: ['~/.kiro', '$APPDATA/Kiro'],
      linux: ['~/.kiro', '$APPDATA/Kiro'],
    },
  },
  {
    id: 'zed',
    name: 'Zed',
    category: 'ide',
    description: 'Zed 高性能编辑器（context_servers）',
    supportsSkills: true,
    supportsMcp: true,
    supportsRules: true,
    readsUniversalSkills: false,
    mcpFormat: 'jsonc',
    mcpRootKey: 'context_servers',
    mcpSchemaAdapter: 'zed',
    defaultSkillsPath: plat('~/.config/zed/skills'),
    defaultMcpPath: plat('~/.config/zed/settings.json'),
    defaultRulesPath: plat('~/.config/zed/AGENTS.md'),
    detectPaths: {
      darwin: ['/Applications/Zed.app', '~/.config/zed'],
      win32: ['~/.config/zed', '$APPDATA/Zed'],
      linux: ['~/.config/zed'],
    },
  },
  {
    id: 'qoder',
    name: 'Qoder',
    category: 'ide',
    description: 'Qoder AI IDE',
    supportsSkills: true,
    supportsMcp: true,
    supportsRules: true,
    readsUniversalSkills: true,
    mcpFormat: 'json',
    mcpRootKey: 'mcpServers',
    mcpSchemaAdapter: 'standard',
    defaultSkillsPath: plat('~/.qoder/skills'),
    defaultMcpPath: plat('~/.qoder/mcp.json'),
    defaultRulesPath: plat('~/.qoder/AGENTS.md'),
    detectPaths: {
      darwin: ['/Applications/Qoder.app', '~/.qoder'],
      win32: ['~/.qoder', '$APPDATA/Qoder'],
      linux: ['~/.qoder'],
    },
  },

  // ===================== B. 主流 IDE 插件 / 扩展 (7) =====================
  {
    id: 'vscode-copilot',
    name: 'VS Code / Copilot',
    category: 'extension',
    description: 'VS Code 与 GitHub Copilot Agent',
    supportsSkills: true,
    supportsMcp: true,
    supportsRules: true,
    readsUniversalSkills: true,
    mcpFormat: 'json',
    mcpRootKey: 'servers',
    mcpSchemaAdapter: 'vscode',
    defaultSkillsPath: plat('~/.copilot/skills'),
    defaultMcpPath: plat('$APPDATA/Code/User/mcp.json'),
    defaultRulesPath: plat('~/.copilot/copilot-instructions.md'),
    detectPaths: {
      darwin: ['/Applications/Visual Studio Code.app', '$APPDATA/Code', '~/.copilot'],
      win32: ['$APPDATA/Code', '~/.copilot'],
      linux: ['$APPDATA/Code', '~/.copilot'],
    },
  },
  {
    id: 'cline',
    name: 'Cline',
    category: 'extension',
    description: 'VS Code Cline 自主编程插件',
    supportsSkills: true,
    supportsMcp: true,
    supportsRules: true,
    readsUniversalSkills: false,
    mcpFormat: 'json',
    mcpRootKey: 'mcpServers',
    mcpSchemaAdapter: 'standard',
    defaultSkillsPath: plat('~/.cline/skills'),
    defaultMcpPath: plat('$VSCODE_GLOBAL/saoudrizwan.claude-dev/settings/cline_mcp_settings.json'),
    defaultRulesPath: plat('~/.cline/AGENTS.md'),
    detectPaths: {
      darwin: ['$VSCODE_GLOBAL/saoudrizwan.claude-dev', '~/.cline'],
      win32: ['$VSCODE_GLOBAL/saoudrizwan.claude-dev', '~/.cline'],
      linux: ['$VSCODE_GLOBAL/saoudrizwan.claude-dev', '~/.cline'],
    },
  },
  {
    id: 'roo-code',
    name: 'Roo Code',
    category: 'extension',
    description: 'VS Code Roo Code 多角色编程插件',
    supportsSkills: true,
    supportsMcp: true,
    supportsRules: true,
    readsUniversalSkills: false,
    mcpFormat: 'json',
    mcpRootKey: 'mcpServers',
    mcpSchemaAdapter: 'standard',
    defaultSkillsPath: plat('~/.roo/skills'),
    defaultMcpPath: plat('$VSCODE_GLOBAL/rooveterinaryinc.roo-cline/settings/mcp_settings.json'),
    defaultRulesPath: plat('~/.roo/rules/AGENTS.md'),
    detectPaths: {
      darwin: ['$VSCODE_GLOBAL/rooveterinaryinc.roo-cline', '~/.roo'],
      win32: ['$VSCODE_GLOBAL/rooveterinaryinc.roo-cline', '~/.roo'],
      linux: ['$VSCODE_GLOBAL/rooveterinaryinc.roo-cline', '~/.roo'],
    },
  },
  {
    id: 'kilo-code',
    name: 'Kilo Code',
    category: 'extension',
    description: 'VS Code Kilo Code 编程插件',
    supportsSkills: true,
    supportsMcp: true,
    supportsRules: true,
    readsUniversalSkills: false,
    mcpFormat: 'json',
    mcpRootKey: 'mcpServers',
    mcpSchemaAdapter: 'standard',
    defaultSkillsPath: plat('~/.kilocode/skills'),
    defaultMcpPath: plat('$VSCODE_GLOBAL/kilocode.kilo-code/settings/mcp_settings.json'),
    defaultRulesPath: plat('~/.kilocode/rules/AGENTS.md'),
    detectPaths: {
      darwin: ['$VSCODE_GLOBAL/kilocode.kilo-code', '~/.kilocode'],
      win32: ['$VSCODE_GLOBAL/kilocode.kilo-code', '~/.kilocode'],
      linux: ['$VSCODE_GLOBAL/kilocode.kilo-code', '~/.kilocode'],
    },
  },
  {
    id: 'continue',
    name: 'Continue',
    category: 'extension',
    description: 'Continue (VS Code / JetBrains) 开源助手',
    supportsSkills: true,
    supportsMcp: true,
    supportsRules: true,
    readsUniversalSkills: false,
    mcpFormat: 'yaml',
    mcpRootKey: 'mcpServers',
    mcpSchemaAdapter: 'standard',
    defaultSkillsPath: plat('~/.continue/skills'),
    defaultMcpPath: plat('~/.continue/config.yaml'),
    defaultRulesPath: plat('~/.continue/rules/AGENTS.md'),
    detectPaths: {
      darwin: ['~/.continue'],
      win32: ['~/.continue'],
      linux: ['~/.continue'],
    },
  },
  {
    id: 'augment',
    name: 'Augment Code',
    category: 'extension',
    description: 'Augment Code 企业级编程助手',
    supportsSkills: true,
    supportsMcp: true,
    supportsRules: true,
    readsUniversalSkills: false,
    mcpFormat: 'json',
    mcpRootKey: 'mcpServers',
    mcpSchemaAdapter: 'standard',
    defaultSkillsPath: plat('~/.augment/skills'),
    defaultMcpPath: plat('~/.augment/settings.json'),
    defaultRulesPath: plat('~/.augment/AGENTS.md'),
    detectPaths: {
      darwin: ['~/.augment'],
      win32: ['~/.augment'],
      linux: ['~/.augment'],
    },
  },
  {
    id: 'amazon-q',
    name: 'Amazon Q Developer',
    category: 'extension',
    description: 'AWS Amazon Q Developer CLI & 插件',
    supportsSkills: true,
    supportsMcp: true,
    supportsRules: true,
    readsUniversalSkills: false,
    mcpFormat: 'json',
    mcpRootKey: 'mcpServers',
    mcpSchemaAdapter: 'standard',
    defaultSkillsPath: plat('~/.aws/amazonq/skills'),
    defaultMcpPath: plat('~/.aws/amazonq/mcp.json'),
    defaultRulesPath: plat('~/.aws/amazonq/rules/AGENTS.md'),
    detectPaths: {
      darwin: ['~/.aws/amazonq'],
      win32: ['~/.aws/amazonq'],
      linux: ['~/.aws/amazonq'],
    },
    detectBinaries: ['q'],
  },

  // ===================== C. CLI / 终端 Coding Agent (7) =====================
  {
    id: 'claude-code',
    name: 'Claude Code',
    category: 'cli',
    description: 'Anthropic Claude Code 终端 Agent (~/.claude/CLAUDE.md)',
    supportsSkills: true,
    supportsMcp: true,
    supportsRules: true,
    readsUniversalSkills: false,
    mcpFormat: 'json',
    mcpRootKey: 'mcpServers',
    mcpSchemaAdapter: 'standard',
    defaultSkillsPath: plat('~/.claude/skills'),
    defaultMcpPath: plat('~/.claude.json'),
    defaultRulesPath: plat('~/.claude/CLAUDE.md'),
    detectPaths: {
      darwin: ['~/.claude', '~/.claude.json'],
      win32: ['~/.claude', '~/.claude.json'],
      linux: ['~/.claude', '~/.claude.json'],
    },
    detectBinaries: ['claude'],
  },
  {
    id: 'codex',
    name: 'OpenAI Codex CLI',
    category: 'cli',
    description: 'OpenAI Codex CLI (~/.codex/AGENTS.md & TOML)',
    supportsSkills: true,
    supportsMcp: true,
    supportsRules: true,
    readsUniversalSkills: true,
    mcpFormat: 'toml',
    mcpRootKey: 'mcp_servers',
    mcpSchemaAdapter: 'codex',
    defaultSkillsPath: plat('~/.codex/skills'),
    defaultMcpPath: plat('~/.codex/config.toml'),
    defaultRulesPath: plat('~/.codex/AGENTS.md'),
    detectPaths: {
      darwin: ['~/.codex'],
      win32: ['~/.codex'],
      linux: ['~/.codex'],
    },
    detectBinaries: ['codex'],
  },
  {
    id: 'gemini-cli',
    name: 'Gemini CLI',
    category: 'cli',
    description: 'Google Gemini CLI 终端工具 (~/.gemini/GEMINI.md)',
    supportsSkills: true,
    supportsMcp: true,
    supportsRules: true,
    readsUniversalSkills: true,
    mcpFormat: 'json',
    mcpRootKey: 'mcpServers',
    mcpSchemaAdapter: 'standard',
    defaultSkillsPath: plat('~/.gemini/skills'),
    defaultMcpPath: plat('~/.gemini/settings.json'),
    defaultRulesPath: plat('~/.gemini/GEMINI.md'),
    detectPaths: {
      darwin: ['~/.gemini/settings.json', '~/.gemini/skills'],
      win32: ['~/.gemini/settings.json', '~/.gemini/skills'],
      linux: ['~/.gemini/settings.json', '~/.gemini/skills'],
    },
    detectBinaries: ['gemini'],
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    category: 'cli',
    description: 'OpenCode 开源终端编程 Agent (~/.config/opencode/AGENTS.md)',
    supportsSkills: true,
    supportsMcp: true,
    supportsRules: true,
    readsUniversalSkills: true,
    mcpFormat: 'jsonc',
    mcpRootKey: 'mcp',
    mcpSchemaAdapter: 'opencode',
    defaultSkillsPath: plat('~/.config/opencode/skills'),
    defaultMcpPath: plat('~/.config/opencode/opencode.json'),
    defaultRulesPath: plat('~/.config/opencode/AGENTS.md'),
    detectPaths: {
      darwin: ['~/.config/opencode'],
      win32: ['~/.config/opencode'],
      linux: ['~/.config/opencode'],
    },
    detectBinaries: ['opencode'],
  },
  {
    id: 'goose',
    name: 'Goose (Block)',
    category: 'cli',
    description: 'Block Goose 开源 Agent (YAML & .goosehints)',
    supportsSkills: true,
    supportsMcp: true,
    supportsRules: true,
    readsUniversalSkills: true,
    mcpFormat: 'yaml',
    mcpRootKey: 'extensions',
    mcpSchemaAdapter: 'goose',
    defaultSkillsPath: plat('~/.config/goose/skills'),
    defaultMcpPath: {
      darwin: '~/.config/goose/config.yaml',
      linux: '~/.config/goose/config.yaml',
      win32: '$APPDATA/Block/goose/config/config.yaml',
    },
    defaultRulesPath: plat('~/.config/goose/.goosehints'),
    detectPaths: {
      darwin: ['~/.config/goose'],
      win32: ['$APPDATA/Block/goose'],
      linux: ['~/.config/goose'],
    },
    detectBinaries: ['goose'],
  },
  {
    id: 'amp',
    name: 'Amp (Sourcegraph)',
    category: 'cli',
    description: 'Sourcegraph Amp Coding Agent (~/.config/amp/AGENTS.md)',
    supportsSkills: true,
    supportsMcp: true,
    supportsRules: true,
    readsUniversalSkills: true,
    mcpFormat: 'json',
    mcpRootKey: 'amp.mcpServers',
    mcpSchemaAdapter: 'amp',
    defaultSkillsPath: plat('~/.config/agents/skills'),
    defaultMcpPath: plat('~/.config/amp/settings.json'),
    defaultRulesPath: plat('~/.config/amp/AGENTS.md'),
    detectPaths: {
      darwin: ['~/.config/amp'],
      win32: ['~/.config/amp'],
      linux: ['~/.config/amp'],
    },
    detectBinaries: ['amp'],
  },
  {
    id: 'qwen-code',
    name: 'Qwen Code / Kimi CLI',
    category: 'cli',
    description: 'Qwen Code / 终端大模型编程 CLI (~/.qwen/QWEN.md)',
    supportsSkills: true,
    supportsMcp: true,
    supportsRules: true,
    readsUniversalSkills: true,
    mcpFormat: 'json',
    mcpRootKey: 'mcpServers',
    mcpSchemaAdapter: 'standard',
    defaultSkillsPath: plat('~/.qwen/skills'),
    defaultMcpPath: plat('~/.qwen/settings.json'),
    defaultRulesPath: plat('~/.qwen/QWEN.md'),
    detectPaths: {
      darwin: ['~/.qwen'],
      win32: ['~/.qwen'],
      linux: ['~/.qwen'],
    },
    detectBinaries: ['qwen'],
  },

  // ===================== D. 桌面对话客户端 (3) =====================
  {
    id: 'claude-desktop',
    name: 'Claude Desktop',
    category: 'desktop',
    description: 'Anthropic Claude 桌面客户端（仅 MCP）',
    supportsSkills: false,
    supportsMcp: true,
    supportsRules: false,
    readsUniversalSkills: false,
    mcpFormat: 'json',
    mcpRootKey: 'mcpServers',
    mcpSchemaAdapter: 'standard',
    defaultMcpPath: plat('$APPDATA/Claude/claude_desktop_config.json'),
    detectPaths: {
      darwin: ['/Applications/Claude.app', '$APPDATA/Claude'],
      win32: ['$APPDATA/Claude'],
      linux: ['$APPDATA/Claude'],
    },
  },
  {
    id: 'cherry-studio',
    name: 'Cherry Studio',
    category: 'desktop',
    description: 'Cherry Studio 多模型桌面客户端（支持自定义 MCP 配置路径）',
    supportsSkills: false,
    supportsMcp: true,
    supportsRules: false,
    readsUniversalSkills: false,
    mcpFormat: 'json',
    mcpRootKey: 'mcpServers',
    mcpSchemaAdapter: 'standard',
    defaultMcpPath: plat('$APPDATA/CherryStudio/mcp.json'),
    detectPaths: {
      darwin: ['/Applications/Cherry Studio.app', '$APPDATA/CherryStudio'],
      win32: ['$APPDATA/CherryStudio'],
      linux: ['$APPDATA/CherryStudio'],
    },
  },
  {
    id: 'lm-studio',
    name: 'LM Studio',
    category: 'desktop',
    description: 'LM Studio 本地大模型客户端（仅 MCP）',
    supportsSkills: false,
    supportsMcp: true,
    supportsRules: false,
    readsUniversalSkills: false,
    mcpFormat: 'json',
    mcpRootKey: 'mcpServers',
    mcpSchemaAdapter: 'standard',
    defaultMcpPath: plat('~/.lmstudio/mcp.json'),
    detectPaths: {
      darwin: ['/Applications/LM Studio.app', '~/.lmstudio'],
      win32: ['~/.lmstudio'],
      linux: ['~/.lmstudio'],
    },
  },

  // ===================== E. 开放标准目录 (1) =====================
  {
    id: 'universal-agents',
    name: 'Universal 标准 (~/.agents)',
    category: 'universal',
    description: '跨 Agent 开放标准目录（~/.agents/skills 与 ~/.agents/AGENTS.md）',
    supportsSkills: true,
    supportsMcp: false,
    supportsRules: true,
    readsUniversalSkills: false,
    defaultSkillsPath: plat('~/.agents/skills'),
    defaultRulesPath: plat('~/.agents/AGENTS.md'),
    detectPaths: {
      darwin: ['~/.agents/skills', '~/.agents'],
      win32: ['~/.agents/skills', '~/.agents'],
      linux: ['~/.agents/skills', '~/.agents'],
    },
  },
];

export function getBuiltinAgentById(id: string): AgentDefinition | undefined {
  return BUILTIN_AGENTS.find((a) => a.id === id);
}

export function resolveDefaultSkillsPath(def: AgentDefinition, env: PlatformEnv): string | null {
  if (!def.supportsSkills || !def.defaultSkillsPath) return null;
  const tpl =
    def.defaultSkillsPath[env.platform as 'darwin' | 'win32' | 'linux'] ??
    def.defaultSkillsPath.linux ??
    def.defaultSkillsPath.darwin;
  return expandPathTemplate(tpl, env);
}

export function resolveDefaultMcpPath(def: AgentDefinition, env: PlatformEnv): string | null {
  if (!def.supportsMcp || !def.defaultMcpPath) return null;
  const tpl =
    def.defaultMcpPath[env.platform as 'darwin' | 'win32' | 'linux'] ??
    def.defaultMcpPath.linux ??
    def.defaultMcpPath.darwin;
  return expandPathTemplate(tpl, env);
}

export function resolveDefaultRulesPath(def: AgentDefinition, env: PlatformEnv): string | null {
  if (!def.supportsRules || !def.defaultRulesPath) return null;
  const tpl =
    def.defaultRulesPath[env.platform as 'darwin' | 'win32' | 'linux'] ??
    def.defaultRulesPath.linux ??
    def.defaultRulesPath.darwin;
  return expandPathTemplate(tpl, env);
}
