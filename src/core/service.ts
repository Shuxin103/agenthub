import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import type {
  AdoptDecision,
  AdoptResultDto,
  AgentBindingDto,
  AgentStatusDto,
  AppSettingsDto,
  Appearance,
  ApplySkillAlignmentItem,
  ApplySkillAlignmentResultDto,
  AssetKind,
  AssetVersionDto,
  BackupEntryDto,
  BatchUpgradeItemResult,
  BatchUpgradeProgress,
  BatchUpgradeRequest,
  BindingResultDto,
  CanonicalMcpSpec,
  CreateRuleRequest,
  CustomAgentInput,
  DiscoveredAssetDto,
  DoctorIssueDto,
  DoctorReportDto,
  GitHubDiscoveredSkillDto,
  GitHubMcpRepoInspectDto,
  GitHubMcpSearchRequest,
  GitHubMcpSearchResponse,
  GitHubSkillPreviewDto,
  GitHubSkillSearchRequest,
  GitHubSkillSearchResponse,
  InstallMcpRequest,
  InstallSkillRequest,
  LinkMode,
  McpConfigFormat,
  McpHealthResultDto,
  McpItemDto,
  McpSchemaAdapter,
  MergeDuplicateSkillPlan,
  MergeDuplicateSkillsResult,
  OperationLogDto,
  ProfileLockfile,
  RestoreAgentResult,
  RuleItemDto,
  SaveRuleRequest,
  ScanDuplicateSkillsResponse,
  SkillAlignmentHintsDto,
  SkillAlignmentPreviewDto,
  SkillAlignmentPreviewRequest,
  SkillDistributionProgress,
  SkillDistributionRequest,
  SkillDistributionResult,
  SkillItemDto,
  SkillSourceRequest,
  SnapshotAgent,
  SnapshotAsset,
  SnapshotBinding,
  SnapshotManifest,
  SnapshotPreview,
  SnapshotRestoreResult,
  SnapshotStoredVersion,
  UpdateCheckResultDto,
  UpdateDiffDto,
  UpgradeResultDto,
} from '../shared/types';
import {
  BUILTIN_AGENTS,
  getBuiltinAgentById,
  getPlatformEnv,
  resolveDefaultMcpPath,
  resolveDefaultRulesPath,
  resolveDefaultSkillsPath,
  type PlatformEnv,
} from './registry/agents';
import { HubDatabase, type AssetRow, type AgentBindingRow, type AssetVersionRow, type ManagedAgentRow } from './db/database';
import { detectAgentInstalled, probeRuntimeVersion, scanUnmanagedAssetsInAgents } from './detector';
import { LinkEngine } from './linker';
import { McpConfigPatcher, readExistingMcpEntries, translateMcpEntry, type McpPatchTarget } from './mcp_patcher';
import { testMcpServerHealth } from './mcp_tester';
import { SecretVault, type SecretCipher } from './secrets';
import {
  findSkillMd,
  inspectSkillDirLayout,
  readSkillMetadataSync,
  validateAndPrepareSkillDir,
} from './skill_validator';
import {
  buildUpdateDiffPreview,
  checkRemoteLatestVersion,
  deriveSlugFromSource,
  fetchSourceIntoStaging,
  parseGitHubUrl,
  sanitizeSlug,
  type BatchRepoCloneCache,
} from './sources';
import {
  discoverGitHubRepoSkills,
  previewGitHubSkillMarkdown,
  searchGitHubSkills,
} from './github_search';
import {
  discoverLocalAlignmentHints,
  previewGitHubSkillAlignment,
} from './skill_alignment';
import {
  buildSkillDuplicateGroups,
  type SkillDedupeCandidate,
} from './skill_dedupe';
import {
  inspectGitHubMcpRepo,
  searchGitHubMcps,
} from './github_mcp_search';
import { HubStore } from './store';
import { ProjectWorkspaces } from './projects';
import { detectExternalMcp, inspectExternalMcp, installOriginalMcpVersion, withExternalPin } from './external_mcp';
import { archiveName, unpackSnapshot, writeSnapshot } from './profile_snapshot';
import { downloadSnapshot, normalizeRepository, publishSnapshot, verifyRepository, type ProfileRepository } from './profile_git';

const execFileAsync = promisify(execFile);

class McpEntryConflictError extends Error {
  readonly agentId?: string;
  readonly targetPath: string;
  constructor(message: string, targetPath: string, agentId?: string) {
    super(message);
    this.name = 'McpEntryConflictError';
    this.targetPath = targetPath;
    this.agentId = agentId;
  }
}

interface CustomAgentStoredSpec {
  description?: string;
  mcpFormat?: McpConfigFormat;
  mcpRootKey?: string;
  mcpSchemaAdapter?: McpSchemaAdapter;
}

type FileOriginal = { type: 'absent' } | { type: 'backup'; file: string; fingerprint?: string }
  | { type: 'symlink'; value: string; directoryLink: boolean };
type McpOriginal = { type: 'mcp'; account: string; link?: { value: string; resolved: string } };
type OriginalBinding = FileOriginal | McpOriginal;
type McpOriginalFile = {
  document: string | null;
  permissions: number;
  entry: Record<string, unknown> | null;
};

export class AgentHubService {
  readonly store: HubStore;
  readonly db: HubDatabase;
  readonly linker: LinkEngine;
  readonly mcpPatcher: McpConfigPatcher;
  readonly vault: SecretVault;
  readonly env: PlatformEnv;
  readonly projects: ProjectWorkspaces;
  private snapshotOperation = false;
  private skillDistributionActive = false;
  private readonly upgradingAssets = new Set<string>();
  private batchUpgrading = false;
  private preparedSnapshot?: { id: string; stage: string; manifest: SnapshotManifest; expires: NodeJS.Timeout };

  private constructor(params: {
    store: HubStore;
    db: HubDatabase;
    vault: SecretVault;
    env: PlatformEnv;
  }) {
    this.store = params.store;
    this.projects = new ProjectWorkspaces(this.store);
    this.db = params.db;
    this.vault = params.vault;
    this.env = params.env;
    this.linker = new LinkEngine(this.store);
    this.mcpPatcher = new McpConfigPatcher(this.store);
  }

  static async create(options: {
    hubRoot: string;
    cipher?: SecretCipher;
    platformEnv?: Partial<PlatformEnv>;
  }): Promise<AgentHubService> {
    const store = new HubStore(options.hubRoot);
    const db = await HubDatabase.open(store.paths.dbPath);
    const vault = new SecretVault(options.hubRoot, options.cipher);
    const env = getPlatformEnv(options.platformEnv);
    return new AgentHubService({ store, db, vault, env });
  }

  close(): void {
    this.discardPreparedSnapshot();
    this.projects.close();
    this.db.close();
  }

  // ==================== 权限守卫 ====================

  private assertAgentPermission(agentId: string, kind: AssetKind): AgentStatusDto {
    const row = this.db.getAgent(agentId);
    const agent = row ? this.mapAgentRowToDto(row, [], new Map()) : null;
    if (!agent) {
      throw new Error(`未找到 Agent: ${agentId}`);
    }
    if (kind === 'skill' && !agent.manageSkills) {
      throw new Error(`Agent「${agent.name}」未开启 Skills 纳管权限，请先在 Agents 页面启用`);
    }
    if (kind === 'mcp' && !agent.manageMcp) {
      throw new Error(`Agent「${agent.name}」未开启 MCP 纳管权限，请先在 Agents 页面启用`);
    }
    if (kind === 'rule' && !agent.manageRules) {
      throw new Error(`Agent「${agent.name}」未开启全局指令 (CLAUDE.md / AGENTS.md) 纳管权限，请先在 Agents 页面启用`);
    }
    return agent;
  }

  private guardBindingTarget(kind: AssetKind, target: string, agentId: string, mcpKey?: string): void {
    const comparablePath = (file: string) => {
      try {
        if (kind === 'mcp' && fs.existsSync(file)) return fs.realpathSync(file);
        return path.join(fs.realpathSync(path.dirname(file)), path.basename(file));
      } catch {
        return path.resolve(file);
      }
    };
    const targetPath = comparablePath(target);
    const possible = this.store.existsLstat(target)
      ? this.db.listAllBindings() : this.db.listBindingsAtPath(target);
    for (const b of possible) {
      const asset = this.db.getAsset(b.asset_id);
      if (asset?.kind !== kind || comparablePath(b.target_path) !== targetPath) continue;
      if (kind === 'mcp' && (asset.source_subpath ?? asset.slug) !== mcpKey) continue;
      if (b.agent_id !== agentId) throw new Error(`此路径已由 ${b.agent_id} 管理：${target}`);
    }
  }

  private readOriginal(binding?: AgentBindingRow | null): OriginalBinding | null {
    return binding?.original_state ? JSON.parse(binding.original_state) as OriginalBinding : null;
  }

  private fileBackupState(target: string, backup: string, kind: AssetKind, legacy = false): FileOriginal {
    const name = path.basename(target);
    const saved = this.store.checkedBackupPath(backup);
    const meta = path.join(saved, name + '.symlink.json');
    if (fs.existsSync(meta)) {
      const original = JSON.parse(fs.readFileSync(meta, 'utf8')) as { originalPath: string; symlinkTarget: string };
      if (original.originalPath !== target || typeof original.symlinkTarget !== 'string') throw new Error('原软链接记录与目标不匹配');
      const pointedTo = path.resolve(path.dirname(target), original.symlinkTarget);
      if (legacy && pointedTo.startsWith(path.join(this.store.paths.root, 'active') + path.sep)) {
        throw new Error('备份记录的是另一条 AgentHub 托管链接');
      }
      return { type: 'symlink', value: original.symlinkTarget, directoryLink: kind === 'skill' };
    }
    const file = path.join(saved, name);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() && !stat.isDirectory()) throw new Error('原始文件备份类型无效');
    return { type: 'backup', file: this.store.checkedBackupPath(file), fingerprint: this.store.computePathFingerprint(file) };
  }

  private initialFileState(kind: AssetKind, target: string, wasPresent: boolean, backup?: string | null): string | undefined {
    if (backup) return JSON.stringify(this.fileBackupState(target, backup, kind));
    if (!wasPresent) return JSON.stringify({ type: 'absent' } satisfies FileOriginal);
    return undefined;
  }

  private mcpFileRevision(filename: string): string {
    return fs.existsSync(filename) ? this.store.computeFileHash(filename) + ':' + (fs.statSync(filename).mode & 0o777) : '';
  }

  private captureMcpOriginal(target: McpPatchTarget, key: string, approvedRealPath?: string): McpOriginal {
    const isLink = this.store.existsLstat(target.configPath) && fs.lstatSync(target.configPath).isSymbolicLink();
    let link: McpOriginal['link'];
    if (isLink) {
      const resolved = fs.realpathSync(target.configPath);
      if (resolved !== approvedRealPath) throw new Error('MCP 配置通过软链接共享，请从扫描预览确认其实际文件路径');
      link = { value: fs.readlinkSync(target.configPath), resolved };
    }
    const exists = this.store.existsLstat(target.configPath);
    const account = `restore:mcp:${uuidv4()}`;
    const snapshot: McpOriginalFile = {
      document: exists ? fs.readFileSync(target.configPath).toString('base64') : null,
      permissions: exists ? fs.statSync(target.configPath).mode & 0o777 : 0o600,
      entry: this.mcpPatcher.readEntry(target, key),
    };
    this.vault.set(account, JSON.stringify(snapshot));
    return { type: 'mcp', account, ...(link ? { link } : {}) };
  }

  private authorizedMcpPath(target: McpPatchTarget, original?: OriginalBinding | null): McpPatchTarget {
    const alias = target.configPath;
    const isLink = this.store.existsLstat(alias) && fs.lstatSync(alias).isSymbolicLink();
    const link = original?.type === 'mcp' ? original.link : undefined;
    if (link) {
      if (!isLink || fs.readlinkSync(alias) !== link.value || fs.realpathSync(alias) !== link.resolved) {
        throw new Error('MCP 配置软链接已变化，请在恢复清单中核对');
      }
      return { ...target, configPath: link.resolved };
    }
    if (isLink) throw new Error('此 MCP 配置是共享软链接，请先在接管预览中确认源文件');
    return target;
  }

  private restoreOriginalMcp(agent: AgentStatusDto, asset: AssetRow, binding: AgentBindingRow, original: McpOriginal): void {
    const base = this.getMcpPatchTarget(agent);
    if (!base) throw new Error('Agent 已缺少 MCP 配置路径');
    const alias = binding.target_path;
    const target = this.authorizedMcpPath({ ...base, configPath: alias }, original);
    const encrypted = this.vault.get(original.account);
    if (!encrypted) throw new Error('原始 MCP 配置快照不可用');
    const saved = JSON.parse(encrypted) as McpOriginalFile;
    const key = asset.source_subpath ?? asset.slug;
    const currentEntry = this.mcpPatcher.entryHash(target, key);
    if (currentEntry !== binding.last_synced_hash) throw new Error('MCP 条目已在 Agent 本地修改，原配置已保留');
    const currentFile = this.mcpFileRevision(target.configPath);
    const sibling = this.db.listAllBindings().some((other) => other.link_mode === 'config_patch' && other.id !== binding.id
      && (other.target_path === alias || (fs.existsSync(other.target_path)
        && fs.existsSync(target.configPath) && fs.realpathSync(other.target_path) === fs.realpathSync(target.configPath))));
    if (!sibling && currentFile === binding.previous_file_hash) {
      if (saved.document === null) {
        fs.rmSync(target.configPath, { force: true });
      } else {
        const tmp = `${target.configPath}.agenthub-restore-${uuidv4()}`;
        try {
          const bytes = Buffer.from(saved.document, 'base64');
          fs.writeFileSync(tmp, bytes, { flag: 'wx', mode: saved.permissions });
          fs.chmodSync(tmp, saved.permissions);
          fs.renameSync(tmp, target.configPath);
          if (!fs.readFileSync(target.configPath).equals(bytes)
              || (process.platform !== 'win32' && (fs.statSync(target.configPath).mode & 0o777) !== saved.permissions)) {
            throw new Error('MCP 配置恢复后校验失败');
          }
        } finally {
          fs.rmSync(tmp, { force: true });
        }
      }
    } else if (saved.entry) {
      this.mcpPatcher.upsertEntry(target, key, saved.entry);
    } else {
      this.mcpPatcher.removeMcp(target, key);
    }
    const actual = this.mcpPatcher.readEntry(target, key);
    if (JSON.stringify(actual) !== JSON.stringify(saved.entry)) throw new Error('MCP 条目恢复后校验失败');
    this.db.updateTrackedConfig(alias, currentFile, this.mcpFileRevision(target.configPath));
  }

  private restoreOriginalBinding(agent: AgentStatusDto, asset: AssetRow, binding: AgentBindingRow): void {
    let original = this.readOriginal(binding);
    if (!original && asset.kind !== 'mcp') {
      const summary = asset.kind === 'skill' ? `Skill ${asset.slug} ---> ${agent.name} (${binding.link_mode})`
        : `全局指令 ${asset.slug} ---> ${agent.name} (${binding.target_path})`;
      const log = this.db.findInitialBindingLog(summary, binding.created_at);
      if (log?.backup_path) original = this.fileBackupState(binding.target_path, log.backup_path, asset.kind, true);
    }
    if (!original) throw new Error('找不到可核实的接管前备份，可保留当前内容后停止管理');
    if (asset.kind === 'mcp') {
      if (original.type !== 'mcp') throw new Error('MCP 恢复记录类型不匹配');
      this.restoreOriginalMcp(agent, asset, binding, original);
      return;
    }
    if (original.type === 'mcp') throw new Error('文件恢复记录类型不匹配');
    const target = binding.target_path;
    const active = this.store.getActivePath(asset.kind, asset.slug);
    if (this.store.existsLstat(target)) {
      const stat = fs.lstatSync(target);
      if (binding.link_mode === 'copy_sync') {
        const valid = asset.kind === 'skill' ? stat.isDirectory() : stat.isFile();
        const hash = valid && binding.last_synced_hash && this.store.copyStateHash(target, binding.last_synced_hash);
        if (!valid || !hash || hash !== binding.last_synced_hash) throw new Error('受管副本已修改，现有文件已保留');
      } else if (!stat.isSymbolicLink() || path.resolve(path.dirname(target), fs.readlinkSync(target)) !== path.resolve(active)) {
        throw new Error('Agent 目录已被手动替换，现有文件已保留');
      }
    }
    if (original.type === 'backup') {
      const file = this.store.checkedBackupPath(original.file);
      const fingerprint = this.store.computePathFingerprint(file);
      if (original.fingerprint && original.fingerprint !== fingerprint) {
        throw new Error('原始备份内容已变化，现有挂载已保留');
      }
      original = { type: 'backup', file, fingerprint };
    }
    this.linker.restoreOriginal(target, original);
    const valid = original.type === 'absent' ? !this.store.existsLstat(target)
      : original.type === 'symlink' ? fs.readlinkSync(target) === original.value
      : this.store.computePathFingerprint(target) === this.store.computePathFingerprint(original.file);
    if (!valid) throw new Error('文件恢复后校验失败');
  }

  async restoreAgentControl(agentId: string, kind: AssetKind): Promise<RestoreAgentResult> {
    if (!['skill', 'mcp', 'rule'].includes(kind)) throw new Error('未知资产类型');
    const agent = this.assertAgentPermission(agentId, kind);
    const result: RestoreAgentResult = { restored: 0, disabled: false, issues: [] };
    const assets = new Map(this.db.listAssets(kind).map((asset) => [asset.id, asset]));
    const bindings = this.db.listBindingsByAgent(agentId).filter((b) => assets.has(b.asset_id))
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
    for (const binding of bindings) {
      const asset = assets.get(binding.asset_id)!;
      try {
        const current = this.db.getBinding(binding.asset_id, agentId, binding.scope, binding.project_root);
        if (!current || current.id !== binding.id) continue;
        this.restoreOriginalBinding(agent, asset, current);
        this.db.deleteBinding(current.asset_id, agentId, current.scope, current.project_root);
        result.restored++;
      } catch (error) {
        result.issues.push({ asset: asset.display_name, targetPath: binding.target_path, reason: (error as Error).message });
      }
      if ((result.restored + result.issues.length) % 20 === 0) await yieldTurn();
    }
    const remaining = this.db.listBindingsByAgent(agentId).some((b) => this.db.getAsset(b.asset_id)?.kind === kind);
    if (!result.issues.length && remaining) {
      result.issues.push({ asset: agent.name, targetPath: '', reason: '恢复期间新增了挂载，请重新确认' });
    }
    if (!result.issues.length) {
      const currentAgent = this.getAgentStatus(agentId)!;
      this.updateAgentControl({
        agentId, manageSkills: currentAgent.manageSkills && kind !== 'skill',
        manageMcp: currentAgent.manageMcp && kind !== 'mcp', manageRules: currentAgent.manageRules && kind !== 'rule',
      });
      result.disabled = true;
    }
    this.db.addLog({ action: 'restore_agent', targetSummary: `${agent.name} 恢复 ${result.restored} 项`, success: result.disabled,
      detail: result.issues });
    return result;
  }

  private canSync(binding: AgentBindingRow, kind: AssetKind): boolean {
    const agent = this.db.getAgent(binding.agent_id);
    return Boolean(agent && (kind === 'skill' ? agent.manage_skills : kind === 'rule' ? agent.manage_rules : agent.manage_mcp));
  }

  private availableSlug(kind: AssetKind, slug: string, agentId: string): string {
    if (!this.db.getAssetBySlug(kind, slug)) return slug;
    const base = sanitizeSlug(`${agentId}-${slug}`);
    let candidate = base;
    for (let suffix = 2; this.db.getAssetBySlug(kind, candidate); suffix++) candidate = `${base}-${suffix}`;
    return candidate;
  }

  private assertNoDetachedLinks(asset: AssetRow): void {
    const active = this.store.getActivePath(asset.kind, asset.slug);
    for (const binding of this.db.listBindingsByAsset(asset.id)) {
      if (this.canSync(binding, asset.kind) || !this.store.existsLstat(binding.target_path)) continue;
      if (binding.link_mode === 'config_patch' && asset.kind === 'mcp') continue;
      if (fs.lstatSync(binding.target_path).isSymbolicLink()
          && path.resolve(path.dirname(binding.target_path), fs.readlinkSync(binding.target_path)) === active) {
        throw new Error(`旧版停管后保留了软链接：${binding.target_path}。请重新启用后选择保留内容并停止管理。`);
      }
    }
  }

  private copyBindings(asset: AssetRow): AgentBindingRow[] {
    this.assertNoDetachedLinks(asset);
    const activePath = this.store.getActivePath(asset.kind, asset.slug);
    const bindings = this.db.listBindingsByAsset(asset.id)
      .filter((b) => b.link_mode === 'copy_sync' && this.canSync(b, asset.kind));
    for (const b of bindings) {
      const stat = asset.kind === 'rule'
        ? this.linker.inspectFileBindingStatus({
            targetFilePath: b.target_path, expectedActiveFilePath: activePath,
            linkMode: b.link_mode, lastSyncedHash: b.last_synced_hash,
          })
        : this.linker.inspectBindingStatus({
            targetPath: b.target_path, expectedActivePath: activePath,
            linkMode: b.link_mode, lastSyncedHash: b.last_synced_hash,
          });
      if (stat === 'dirty' || stat === 'conflict' || (stat === 'active' && !b.last_synced_hash)) {
        throw new Error(`Agent 侧副本已修改或被替换：${b.target_path}。请备份后重新挂载，或停止管理后再操作。`);
      }
    }
    return bindings;
  }

  private activateVersion(asset: AssetRow, versionPath: string, bindings: AgentBindingRow[]): void {
    const active = this.store.getActivePath(asset.kind, asset.slug);
    const swaps: Array<{ binding: AgentBindingRow; stage: string; saved: string; moved: boolean; applied: boolean }> = [];
    const isRule = asset.kind === 'rule';
    let committed = false;
    try {
      for (const binding of bindings) {
        fs.mkdirSync(path.dirname(binding.target_path), { recursive: true });
        const stage = fs.mkdtempSync(path.join(path.dirname(binding.target_path), '.agenthub-sync-'));
        swaps.push({ binding, stage, saved: path.join(stage, 'old'), moved: false, applied: false });
        if (isRule) fs.copyFileSync(versionPath, path.join(stage, 'next'));
        else fs.cpSync(versionPath, path.join(stage, 'next'), { recursive: true, verbatimSymlinks: true });
      }
      for (const swap of swaps) {
        const target = swap.binding.target_path;
        if (this.store.existsLstat(target)) {
          fs.renameSync(target, swap.saved);
          swap.moved = true;
        }
        fs.renameSync(path.join(swap.stage, 'next'), target);
        swap.applied = true;
      }
      if (isRule) this.linker.atomicSwitchActiveFile(active, versionPath);
      else this.linker.atomicSwitchActive(active, versionPath);
      committed = true;
    } catch (error) {
      for (const swap of swaps.reverse()) {
        if (swap.applied) fs.rmSync(swap.binding.target_path, { recursive: true, force: true });
        if (swap.moved) fs.renameSync(swap.saved, swap.binding.target_path);
      }
      throw error;
    } finally {
      for (const swap of swaps) {
        if (!committed && this.store.existsLstat(swap.saved)) continue;
        fs.rmSync(swap.stage, { recursive: true, force: true });
      }
    }
    for (const b of bindings) {
      const hash = this.store.copyStateHash(b.target_path);
      this.db.upsertBinding({
        assetId: asset.id, agentId: b.agent_id, scope: b.scope, projectRoot: b.project_root,
        targetPath: b.target_path, linkMode: 'copy_sync', lastSyncedHash: hash, status: 'active',
      });
    }
  }

  // ==================== Agents 探测与纳管 ====================

  async detectLocalAgents(): Promise<AgentStatusDto[]> {
    await Promise.all(
      BUILTIN_AGENTS.map(async (def) => {
        const detected = await detectAgentInstalled(def, this.env);
        this.db.setAgentDetected(def.id, detected);
      })
    );
    return this.listAgents();
  }

  listAgents(): AgentStatusDto[] {
    const rows = this.db.listAgents();
    const allBindings = this.db.listAllBindings();
    const assetsById = new Map(this.db.listAssets().map((a) => [a.id, a]));

    return rows.map((row) => this.mapAgentRowToDto(row, allBindings, assetsById));
  }

  getAgentStatus(agentId: string): AgentStatusDto | null {
    const row = this.db.getAgent(agentId);
    if (!row) return null;
    const allBindings = this.db.listBindingsByAgent(agentId);
    const assetsById = new Map(this.db.listAssets().map((a) => [a.id, a]));
    return this.mapAgentRowToDto(row, allBindings, assetsById);
  }

  private mapAgentRowToDto(
    row: ManagedAgentRow,
    bindings: ReturnType<HubDatabase['listAllBindings']>,
    assetsById: Map<string, AssetRow>
  ): AgentStatusDto {
    const def = getBuiltinAgentById(row.id);
    const customSpec: CustomAgentStoredSpec = row.custom_spec_json
      ? (JSON.parse(row.custom_spec_json) as CustomAgentStoredSpec)
      : {};

    const defaultSkills = def ? resolveDefaultSkillsPath(def, this.env) : null;
    const defaultMcp = def ? resolveDefaultMcpPath(def, this.env) : null;
    const defaultRules = def ? resolveDefaultRulesPath(def, this.env) : null;

    const effectiveSkillsPath = row.skills_path_override || defaultSkills;
    const effectiveMcpPath = row.mcp_path_override || defaultMcp;
    const effectiveRulesPath = row.rules_path_override || defaultRules;

    const supportsSkills = def ? def.supportsSkills : Boolean(effectiveSkillsPath);
    const supportsMcp = def ? def.supportsMcp : Boolean(effectiveMcpPath);
    const supportsRules = def ? def.supportsRules : Boolean(effectiveRulesPath);

    let boundSkillsCount = 0;
    let boundMcpsCount = 0;
    let boundRulesCount = 0;
    for (const b of bindings) {
      if (b.agent_id !== row.id) continue;
      const asset = assetsById.get(b.asset_id);
      if (asset?.kind === 'skill') boundSkillsCount++;
      else if (asset?.kind === 'mcp') boundMcpsCount++;
      else if (asset?.kind === 'rule') boundRulesCount++;
    }

    return {
      id: row.id,
      name: row.name,
      category: row.category,
      description: def?.description ?? customSpec.description ?? '自定义 AI Agent',
      isBuiltin: row.is_builtin === 1,
      isDetected: row.is_detected === 1,
      supportsSkills,
      supportsMcp,
      supportsRules,
      readsUniversalSkills: Boolean(def?.readsUniversalSkills),
      manageSkills: row.manage_skills === 1 && supportsSkills,
      manageMcp: row.manage_mcp === 1 && supportsMcp,
      manageRules: row.manage_rules === 1 && supportsRules,
      effectiveSkillsPath,
      effectiveMcpPath,
      effectiveRulesPath,
      skillsPathOverride: row.skills_path_override,
      mcpPathOverride: row.mcp_path_override,
      rulesPathOverride: row.rules_path_override,
      linkMode: row.link_mode,
      mcpFormat: def?.mcpFormat ?? customSpec.mcpFormat ?? (supportsMcp ? 'json' : null),
      mcpRootKey: def?.mcpRootKey ?? customSpec.mcpRootKey ?? (supportsMcp ? 'mcpServers' : null),
      mcpSchemaAdapter:
        def?.mcpSchemaAdapter ?? customSpec.mcpSchemaAdapter ?? (supportsMcp ? 'standard' : null),
      boundSkillsCount,
      boundMcpsCount,
      boundRulesCount,
      updatedAt: row.updated_at,
    };
  }

  private getMcpPatchTarget(agent: AgentStatusDto): McpPatchTarget | null {
    if (!agent.supportsMcp || !agent.effectiveMcpPath) return null;
    return {
      configPath: agent.effectiveMcpPath,
      format: agent.mcpFormat ?? 'json',
      rootKey: agent.mcpRootKey ?? 'mcpServers',
      adapter: agent.mcpSchemaAdapter ?? 'standard',
    };
  }

  updateAgentControl(params: {
    agentId: string;
    manageSkills: boolean;
    manageMcp: boolean;
    manageRules?: boolean;
    skillsPathOverride?: string | null;
    mcpPathOverride?: string | null;
    rulesPathOverride?: string | null;
    linkMode?: LinkMode;
    cleanupOnDisable?: 'keep' | 'materialize' | 'remove';
  }): AgentStatusDto {
    const before = this.getAgentStatus(params.agentId);
    if (!before) throw new Error(`Agent 不存在: ${params.agentId}`);

    const changingPaths: Array<[AssetKind, string | null | undefined, string | null]> = [
      ['skill', params.skillsPathOverride, before.skillsPathOverride],
      ['mcp', params.mcpPathOverride, before.mcpPathOverride],
      ['rule', params.rulesPathOverride, before.rulesPathOverride],
    ];
    for (const [kind, after, old] of changingPaths) {
      if (after !== undefined && (after?.trim() || null) !== old
          && this.db.listBindingsByAgent(before.id).some((b) => this.db.getAsset(b.asset_id)?.kind === kind)) {
        throw new Error('请先解除该类型的现有绑定，再更改配置路径');
      }
    }

    const cleanupMode = params.cleanupOnDisable ?? 'keep';
    const nextManageRules = params.manageRules ?? before.manageRules;

    // 如果关闭了 Skills 控制权，按用户选择的策略处理已挂载软链
    if (!params.manageSkills && (before.manageSkills || params.cleanupOnDisable)) {
      const bindings = this.db.listBindingsByAgent(params.agentId);
      for (const b of bindings) {
        const asset = this.db.getAsset(b.asset_id);
        if (!asset || asset.kind !== 'skill') continue;
        const activePath = this.store.getActivePath('skill', asset.slug);
        this.linker.unbindDirectoryFromAgent({
          targetPath: b.target_path,
          expectedActivePath: activePath,
          linkMode: b.link_mode,
          materializeBeforeUnbind: cleanupMode !== 'remove',
          lastSyncedHash: b.last_synced_hash,
        });
        this.db.deleteBinding(b.asset_id, b.agent_id, b.scope, b.project_root);
      }
    }

    // 如果关闭了 MCP 控制权且选择彻底清理
    if (!params.manageMcp && (before.manageMcp || params.cleanupOnDisable)) {
      const target = this.getMcpPatchTarget(before);
      const bindings = this.db.listBindingsByAgent(params.agentId);
      for (const b of bindings) {
        const asset = this.db.getAsset(b.asset_id);
        if (!asset || asset.kind !== 'mcp') continue;
        if (target) {
          const patch = { ...target, configPath: b.target_path };
          if (cleanupMode === 'remove') this.removeBoundMcp(asset, patch, b);
          else this.retainBoundMcp(asset, patch, b);
        }
        this.db.deleteBinding(b.asset_id, b.agent_id, b.scope, b.project_root);
      }
    }

    // 如果关闭了全局指令控制权，按用户策略处理已挂载文件软链
    if (!nextManageRules && (before.manageRules || params.cleanupOnDisable)) {
      const bindings = this.db.listBindingsByAgent(params.agentId);
      for (const b of bindings) {
        const asset = this.db.getAsset(b.asset_id);
        if (!asset || asset.kind !== 'rule') continue;
        const activePath = this.store.getActivePath('rule', asset.slug);
        this.linker.unbindFileFromAgent({
          targetFilePath: b.target_path,
          expectedActiveFilePath: activePath,
          linkMode: b.link_mode,
          materializeBeforeUnbind: cleanupMode !== 'remove',
          lastSyncedHash: b.last_synced_hash,
        });
        this.db.deleteBinding(b.asset_id, b.agent_id, b.scope, b.project_root);
      }
    }

    this.db.updateAgentControl({
      id: params.agentId,
      manageSkills: params.manageSkills,
      manageMcp: params.manageMcp,
      manageRules: nextManageRules,
      skillsPathOverride:
        params.skillsPathOverride !== undefined
          ? params.skillsPathOverride?.trim() || null
          : before.skillsPathOverride,
      mcpPathOverride:
        params.mcpPathOverride !== undefined
          ? params.mcpPathOverride?.trim() || null
          : before.mcpPathOverride,
      rulesPathOverride:
        params.rulesPathOverride !== undefined
          ? params.rulesPathOverride?.trim() || null
          : before.rulesPathOverride,
      linkMode: params.linkMode ?? before.linkMode,
    });

    this.db.addLog({
      action: 'agent_control',
      targetSummary: `${before.name} (skills=${params.manageSkills}, mcp=${params.manageMcp}, rules=${nextManageRules})`,
      success: true,
    });

    return this.getAgentStatus(params.agentId)!;
  }

  addCustomAgent(input: CustomAgentInput): AgentStatusDto {
    const slug = sanitizeSlug(input.name);
    const id = `custom-${slug}-${Date.now().toString(36).slice(-4)}`;
    const spec: CustomAgentStoredSpec = {
      description: input.description?.trim() || '自定义 AI Agent',
      mcpFormat: input.mcpFormat ?? 'json',
      mcpRootKey: input.mcpRootKey?.trim() || 'mcpServers',
      mcpSchemaAdapter: input.mcpSchemaAdapter ?? 'standard',
    };
    this.db.insertCustomAgent({
      id,
      name: input.name.trim(),
      skillsPathOverride: input.skillsPath?.trim() || null,
      mcpPathOverride: input.mcpPath?.trim() || null,
      rulesPathOverride: input.rulesPath?.trim() || null,
      customSpecJson: JSON.stringify(spec),
    });
    return this.getAgentStatus(id)!;
  }

  deleteCustomAgent(agentId: string, cleanup = false): void {
    const agent = this.getAgentStatus(agentId);
    if (!agent || agent.isBuiltin) {
      throw new Error('仅支持删除自定义 Agent');
    }
    if (cleanup) {
      this.updateAgentControl({
        agentId,
        manageSkills: false,
        manageMcp: false,
        manageRules: false,
        cleanupOnDisable: 'remove',
      });
    }
    this.db.deleteCustomAgent(agentId);
  }

  // ==================== 存量资产扫描与接管 ====================

  scanUnmanagedAssets(agentIds?: string[]): DiscoveredAssetDto[] {
    const allAgents = this.listAgents().filter((a) => {
      if (agentIds && agentIds.length > 0) return agentIds.includes(a.id);
      return a.manageSkills || a.manageMcp || a.manageRules;
    });

    const managedTargets = new Set(this.db.listAllBindings().map((b) => {
      const asset = this.db.getAsset(b.asset_id);
      const key = asset?.kind === 'mcp' ? asset.source_subpath ?? asset.slug : '';
      return JSON.stringify([asset?.kind, b.target_path, key]);
    }));

    return scanUnmanagedAssetsInAgents({
      agents: allAgents.map((a) => ({
        id: a.id,
        name: a.name,
        manageSkills: a.manageSkills,
        manageMcp: a.manageMcp,
        manageRules: a.manageRules,
        skillsPath: a.effectiveSkillsPath,
        mcpTarget: this.getMcpPatchTarget(a),
        rulesPath: a.effectiveRulesPath,
      })),
      hubActiveRoot: path.join(this.store.paths.root, 'active'),
      managedTargets,
      computeDirectoryHash: (dir) => this.store.computeDirectoryHash(dir, 'en-US'),
    });
  }

  async adoptDiscoveredAssets(decisions: AdoptDecision[]): Promise<AdoptResultDto> {
    let adoptedCount = 0;
    let skippedCount = 0;
    const errors: string[] = [];

    const checkedSources = new Map<string, string>();
    const checkedHashes = new Map<string, string>();
    const existingSkills = this.db.listAssets('skill');
    const previousImports = new Map(existingSkills
      .filter((asset) => asset.source_type === 'imported' && asset.source_url)
      .map((asset) => [asset.source_url!, asset.id]));
    const existingByHash = new Map<string, string>();
    for (const asset of existingSkills) {
      const curVer = asset.current_version_id ? this.db.getVersion(asset.current_version_id) : null;
      if (!curVer) continue;
      const storeDir = this.store.resolveStoreRelPath(curVer.store_rel_path);
      if (fs.existsSync(storeDir)) {
        const h = this.store.computeDirectoryHash(storeDir, 'en-US');
        if (h && !existingByHash.has(h)) existingByHash.set(h, asset.id);
      }
    }
    for (const dec of decisions) {
      if ((adoptedCount + skippedCount + errors.length) % 20 === 0) await yieldTurn();
      if (dec.action === 'skip') {
        skippedCount++;
        continue;
      }
      try {
        this.assertAgentPermission(dec.primaryAgentId, dec.kind);
        if (dec.kind === 'skill') {
          const primary = this.assertAgentPermission(dec.primaryAgentId, 'skill');
          const slug = sanitizeSlug(dec.slug);
          const source = fs.realpathSync(dec.sourcePath);
          const sourceHash = this.store.computeDirectoryHash(source, 'en-US');
          const selectedEntries = dec.entries ?? [{ agentId: primary.id, sourcePath: dec.sourcePath }];
          const editors = new Set<string>();
          const locations = selectedEntries.map((entry) => {
            if (!dec.bindAgentIds.includes(entry.agentId)) throw new Error('发现未选中的挂载');
            const agent = this.assertAgentPermission(entry.agentId, 'skill');
            const name = path.basename(entry.sourcePath);
            if (!agent.effectiveSkillsPath || path.resolve(entry.sourcePath) !== path.resolve(agent.effectiveSkillsPath, name)) {
              throw new Error('Skill 源目录已变化，请重新扫描');
            }
            const entryResolved = fs.realpathSync(entry.sourcePath);
            if (entry.resolvedPath && entryResolved !== entry.resolvedPath) {
              throw new Error('Skill 源目录已变化，请重新扫描');
            }
            const sameSource =
              entryResolved === source ||
              (Boolean(sourceHash) && this.store.computeDirectoryHash(entryResolved, 'en-US') === sourceHash);
            if (!sameSource) {
              throw new Error('Skill 源目录已变化，请重新扫描');
            }
            if (editors.has(agent.id)) throw new Error(`${agent.name} 存在多个同源入口，请先选择一个入口`);
            editors.add(agent.id);
            return { agentId: agent.id, name };
          });
          if (!locations.some((entry) => entry.agentId === primary.id)) throw new Error('缺少主入口');
          if (!findSkillMd(source)) throw new Error('Skill 来源目录缺少 SKILL.md');
          let assetId =
            checkedSources.get(source) ??
            previousImports.get(source) ??
            (sourceHash ? checkedHashes.get(sourceHash) ?? existingByHash.get(sourceHash) : undefined);
          if (assetId) {
            const saved = this.db.getAsset(assetId);
            const active = saved && this.store.getActivePath('skill', saved.slug);
            if (!active || !fs.existsSync(active)
                || this.store.computeDirectoryHash(fs.realpathSync(active), 'en-US') !== sourceHash) {
              assetId = undefined;
            }
          }
          if (!assetId) {
            const asset = await this.installSkill({
              sourceType: 'local', sourceUrl: source,
              slug: this.availableSlug('skill', slug, primary.id), installDeps: false,
            });
            assetId = asset.id;
            this.db.updateAsset(assetId, { source_type: 'imported' });
          }
          checkedSources.set(source, assetId);
          if (sourceHash) checkedHashes.set(sourceHash, assetId);
          for (const location of locations) {
            try {
              const receipt = this.toggleSkillBinding({ assetId, agentId: location.agentId, enabled: true,
                conflictStrategy: 'backup_replace' }, location.name);
              if (!receipt.ok) throw new Error(receipt.conflict?.reason ?? '挂载失败');
            } catch (error) {
              errors.push(`${dec.slug}（${location.agentId}）：${(error as Error).message}`);
            }
          }
          adoptedCount++;
        } else if (dec.kind === 'mcp' && dec.mcpConfig) {
          const secrets: Record<string, string> = {};
          const plainEnv: Record<string, string> = {};
          for (const [k, v] of Object.entries(dec.mcpConfig.plainEnv ?? {})) {
            const schema = dec.mcpConfig.envSchema.find((e) => e.key === k);
            if (schema?.secret) secrets[k] = v;
            else plainEnv[k] = v;
          }
          const asset = await this.installMcp({
            slug: this.availableSlug('mcp', sanitizeSlug(dec.slug), dec.primaryAgentId),
            displayName: dec.slug,
            sourceType: 'local',
            mcpConfig: { ...dec.mcpConfig, plainEnv },
            secrets,
          }, dec);
          this.db.updateAsset(asset.id, { source_type: 'imported' });
          adoptedCount++;
        } else if (dec.kind === 'rule') {
          const agent = this.assertAgentPermission(dec.primaryAgentId, 'rule');
          if (agent.effectiveRulesPath !== dec.sourcePath) throw new Error('全局指令路径已变更，请重新扫描');
          const content = fs.readFileSync(dec.sourcePath, 'utf8');
          const fileName = path.basename(dec.sourcePath);
          const slug = sanitizeSlug(dec.slug);
          let existing = this.db.getAssetBySlug('rule', slug);
          if (existing && this.getRule(existing.id)?.content === content
              && this.db.getBinding(existing.id, dec.primaryAgentId)) {
            skippedCount++;
            continue;
          }
          if (existing) {
            const current = this.getRule(existing.id);
            const defaultTemplate = current?.versionsCount === 1 && current.content.startsWith(
              slug === 'claude-md'
                ? '# Global CLAUDE.md\n\n> 由 AgentHub'
                : slug === 'gemini-md'
                  ? '# Global GEMINI.md\n\n> 由 AgentHub'
                  : '# Global AGENTS.md\n\n> 由 AgentHub'
            );
            if (current?.bindings.length || (current?.content && !defaultTemplate)) existing = null;
          }
          let ruleId: string;
          if (existing) {
            this.saveRuleContent({
              assetId: existing.id,
              content,
              versionNote: `接管导入 · ${agent.name}`,
            });
            ruleId = existing.id;
          } else {
            const created = this.createRule({
              slug: this.availableSlug('rule', slug, dec.primaryAgentId),
              displayName: fileName,
              description: `从 ${dec.sourcePath} 导入的全局指令`,
              fileName,
              content,
              bindAgentIds: [],
            });
            this.db.updateAsset(created.id, { source_type: 'imported', source_url: dec.sourcePath });
            ruleId = created.id;
          }
          for (const agentId of dec.bindAgentIds) {
            const ag = this.getAgentStatus(agentId);
            if (ag && ag.manageRules) {
              this.toggleRuleBinding({
                assetId: ruleId,
                agentId,
                enabled: true,
                conflictStrategy: 'backup_replace',
              });
            }
          }
          adoptedCount++;
        }
      } catch (err) {
        errors.push(`${dec.slug}: ${(err as Error).message}`);
      }
    }

    this.db.addLog({
      action: 'adopt',
      targetSummary: `接管 ${adoptedCount} 项，跳过 ${skippedCount} 项`,
      success: errors.length === 0,
      detail: errors.length > 0 ? { errors } : undefined,
    });

    return { adoptedCount, skippedCount, errors };
  }

  // ==================== GitHub Skills 搜索与发现 ====================

  async searchGitHubSkills(req: GitHubSkillSearchRequest): Promise<GitHubSkillSearchResponse> {
    const installedSlugs = new Set(this.db.listAssets('skill').map((a) => a.slug));
    const githubToken = this.vault.get('system:github_token');
    return searchGitHubSkills(req, { githubToken, installedSlugs });
  }

  async discoverGitHubRepoSkills(req: {
    owner: string;
    repo: string;
    branch?: string;
  }): Promise<GitHubDiscoveredSkillDto[]> {
    const installedSlugs = new Set(this.db.listAssets('skill').map((a) => a.slug));
    const githubToken = this.vault.get('system:github_token');
    return discoverGitHubRepoSkills(req, { githubToken, installedSlugs });
  }

  async previewGitHubSkillMarkdown(req: {
    owner: string;
    repo: string;
    branch: string;
    subpath: string;
    skillMdPath?: string;
  }): Promise<GitHubSkillPreviewDto> {
    const githubToken = this.vault.get('system:github_token');
    return previewGitHubSkillMarkdown(req, { githubToken });
  }

  // ==================== GitHub MCP 搜索与仓库解析 ====================

  async searchGitHubMcps(req: GitHubMcpSearchRequest): Promise<GitHubMcpSearchResponse> {
    const installedSlugs = new Set(this.db.listAssets('mcp').map((a) => a.slug));
    const githubToken = this.vault.get('system:github_token');
    return searchGitHubMcps(req, { githubToken, installedSlugs });
  }

  async inspectGitHubMcpRepo(req: {
    owner: string;
    repo: string;
    branch?: string;
  }): Promise<GitHubMcpRepoInspectDto> {
    const installedSlugs = new Set(this.db.listAssets('mcp').map((a) => a.slug));
    const githubToken = this.vault.get('system:github_token');
    return inspectGitHubMcpRepo(req, { githubToken, installedSlugs });
  }

  // ==================== 本地 Skills 批量对齐 GitHub 更新来源 ====================

  discoverSkillAlignmentHints(): SkillAlignmentHintsDto {
    const localSkills = this.db.listAssets('skill').map((row) => ({
      id: row.id,
      slug: row.slug,
      displayName: row.display_name,
      sourceType: row.source_type,
      activePath: this.store.getActivePath('skill', row.slug),
    }));
    return discoverLocalAlignmentHints({
      localSkills,
      homeDir: this.env.homeDir,
    });
  }

  async previewGitHubSkillAlignment(
    req: SkillAlignmentPreviewRequest
  ): Promise<SkillAlignmentPreviewDto> {
    const localSkills = this.db.listAssets('skill').map((row) => ({
      id: row.id,
      slug: row.slug,
      displayName: row.display_name,
      sourceType: row.source_type,
      activePath: this.store.getActivePath('skill', row.slug),
    }));
    const githubToken = this.vault.get('system:github_token');
    return previewGitHubSkillAlignment({
      repos: req.repos ?? [],
      includeLockfiles: req.includeLockfiles ?? true,
      includeAlreadyBound: req.includeAlreadyBound ?? false,
      localSkills,
      homeDir: this.env.homeDir,
      githubToken,
    });
  }

  async applyGitHubSkillAlignment(
    items: ApplySkillAlignmentItem[]
  ): Promise<ApplySkillAlignmentResultDto> {
    let updatedCount = 0;
    const failed: Array<{ assetId: string; error: string }> = [];

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      try {
        this.setSkillSource({
          assetId: item.assetId,
          sourceType: 'github',
          sourceUrl: item.sourceUrl,
          sourceRef: item.sourceRef || undefined,
          sourceSubpath: item.sourceSubpath || undefined,
        });
        updatedCount++;
      } catch (err) {
        failed.push({ assetId: item.assetId, error: (err as Error).message });
      }
      if ((i + 1) % 25 === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }

    this.db.addLog({
      action: 'batch_align_skills',
      targetSummary: `批量对齐 ${updatedCount} 个 Skills 到 GitHub 更新来源${
        failed.length > 0 ? `（失败 ${failed.length}）` : ''
      }`,
      success: failed.length === 0,
      detail: failed.length > 0 ? { failed } : undefined,
    });

    return { updatedCount, failed };
  }

  // ==================== Skills 去重整理 ====================

  async scanDuplicateSkills(): Promise<ScanDuplicateSkillsResponse> {
    const rows = this.db.listAssets('skill');
    const agentIds = this.db.listAgents().map((a) => a.id);
    const candidates: SkillDedupeCandidate[] = [];

    for (let i = 0; i < rows.length; i++) {
      if (i > 0 && i % 30 === 0) await yieldTurn();
      const row = rows[i];
      const versions = this.db.listVersions(row.id);
      const curVer = versions.find((v) => v.id === row.current_version_id) ?? versions[0] ?? null;
      const activePath = this.store.getActivePath('skill', row.slug);

      let canonicalHash = '';
      let isDirty = false;
      if (curVer) {
        const storeDir = this.store.resolveStoreRelPath(curVer.store_rel_path);
        if (fs.existsSync(storeDir)) {
          canonicalHash = this.store.computeDirectoryHash(storeDir, 'en-US');
          isDirty = !this.store.matchesDirectoryHash(storeDir, curVer.content_hash);
        }
      }

      const bindings = this.db.listBindingsByAsset(row.id).map((b) => ({
        agentId: b.agent_id,
        targetPath: b.target_path,
        linkMode: b.link_mode,
        status: this.linker.inspectBindingStatus({
          targetPath: b.target_path,
          expectedActivePath: activePath,
          linkMode: b.link_mode,
          lastSyncedHash: b.last_synced_hash,
        }),
      }));

      candidates.push({
        assetId: row.id,
        slug: row.slug,
        displayName: row.display_name,
        sourceType: row.source_type,
        sourceUrl: row.source_url,
        sourceRef: row.source_ref,
        sourceSubpath: row.source_subpath,
        canonicalHash,
        isDirty,
        updatedAt: row.updated_at,
        bindings,
      });
    }

    return buildSkillDuplicateGroups(candidates, agentIds);
  }

  async mergeDuplicateSkills(plans: MergeDuplicateSkillPlan[]): Promise<MergeDuplicateSkillsResult> {
    let mergedGroups = 0;
    let removedSkills = 0;
    let repointedBindings = 0;
    let inheritedSources = 0;
    const errors: string[] = [];

    const chunkSize = 20;
    for (let start = 0; start < plans.length; start += chunkSize) {
      if (start > 0) await yieldTurn();
      const chunk = plans.slice(start, start + chunkSize);

      this.db.batchWrites(() => {
        for (const plan of chunk) {
          const primary = this.db.getAsset(plan.primaryAssetId);
          if (!primary || primary.kind !== 'skill') {
            errors.push(`主 Skill 不存在 (${plan.primaryAssetId})`);
            continue;
          }
          const primaryActivePath = this.store.getActivePath('skill', primary.slug);
          if (!fs.existsSync(primaryActivePath)) {
            errors.push(`主 Skill「${primary.slug}」激活目录不存在，已跳过`);
            continue;
          }

          const dupIds = [...new Set(plan.duplicateAssetIds)].filter((id) => id !== primary.id);
          if (dupIds.length === 0) continue;

          let groupMergedAny = false;
          let primaryHasRemote =
            (primary.source_type === 'github' || primary.source_type === 'git') &&
            Boolean(primary.source_url?.trim());

          for (const dupId of dupIds) {
            const dup = this.db.getAsset(dupId);
            if (!dup || dup.kind !== 'skill') continue;

            try {
              const dupActivePath = this.store.getActivePath('skill', dup.slug);
              const dupBindings = this.db.listBindingsByAsset(dup.id);

              // 权限守卫：若某副本挂载在已停管 Agent 上，禁止擅自改写该 Agent 目录
              const blockedBinding = dupBindings.find((b) => !this.canSync(b, 'skill'));
              if (blockedBinding) {
                errors.push(
                  `「${dup.slug}」挂载在未开启 Skills 纳管权限的 ${blockedBinding.agent_id}，已跳过合并`
                );
                continue;
              }

              // 若主项缺少远端上游而副本已有上游来源，自动继承
              if (
                !primaryHasRemote &&
                (dup.source_type === 'github' || dup.source_type === 'git') &&
                dup.source_url?.trim()
              ) {
                this.db.updateAsset(primary.id, {
                  source_type: dup.source_type,
                  source_url: dup.source_url,
                  source_ref: dup.source_ref,
                  source_subpath: dup.source_subpath,
                });
                primaryHasRemote = true;
                inheritedSources++;
              }

              // 将副本的每个 Agent 软链/副本原子重指到主 Skill 的 activePath
              for (const b of dupBindings) {
                const existingOnPrimary = this.db.getBinding(
                  primary.id,
                  b.agent_id,
                  b.scope,
                  b.project_root
                );
                if (existingOnPrimary) {
                  if (path.resolve(b.target_path) !== path.resolve(existingOnPrimary.target_path)) {
                    this.linker.unbindDirectoryFromAgent({
                      targetPath: b.target_path,
                      expectedActivePath: dupActivePath,
                      linkMode: b.link_mode,
                      materializeBeforeUnbind: false,
                      lastSyncedHash: b.last_synced_hash,
                    });
                  }
                  this.db.deleteBinding(dup.id, b.agent_id, b.scope, b.project_root);
                  continue;
                }

                const repointed = this.linker.repointDirectoryBinding({
                  targetPath: b.target_path,
                  oldActivePath: dupActivePath,
                  newActivePath: primaryActivePath,
                  linkMode:
                    b.link_mode === 'copy_sync'
                      ? 'copy_sync'
                      : b.link_mode === 'junction'
                        ? 'junction'
                        : 'symlink',
                  lastSyncedHash: b.last_synced_hash,
                });

                this.db.deleteBinding(dup.id, b.agent_id, b.scope, b.project_root);
                this.db.upsertBinding({
                  assetId: primary.id,
                  agentId: b.agent_id,
                  scope: b.scope,
                  projectRoot: b.project_root,
                  targetPath: b.target_path,
                  linkMode: repointed.actualMode,
                  lastSyncedHash: repointed.syncedHash,
                  originalState: b.original_state,
                  previousFileHash: b.previous_file_hash,
                  status: 'active',
                });
                repointedBindings++;
              }

              // 清理副本 active 软链、store 目录与数据库记录
              if (this.store.existsLstat(dupActivePath)) {
                fs.unlinkSync(dupActivePath);
              }
              this.store.removeDirSafe(path.join(this.store.paths.storeSkills, dup.slug));
              this.db.deleteAsset(dup.id);
              removedSkills++;
              groupMergedAny = true;
            } catch (err) {
              errors.push(`合并「${dup.slug}」→「${primary.slug}」失败：${(err as Error).message}`);
            }
          }

          if (groupMergedAny) mergedGroups++;
        }
      });
    }

    this.db.addLog({
      action: 'dedupe_skills',
      targetSummary: `去重合并 ${mergedGroups} 组（清理 ${removedSkills} 个重复副本，迁移 ${repointedBindings} 个 Agent 绑定）`,
      success: errors.length === 0,
      detail: errors.length > 0 ? { errors } : undefined,
    });

    return {
      mergedGroups,
      removedSkills,
      repointedBindings,
      inheritedSources,
      errors,
    };
  }

  // ==================== Skills 完整管理 ====================

  private async listResponsive<T>(kind: AssetKind, toDto: (row: AssetRow) => T): Promise<T[]> {
    const results: T[] = [];
    let deadline = performance.now() + 12;
    for (const row of this.db.listAssets(kind)) {
      if (performance.now() >= deadline) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        deadline = performance.now() + 12;
      }
      results.push(toDto(row));
    }
    return results;
  }

  listSkillsResponsive(): Promise<SkillItemDto[]> {
    return this.listResponsive('skill', (row) => this.mapSkillRowToDto(row));
  }

  listMcpsResponsive(): Promise<McpItemDto[]> {
    return this.listResponsive('mcp', (row) => this.mapMcpRowToDto(row));
  }

  listSkills(): SkillItemDto[] {
    const rows = this.db.listAssets('skill');
    return rows.map((row) => this.mapSkillRowToDto(row));
  }

  getSkill(assetId: string): SkillItemDto | null {
    const row = this.db.getAsset(assetId);
    if (!row || row.kind !== 'skill') return null;
    return this.mapSkillRowToDto(row);
  }

  readSkillMarkdown(assetId: string): { content: string; filePath: string | null } {
    const row = this.db.getAsset(assetId);
    if (!row || row.kind !== 'skill') throw new Error('Skill 不存在');
    const activePath = this.store.getActivePath('skill', row.slug);
    const md = findSkillMd(activePath);
    if (!md) return { content: '', filePath: null };
    return { content: fs.readFileSync(md, 'utf8'), filePath: md };
  }

  private mapSkillRowToDto(row: AssetRow): SkillItemDto {
    const versions = this.db.listVersions(row.id);
    const curVerRow = versions.find((v) => v.id === row.current_version_id) ?? versions[0] ?? null;
    const activePath = this.store.getActivePath('skill', row.slug);

    let isDirty = false;
    if (curVerRow) {
      const storeDir = this.store.resolveStoreRelPath(curVerRow.store_rel_path);
      if (fs.existsSync(storeDir)) {
        isDirty = !this.store.matchesDirectoryHash(storeDir, curVerRow.content_hash);
      }
    }

    const bindings = this.db.listBindingsByAsset(row.id).map((b) => {
      const liveStatus = this.linker.inspectBindingStatus({
        targetPath: b.target_path,
        expectedActivePath: activePath,
        linkMode: b.link_mode,
        lastSyncedHash: b.last_synced_hash,
      });
      return {
        id: b.id,
        assetId: b.asset_id,
        agentId: b.agent_id,
        scope: b.scope,
        projectRoot: b.project_root || null,
        targetPath: b.target_path,
        linkMode: b.link_mode,
        lastSyncedHash: b.last_synced_hash,
        status: liveStatus,
        updatedAt: b.updated_at,
      } satisfies AgentBindingDto;
    });

    return {
      id: row.id,
      slug: row.slug,
      displayName: row.display_name,
      description: row.description ?? '',
      sourceType: row.source_type,
      sourceUrl: row.source_url,
      sourceRef: row.source_ref,
      sourceSubpath: row.source_subpath,
      currentVersion: curVerRow
        ? {
            id: curVerRow.id,
            assetId: curVerRow.asset_id,
            versionLabel: curVerRow.version_label,
            commitSha: curVerRow.commit_sha,
            storeRelPath: curVerRow.store_rel_path,
            contentHash: curVerRow.content_hash,
            installedAt: curVerRow.installed_at,
            isCurrent: curVerRow.id === row.current_version_id,
          }
        : null,
      versionsCount: versions.length,
      latestRemoteVer: row.latest_remote_ver,
      latestRemoteMsg: row.latest_remote_msg,
      updateAvailable: row.update_available === 1,
      lastCheckedAt: row.last_checked_at,
      isDirty,
      activePath,
      bindings,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  setSkillSource(req: SkillSourceRequest): SkillItemDto {
    const asset = this.db.getAsset(req.assetId);
    if (!asset || asset.kind !== 'skill') throw new Error('Skill 不存在');
    const sourceUrl = req.sourceUrl.trim();
    if (!sourceUrl || (req.sourceType !== 'github' && req.sourceType !== 'git')) {
      throw new Error('请填写 GitHub 或 Git 上游地址');
    }
    const github = req.sourceType === 'github' ? parseGitHubUrl(sourceUrl) : null;
    if (req.sourceType === 'github' && !github) throw new Error('无法识别 GitHub 仓库地址');
    this.db.updateAsset(asset.id, {
      source_type: req.sourceType,
      source_url: sourceUrl,
      source_ref: req.sourceRef?.trim() || github?.branch || null,
      source_subpath: req.sourceSubpath?.trim() || github?.subpath || null,
      latest_remote_ver: null,
      latest_remote_msg: null,
      remote_etag: null,
      update_available: 0,
      last_checked_at: null,
    });
    return this.getSkill(asset.id)!;
  }

  async installSkill(req: InstallSkillRequest, directoryName?: string): Promise<SkillItemDto> {
    const parsedGh = req.sourceType === 'github' ? parseGitHubUrl(req.sourceUrl) : null;
    const effectiveSubpath = req.sourceSubpath?.trim() || parsedGh?.subpath || undefined;
    const effectiveRef = req.sourceRef?.trim() || parsedGh?.branch || undefined;
    const slug = sanitizeSlug(req.slug?.trim() || deriveSlugFromSource(req.sourceUrl, effectiveSubpath));

    if (this.db.getAssetBySlug('skill', slug)) {
      throw new Error(`已存在同名 Skill「${slug}」，请在列表中升级或更换目录名`);
    }

    const stagingDir = this.store.createStagingDir(`skill-${slug}`);
    try {
      const fetched = await fetchSourceIntoStaging({
        sourceType: req.sourceType,
        sourceUrl: req.sourceUrl,
        sourceRef: effectiveRef,
        sourceSubpath: effectiveSubpath,
        stagingDir,
      });

      const settings = this.store.readSettings();
      const validation = await validateAndPrepareSkillDir(fetched.fetchedDir, slug, {
        installDeps: req.installDeps ?? settings.autoInstallSkillDeps,
      });

      if (this.db.getAssetBySlug('skill', slug)) throw new Error(`已存在同名 Skill「${slug}」`);
      const versionDirName = `${fetched.versionLabel}-${uuidv4()}`;
      const destStoreDir = this.store.getStoreDir('skill', slug, versionDirName);
      fs.mkdirSync(path.dirname(destStoreDir), { recursive: true });
      fs.cpSync(fetched.fetchedDir, destStoreDir, { recursive: true, verbatimSymlinks: true });

      const contentHash = this.store.computeDirectoryHash(destStoreDir);
      const activePath = this.store.getActivePath('skill', slug);
      this.linker.atomicSwitchActive(activePath, destStoreDir);

      const assetId = uuidv4();
      const versionId = uuidv4();
      const now = new Date().toISOString();

      this.db.insertAsset({
        id: assetId,
        kind: 'skill',
        slug,
        display_name: validation.name || slug,
        description: validation.description,
        source_type: req.sourceType,
        source_url: req.sourceUrl,
        source_ref: fetched.resolvedRef ?? effectiveRef ?? null,
        source_subpath: effectiveSubpath ?? null,
        current_version_id: versionId,
        latest_remote_ver: fetched.versionLabel,
        latest_remote_msg: null,
        update_available: 0,
        remote_etag: null,
        last_checked_at: now,
        mcp_config_json: null,
      });

      this.db.insertVersion({
        id: versionId,
        asset_id: assetId,
        version_label: fetched.versionLabel,
        commit_sha: fetched.commitSha,
        store_rel_path: this.store.getStoreRelPath('skill', slug, versionDirName),
        content_hash: contentHash,
        installed_at: now,
      });

      // 挂载到指定已授权的 Agent
      const bindIds = req.bindAgentIds ?? [];
      for (const agentId of bindIds) {
        const agent = this.getAgentStatus(agentId);
        if (agent && agent.manageSkills) {
          this.toggleSkillBinding({
            assetId,
            agentId,
            enabled: true,
            conflictStrategy: req.conflictStrategy ?? 'backup_replace',
          }, directoryName);
        }
      }

      this.db.addLog({
        action: 'install',
        targetSummary: `Skill ${slug} (${fetched.versionLabel})`,
        success: true,
        detail: {
          warnings: validation.warnings,
          scriptsChmodCount: validation.scriptsChmodCount,
          depsInstalled: validation.depsInstalled,
        },
      });

      return this.getSkill(assetId)!;
    } finally {
      this.store.removeDirSafe(stagingDir);
    }
  }

  toggleSkillBinding(params: {
    assetId: string;
    agentId: string;
    enabled: boolean;
    conflictStrategy?: 'backup_replace' | 'abort';
  }, directoryName?: string): BindingResultDto {
    const agent = this.assertAgentPermission(params.agentId, 'skill');
    const asset = this.db.getAsset(params.assetId);
    if (!asset || asset.kind !== 'skill') {
      throw new Error('Skill 不存在');
    }
    if (!agent.effectiveSkillsPath) {
      throw new Error(`Agent「${agent.name}」未配置 Skills 目录路径`);
    }

    const activePath = this.store.getActivePath('skill', asset.slug);
    const existing = this.db.getBinding(asset.id, agent.id);
    const name = directoryName ?? (existing ? path.basename(existing.target_path) : asset.slug);
    const targetPath = path.join(agent.effectiveSkillsPath, name);

    if (!params.enabled) {
      this.linker.unbindDirectoryFromAgent({
        targetPath: existing?.target_path ?? targetPath,
        expectedActivePath: activePath,
        linkMode: existing?.link_mode ?? agent.linkMode,
        lastSyncedHash: existing?.last_synced_hash,
      });
      this.db.deleteBinding(asset.id, agent.id);
      this.db.addLog({
        action: 'unbind',
        targetSummary: `Skill ${asset.slug} <-X-> ${agent.name}`,
        success: true,
      });
      return { ok: true, message: `已从 ${agent.name} 移除软链接` };
    }

    this.guardBindingTarget('skill', targetPath, agent.id);
    const wasPresent = this.store.existsLstat(targetPath);
    const res = this.linker.bindDirectoryToAgent({
      activePath,
      targetPath,
      preferredMode: agent.linkMode,
      conflictStrategy: params.conflictStrategy ?? 'abort',
    });

    if (!res.ok && res.conflict) {
      return {
        ok: false,
        conflict: {
          agentId: agent.id,
          targetPath: res.conflict.targetPath,
          reason: res.conflict.reason,
        },
      };
    }

    const bindingRow = this.db.upsertBinding({
      assetId: asset.id,
      agentId: agent.id,
      targetPath,
      linkMode: res.actualMode,
      lastSyncedHash: res.syncedHash,
      originalState: existing ? undefined : this.initialFileState('skill', targetPath, wasPresent, res.backupPath),
      status: 'active',
    });

    this.db.addLog({
      action: 'bind',
      targetSummary: `Skill ${asset.slug} ---> ${agent.name} (${res.actualMode})`,
      backupPath: res.backupPath ?? null,
      success: true,
    });

    return {
      ok: true,
      binding: {
        id: bindingRow.id,
        assetId: bindingRow.asset_id,
        agentId: bindingRow.agent_id,
        scope: bindingRow.scope,
        projectRoot: bindingRow.project_root || null,
        targetPath: bindingRow.target_path,
        linkMode: bindingRow.link_mode,
        lastSyncedHash: bindingRow.last_synced_hash,
        status: bindingRow.status,
        updatedAt: bindingRow.updated_at,
      },
    };
  }

  async distributeSkills(
    request: SkillDistributionRequest,
    onProgress?: (progress: SkillDistributionProgress) => void
  ): Promise<SkillDistributionResult> {
    if (!Array.isArray(request.skillIds) || request.skillIds.some((id) => typeof id !== 'string' || !id)) {
      throw new Error('请选择要分发的 Skills');
    }
    const ids = [...new Set(request.skillIds)];
    if (!ids.length) throw new Error('请选择要分发的 Skills');
    if (this.skillDistributionActive) throw new Error('已有 Skills 分发任务正在执行');

    const agent = this.assertAgentPermission(request.agentId, 'skill');
    const directory = agent.effectiveSkillsPath;
    if (!directory) throw new Error('目标 Agent 未设置 Skills 目录');
    fs.mkdirSync(directory, { recursive: true });
    const approvedPath = fs.realpathSync(directory);
    const result: SkillDistributionResult = { total: ids.length, linked: 0, alreadyLinked: 0, issues: [] };
    let processed = 0;
    this.skillDistributionActive = true;

    try {
      while (processed < ids.length) {
        await yieldTurn();
        const current = this.assertAgentPermission(agent.id, 'skill');
        if (current.effectiveSkillsPath !== directory || current.linkMode !== agent.linkMode
          || fs.realpathSync(directory) !== approvedPath) {
          throw new Error('目标 Agent 的目录或挂载方式已变更，请重新选择');
        }

        const linkedInChunk: string[] = [];
        const deadline = performance.now() + 18;
        try {
          this.db.batchWrites(() => {
            do {
              const assetId = ids[processed++];
              try {
                if (this.distributeSkill(assetId, agent.id, directory)) linkedInChunk.push(assetId);
                else result.alreadyLinked++;
              } catch (error) {
                const asset = this.db.getAsset(assetId);
                result.issues.push({ assetId, name: asset?.display_name || assetId, reason: (error as Error).message });
              }
            } while (processed < ids.length && linkedInChunk.length < 50 && performance.now() < deadline);
          });
        } catch (error) {
          // Work from previous chunks is already persisted. Undo newly created mounts when this save fails.
          if (linkedInChunk.length) {
            try {
              this.db.batchWrites(() => {
                for (const assetId of linkedInChunk) this.toggleSkillBinding({ assetId, agentId: agent.id, enabled: false });
              });
            } catch {
              throw new Error('本批分发保存失败，且无法确认所有新挂载已回退，请在健康体检中核对');
            }
          }
          throw error;
        }
        result.linked += linkedInChunk.length;
        onProgress?.({ operationId: request.operationId, processed, total: ids.length });
      }
    } catch (error) {
      result.stopped = (error as Error).message;
    } finally {
      this.skillDistributionActive = false;
    }
    return result;
  }

  private distributeSkill(assetId: string, agentId: string, directory: string): boolean {
    const asset = this.db.getAsset(assetId);
    if (!asset || asset.kind !== 'skill') throw new Error('找不到此 Skill');
    if (!asset.slug || asset.slug === '.' || asset.slug === '..' || /[\\/]/.test(asset.slug)) {
      throw new Error('Skill 的目录名无效');
    }
    const activePath = this.store.getActivePath('skill', asset.slug);
    if (!findSkillMd(activePath)) throw new Error('Skill 根目录缺少 SKILL.md');

    const existing = this.db.getBinding(asset.id, agentId);
    const targetPath = existing?.target_path ?? path.join(directory, asset.slug);
    if (existing) {
      const mode = existing.link_mode;
      if (mode !== 'config_patch' && this.linker.inspectBindingStatus({
        targetPath, expectedActivePath: activePath, linkMode: mode, lastSyncedHash: existing.last_synced_hash,
      }) === 'active') return false;
      throw new Error('已有挂载记录，但目标异常，请在健康体检中核对');
    }
    if (this.store.existsLstat(targetPath)) throw new Error('目标目录已有同名文件、目录或链接，已保留');
    const binding = this.toggleSkillBinding({ assetId, agentId, enabled: true, conflictStrategy: 'abort' });
    if (!binding.ok) throw new Error(binding.conflict?.reason ?? '挂载失败');
    return true;
  }

  uninstallSkill(assetId: string, removeFromAgents = true): void {
    const asset = this.db.getAsset(assetId);
    if (!asset || asset.kind !== 'skill') throw new Error('Skill 不存在');
    this.assertNoDetachedLinks(asset);
    const activePath = this.store.getActivePath('skill', asset.slug);
    const bindings = this.db.listBindingsByAsset(asset.id);

    for (const b of bindings) {
      if (!this.canSync(b, 'skill')) continue;
      this.linker.unbindDirectoryFromAgent({
        targetPath: b.target_path,
        expectedActivePath: activePath,
        linkMode: b.link_mode,
        materializeBeforeUnbind: !removeFromAgents,
        lastSyncedHash: b.last_synced_hash,
      });
    }

    if (this.store.existsLstat(activePath)) {
      fs.unlinkSync(activePath);
    }
    this.store.removeDirSafe(path.join(this.store.paths.storeSkills, asset.slug));
    this.db.deleteAsset(asset.id);
    this.db.addLog({
      action: 'uninstall',
      targetSummary: `Skill ${asset.slug}`,
      success: true,
    });
  }

  listAssetVersions(assetId: string): AssetVersionDto[] {
    const asset = this.db.getAsset(assetId);
    if (!asset) return [];
    return this.db.listVersions(assetId).map((v) => ({
      id: v.id,
      assetId: v.asset_id,
      versionLabel: v.version_label,
      commitSha: v.commit_sha,
      storeRelPath: v.store_rel_path,
      contentHash: v.content_hash,
      installedAt: v.installed_at,
      isCurrent: v.id === asset.current_version_id,
    }));
  }

  rollbackAsset(assetId: string, targetVersionId: string): void {
    const asset = this.db.getAsset(assetId);
    if (!asset) throw new Error('资产不存在');
    const ver = this.db.getVersion(targetVersionId);
    if (!ver || ver.asset_id !== assetId) throw new Error('目标历史版本不存在');

    const storeDir = this.store.resolveStoreRelPath(ver.store_rel_path);
    if (!fs.existsSync(storeDir)) {
      throw new Error('历史版本目录已丢失，无法回滚');
    }

    if (asset.kind === 'mcp' && !fs.existsSync(path.join(storeDir, 'runtime.json'))) {
      throw new Error('该版本只包含外部配置，没有可回滚的托管运行环境');
    }
    const versionPath = asset.kind === 'rule' ? path.join(storeDir, 'RULE.md') : storeDir;
    if (!fs.existsSync(versionPath)) throw new Error('历史版本文件已丢失，无法回滚');
    this.activateVersion(asset, versionPath, this.copyBindings(asset));

    this.db.updateAsset(asset.id, {
      current_version_id: ver.id,
      update_available: asset.latest_remote_ver && asset.latest_remote_ver !== ver.version_label ? 1 : 0,
    });

    this.db.addLog({
      action: 'rollback',
      targetSummary: `${asset.kind} ${asset.slug} -> ${ver.version_label}`,
      success: true,
    });
  }

  // ==================== 全局指令 (CLAUDE.md / AGENTS.md) 完整管理 ====================

  ensureDefaultGlobalRules(): RuleItemDto[] {
    const existing = this.db.listAssets('rule');
    const settings = this.store.readSettings();
    if (existing.length === 0) {
      this.createRule({
        slug: 'claude-md',
        displayName: 'CLAUDE.md（全局）',
        description: 'Claude Code 全局指令配置，通常软链至 ~/.claude/CLAUDE.md，也可共享给其他 Agent',
        fileName: 'CLAUDE.md',
        content: `# Global CLAUDE.md\n\n> 由 AgentHub 统一托管维护，保存后所有已绑定的 Agent 实时生效。\n\n## 通用编码规范\n- 修改代码前先阅读相关上下文，保持改动最小且清晰。\n- 优先使用项目已有的工具、依赖和代码风格。\n- 所有非平凡变更完成后需运行测试验证。\n`,
        bindAgentIds: [],
      });
      this.createRule({
        slug: 'agents-md',
        displayName: 'AGENTS.md（全局）',
        description: '跨 Agent 通用全局指令配置（Codex / OpenCode / Cursor / Antigravity / Universal ~/.agents/AGENTS.md 等）',
        fileName: 'AGENTS.md',
        content: `# Global AGENTS.md\n\n> 由 AgentHub 统一托管维护，支持一键软链接分发至多个 AI Coding Agent。\n\n## 全局协作约定\n- 使用中文清晰回复，结论先行，关键路径附可点击链接。\n- 严禁未经确认执行破坏性删除或强推操作。\n- 遇到环境或权限受阻时直接报告原因，不绕过安全边界。\n`,
        bindAgentIds: [],
      });
      this.createRule({
        slug: 'gemini-md',
        displayName: 'GEMINI.md（全局）',
        description: 'Antigravity / Gemini CLI 全局指令配置（~/.gemini/GEMINI.md），也可一键软链共享给其他 Agent',
        fileName: 'GEMINI.md',
        content: `# Global GEMINI.md\n\n> 由 AgentHub 统一托管维护，保存后所有已绑定的 Agent（Antigravity、Gemini CLI 及其他所选 Agent）实时生效。\n\n## 全局规则\n- 修改代码前先阅读相关上下文，保持改动最小且清晰。\n- 使用中文清晰回复，结论先行，关键路径附可点击链接。\n- 所有非平凡变更完成后需运行测试或构建验证。\n`,
        bindAgentIds: [],
      });
      if (!settings.defaultGeminiRuleSeeded) {
        this.store.writeSettings({ defaultGeminiRuleSeeded: true });
      }
    } else if (!settings.defaultGeminiRuleSeeded) {
      if (!this.db.getAssetBySlug('rule', 'gemini-md')) {
        this.createRule({
          slug: 'gemini-md',
          displayName: 'GEMINI.md（全局）',
          description: 'Antigravity / Gemini CLI 全局指令配置（~/.gemini/GEMINI.md），也可一键软链共享给其他 Agent',
          fileName: 'GEMINI.md',
          content: `# Global GEMINI.md\n\n> 由 AgentHub 统一托管维护，保存后所有已绑定的 Agent（Antigravity、Gemini CLI 及其他所选 Agent）实时生效。\n\n## 全局规则\n- 修改代码前先阅读相关上下文，保持改动最小且清晰。\n- 使用中文清晰回复，结论先行，关键路径附可点击链接。\n- 所有非平凡变更完成后需运行测试或构建验证。\n`,
          bindAgentIds: [],
        });
      }
      this.store.writeSettings({ defaultGeminiRuleSeeded: true });
    }
    return this.listRules();
  }

  listRules(): RuleItemDto[] {
    return this.db.listAssets('rule').map((row) => this.mapRuleRowToDto(row));
  }

  getRule(assetId: string): RuleItemDto | null {
    const row = this.db.getAsset(assetId);
    if (!row || row.kind !== 'rule') return null;
    return this.mapRuleRowToDto(row);
  }

  readRuleVersionContent(assetId: string, versionId: string): string {
    const ver = this.db.getVersion(versionId);
    if (!ver || ver.asset_id !== assetId) throw new Error('版本不存在');
    const ruleFile = path.join(this.store.resolveStoreRelPath(ver.store_rel_path), 'RULE.md');
    if (!fs.existsSync(ruleFile)) return '';
    return fs.readFileSync(ruleFile, 'utf8');
  }

  private mapRuleRowToDto(row: AssetRow): RuleItemDto {
    const versions = this.db.listVersions(row.id);
    const curVerRow = versions.find((v) => v.id === row.current_version_id) ?? versions[0] ?? null;
    const activePath = this.store.getActivePath('rule', row.slug);

    let content = '';
    let isDirty = false;
    if (curVerRow) {
      const ruleFile = path.join(this.store.resolveStoreRelPath(curVerRow.store_rel_path), 'RULE.md');
      if (fs.existsSync(ruleFile)) {
        content = fs.readFileSync(ruleFile, 'utf8');
        const liveHash = this.store.computeFileHash(ruleFile);
        isDirty = liveHash !== curVerRow.content_hash;
      }
    }

    const bindings: AgentBindingDto[] = this.db.listBindingsByAsset(row.id).map((b) => {
      const liveStatus = this.linker.inspectFileBindingStatus({
        targetFilePath: b.target_path,
        expectedActiveFilePath: activePath,
        linkMode: b.link_mode,
        lastSyncedHash: b.last_synced_hash,
      });
      return {
        id: b.id,
        assetId: b.asset_id,
        agentId: b.agent_id,
        scope: b.scope,
        projectRoot: b.project_root || null,
        targetPath: b.target_path,
        linkMode: b.link_mode,
        lastSyncedHash: b.last_synced_hash,
        status: liveStatus,
        updatedAt: b.updated_at,
      };
    });

    return {
      id: row.id,
      slug: row.slug,
      displayName: row.display_name,
      description: row.description ?? '',
      fileName: row.source_subpath || `${row.slug}.md`,
      sourceType: row.source_type,
      sourceUrl: row.source_url,
      currentVersion: curVerRow
        ? {
            id: curVerRow.id,
            assetId: curVerRow.asset_id,
            versionLabel: curVerRow.version_label,
            commitSha: curVerRow.commit_sha,
            storeRelPath: curVerRow.store_rel_path,
            contentHash: curVerRow.content_hash,
            installedAt: curVerRow.installed_at,
            isCurrent: curVerRow.id === row.current_version_id,
          }
        : null,
      versionsCount: versions.length,
      content,
      isDirty,
      activePath,
      bindings,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  createRule(req: CreateRuleRequest): RuleItemDto {
    const slug = sanitizeSlug(req.slug);
    if (this.db.getAssetBySlug('rule', slug)) {
      throw new Error(`已存在同名全局指令「${slug}」`);
    }

    const assetId = uuidv4();
    const versionId = uuidv4();
    const now = new Date().toISOString();
    const versionLabel = 'v1';
    const versionDirName = `${versionLabel}-${Date.now().toString(36).slice(-4)}`;
    const storeDir = this.store.getStoreDir('rule', slug, versionDirName);
    fs.mkdirSync(storeDir, { recursive: true });
    const ruleFile = path.join(storeDir, 'RULE.md');
    fs.writeFileSync(ruleFile, req.content ?? '', 'utf8');

    const contentHash = this.store.computeFileHash(ruleFile);
    const activePath = this.store.getActivePath('rule', slug);
    this.linker.atomicSwitchActiveFile(activePath, ruleFile);

    const fileName = req.fileName?.trim() || (slug.endsWith('.md') ? slug : `${slug}.md`);

    this.db.insertAsset({
      id: assetId,
      kind: 'rule',
      slug,
      display_name: req.displayName?.trim() || fileName,
      description: req.description?.trim() || '',
      source_type: 'local',
      source_url: null,
      source_ref: null,
      source_subpath: fileName,
      current_version_id: versionId,
      latest_remote_ver: null,
      latest_remote_msg: null,
      update_available: 0,
      remote_etag: null,
      last_checked_at: null,
      mcp_config_json: null,
    });

    this.db.insertVersion({
      id: versionId,
      asset_id: assetId,
      version_label: versionLabel,
      commit_sha: null,
      store_rel_path: this.store.getStoreRelPath('rule', slug, versionDirName),
      content_hash: contentHash,
      installed_at: now,
    });

    for (const agentId of req.bindAgentIds ?? []) {
      const agent = this.getAgentStatus(agentId);
      if (agent && agent.manageRules) {
        this.toggleRuleBinding({
          assetId,
          agentId,
          enabled: true,
          conflictStrategy: req.conflictStrategy ?? 'backup_replace',
        });
      }
    }

    this.db.addLog({
      action: 'create_rule',
      targetSummary: `全局指令 ${slug} (${fileName})`,
      success: true,
    });

    return this.getRule(assetId)!;
  }

  saveRuleContent(req: SaveRuleRequest): RuleItemDto {
    const asset = this.db.getAsset(req.assetId);
    if (!asset || asset.kind !== 'rule') throw new Error('全局指令不存在');

    const copyBindings = this.copyBindings(asset);
    const existingVersions = this.db.listVersions(asset.id);
    const nextNum = existingVersions.length + 1;
    const versionLabel = req.versionNote?.trim()
      ? `v${nextNum} · ${req.versionNote.trim().slice(0, 24)}`
      : `v${nextNum}`;
    const versionDirName = `v${nextNum}-${Date.now().toString(36).slice(-4)}`;
    const storeDir = this.store.getStoreDir('rule', asset.slug, versionDirName);
    fs.mkdirSync(storeDir, { recursive: true });
    const ruleFile = path.join(storeDir, 'RULE.md');
    fs.writeFileSync(ruleFile, req.content, 'utf8');

    const contentHash = this.store.computeFileHash(ruleFile);
    this.activateVersion(asset, ruleFile, copyBindings);

    const newVerId = uuidv4();
    const now = new Date().toISOString();
    this.db.insertVersion({
      id: newVerId,
      asset_id: asset.id,
      version_label: versionLabel,
      commit_sha: null,
      store_rel_path: this.store.getStoreRelPath('rule', asset.slug, versionDirName),
      content_hash: contentHash,
      installed_at: now,
    });

    this.db.updateAsset(asset.id, {
      display_name: req.displayName?.trim() || asset.display_name,
      description: req.description ?? asset.description,
      current_version_id: newVerId,
    });

    const settings = this.store.readSettings();
    this.pruneOldVersions(asset.id, newVerId, Math.max(settings.keepVersionHistory, 10));

    this.db.addLog({
      action: 'save_rule',
      targetSummary: `全局指令 ${asset.slug} 保存为 ${versionLabel}`,
      success: true,
    });

    return this.getRule(asset.id)!;
  }

  importRuleFromExistingAgent(assetId: string, agentId: string): RuleItemDto {
    const agent = this.getAgentStatus(agentId);
    if (!agent || !agent.effectiveRulesPath) {
      throw new Error('该 Agent 未配置全局指令路径');
    }
    if (!fs.existsSync(agent.effectiveRulesPath)) {
      throw new Error(`本机未找到文件: ${agent.effectiveRulesPath}`);
    }
    const content = fs.readFileSync(agent.effectiveRulesPath, 'utf8');
    return this.saveRuleContent({
      assetId,
      content,
      versionNote: `从 ${agent.name} 导入`,
    });
  }

  toggleRuleBinding(params: {
    assetId: string;
    agentId: string;
    enabled: boolean;
    conflictStrategy?: 'backup_replace' | 'abort';
  }): BindingResultDto {
    const agent = this.assertAgentPermission(params.agentId, 'rule');
    const asset = this.db.getAsset(params.assetId);
    if (!asset || asset.kind !== 'rule') throw new Error('全局指令不存在');
    if (!agent.effectiveRulesPath) {
      throw new Error(`Agent「${agent.name}」未配置全局指令文件路径`);
    }

    const activePath = this.store.getActivePath('rule', asset.slug);
    const targetPath = agent.effectiveRulesPath;

    if (!params.enabled) {
      const existing = this.db.getBinding(asset.id, agent.id);
      this.linker.unbindFileFromAgent({
        targetFilePath: existing?.target_path ?? targetPath,
        expectedActiveFilePath: activePath,
        linkMode: existing?.link_mode ?? agent.linkMode,
        lastSyncedHash: existing?.last_synced_hash,
      });
      this.db.deleteBinding(asset.id, agent.id);
      this.db.addLog({
        action: 'unbind',
        targetSummary: `全局指令 ${asset.slug} <-X-> ${agent.name}`,
        success: true,
      });
      return { ok: true, message: `已从 ${agent.name} 移除全局指令软链` };
    }

    this.guardBindingTarget('rule', targetPath, agent.id);
    const previousBinding = this.db.listBindingsByAgent(agent.id).find((binding) =>
      binding.asset_id !== asset.id && binding.target_path === targetPath
      && this.db.getAsset(binding.asset_id)?.kind === 'rule'
    );
    const previousRule = previousBinding && this.db.getAsset(previousBinding.asset_id);
    const canReplace = previousBinding && previousRule && this.linker.inspectFileBindingStatus({
      targetFilePath: targetPath,
      expectedActiveFilePath: this.store.getActivePath('rule', previousRule.slug),
      linkMode: previousBinding.link_mode,
      lastSyncedHash: previousBinding.last_synced_hash,
    }) === 'active';
    const sameRule = this.db.getBinding(asset.id, agent.id);
    const wasPresent = this.store.existsLstat(targetPath);
    const res = this.linker.bindFileToAgent({
      activeFilePath: activePath,
      targetFilePath: targetPath,
      preferredMode: agent.linkMode,
      conflictStrategy: canReplace ? 'backup_replace' : params.conflictStrategy ?? 'abort',
    });

    if (!res.ok && res.conflict) {
      return {
        ok: false,
        conflict: {
          agentId: agent.id,
          targetPath: res.conflict.targetPath,
          reason: res.conflict.reason,
        },
      };
    }

    if (previousBinding) {
      this.db.deleteBinding(previousBinding.asset_id, agent.id, previousBinding.scope, previousBinding.project_root);
    }

    const bindingRow = this.db.upsertBinding({
      assetId: asset.id,
      agentId: agent.id,
      targetPath,
      linkMode: res.actualMode,
      lastSyncedHash: res.syncedHash,
      originalState: previousBinding ? previousBinding.original_state
        : sameRule ? undefined : this.initialFileState('rule', targetPath, wasPresent, res.backupPath),
      status: 'active',
    });

    this.db.addLog({
      action: 'bind',
      targetSummary: `全局指令 ${asset.slug} ---> ${agent.name} (${targetPath})`,
      backupPath: res.backupPath ?? null,
      success: true,
    });

    return {
      ok: true,
      binding: {
        id: bindingRow.id,
        assetId: bindingRow.asset_id,
        agentId: bindingRow.agent_id,
        scope: bindingRow.scope,
        projectRoot: bindingRow.project_root || null,
        targetPath: bindingRow.target_path,
        linkMode: bindingRow.link_mode,
        lastSyncedHash: bindingRow.last_synced_hash,
        status: bindingRow.status,
        updatedAt: bindingRow.updated_at,
      },
    };
  }

  deleteRule(assetId: string, removeFromAgents = true): void {
    const asset = this.db.getAsset(assetId);
    if (!asset || asset.kind !== 'rule') throw new Error('全局指令不存在');
    this.assertNoDetachedLinks(asset);
    const activePath = this.store.getActivePath('rule', asset.slug);
    for (const b of this.db.listBindingsByAsset(asset.id)) {
      if (!this.canSync(b, 'rule')) continue;
      this.linker.unbindFileFromAgent({
        targetFilePath: b.target_path,
        expectedActiveFilePath: activePath,
        linkMode: b.link_mode,
        materializeBeforeUnbind: !removeFromAgents,
        lastSyncedHash: b.last_synced_hash,
      });
    }
    if (this.store.existsLstat(activePath)) fs.unlinkSync(activePath);
    this.store.removeDirSafe(path.join(this.store.paths.storeRules, asset.slug));
    this.db.deleteAsset(asset.id);
    this.db.addLog({
      action: 'delete_rule',
      targetSummary: `全局指令 ${asset.slug}`,
      success: true,
    });
  }

  // ==================== MCP 完整管理 ====================

  listMcps(): McpItemDto[] {
    return this.db.listAssets('mcp').map((row) => this.mapMcpRowToDto(row));
  }

  getMcp(assetId: string): McpItemDto | null {
    const row = this.db.getAsset(assetId);
    if (!row || row.kind !== 'mcp') return null;
    return this.mapMcpRowToDto(row);
  }

  private mapMcpRowToDto(row: AssetRow): McpItemDto {
    const versions = this.db.listVersions(row.id);
    const curVerRow = versions.find((v) => v.id === row.current_version_id) ?? versions[0] ?? null;
    const spec: CanonicalMcpSpec = row.mcp_config_json
      ? (JSON.parse(row.mcp_config_json) as CanonicalMcpSpec)
      : { slug: row.slug, transport: 'stdio', runtime: 'system_cmd', envSchema: [] };

    const secretRefs = this.db.listSecretRefs(row.id);
    const secretKeysSet = secretRefs
      .filter((s) => s.is_set === 1 && this.vault.has(s.keychain_account))
      .map((s) => s.env_key);

    const bindings: AgentBindingDto[] = this.db.listBindingsByAsset(row.id).map((b) => {
      const agent = this.getAgentStatus(b.agent_id);
      const target = agent ? this.getMcpPatchTarget(agent) : null;
      const liveHash = target
        ? this.mcpPatcher.entryHash({ ...target, configPath: b.target_path }, spec.slug)
        : null;
      const status: AgentBindingDto['status'] = !liveHash
        ? 'broken'
        : b.last_synced_hash && liveHash !== b.last_synced_hash
          ? 'dirty'
          : 'active';
      return {
        id: b.id,
        assetId: b.asset_id,
        agentId: b.agent_id,
        scope: b.scope,
        projectRoot: b.project_root || null,
        targetPath: b.target_path,
        linkMode: b.link_mode,
        lastSyncedHash: b.last_synced_hash,
        status,
        updatedAt: b.updated_at,
      };
    });

    return {
      id: row.id,
      slug: row.slug,
      displayName: row.display_name,
      description: row.description ?? '',
      sourceType: row.source_type,
      sourceUrl: row.source_url,
      sourceRef: row.source_ref,
      externalUpdate: row.external_update_json ? JSON.parse(row.external_update_json) : undefined,
      currentVersion: curVerRow
        ? {
            id: curVerRow.id,
            assetId: curVerRow.asset_id,
            versionLabel: curVerRow.version_label,
            commitSha: curVerRow.commit_sha,
            storeRelPath: curVerRow.store_rel_path,
            contentHash: curVerRow.content_hash,
            installedAt: curVerRow.installed_at,
            isCurrent: curVerRow.id === row.current_version_id,
          }
        : null,
      versionsCount: versions.length,
      latestRemoteVer: row.latest_remote_ver,
      latestRemoteMsg: row.latest_remote_msg,
      updateAvailable: row.update_available === 1,
      lastCheckedAt: row.last_checked_at,
      mcpConfig: spec,
      secretKeysSet,
      bindings,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private resolveMcpEnv(assetId: string, spec: CanonicalMcpSpec): Record<string, string> {
    const resolved: Record<string, string> = { ...(spec.plainEnv ?? {}) };
    const refs = this.db.listSecretRefs(assetId);
    for (const ref of refs) {
      const val = this.vault.get(ref.keychain_account);
      if (val !== null) {
        resolved[ref.env_key] = val;
      }
    }
    return resolved;
  }

  private mcpLaunchOptions(spec: CanonicalMcpSpec, sourceType: 'npm' | 'pypi', packageName: string) {
    const launcher = sourceType === 'npm' ? 'npx' : 'uvx';
    const command = path.basename(spec.command ?? '').replace(/\.cmd$/i, '');
    const args = spec.args ?? [];
    const index = args.findIndex((arg) => arg !== '-y' && arg !== '--yes');
    const arg = args[index];
    if (spec.transport !== 'stdio' || command !== launcher || !arg) {
      throw new Error(`请使用 ${launcher} ${packageName} 启动此托管 MCP，或选择「本地 / 远程自定义」。`);
    }
    const sep = arg.lastIndexOf('@');
    const name = sep > 0 ? arg.slice(0, sep) : arg;
    if (name !== packageName) throw new Error('启动参数中的包名必须与安装源一致');
    return { args: args.slice(index + 1), requestedVersion: sep > 0 ? arg.slice(sep + 1) : 'latest' };
  }

  private async prepareMcpRuntime(
    slug: string, sourceType: 'npm' | 'pypi', name: string, requestedVersion: string,
    cli?: string
  ): Promise<{ dir: string; label: string; command: string; args: string[] }> {
    const validName = sourceType === 'npm' ? /^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/i : /^[a-z0-9][a-z0-9._-]*$/i;
    if (!validName.test(name)) throw new Error('无效的 MCP 包名');
    const label = requestedVersion === 'latest'
      ? (await checkRemoteLatestVersion({
          sourceType, sourceUrl: name, sourceRef: null, sourceSubpath: null, etag: null,
        }))?.versionLabel
      : requestedVersion;
    if (!label || !/^\d[0-9a-z.+!-]*$/i.test(label)) throw new Error('请指定确切的包版本，或使用 latest');
    const dir = this.store.getStoreDir('mcp', slug, `${label}-${uuidv4()}`);
    const active = this.store.getActivePath('mcp', slug);
    fs.mkdirSync(dir, { recursive: true });
    try {
      const options = { timeout: 180_000, maxBuffer: 1024 * 1024 };
      if (sourceType === 'npm') {
        await execFileAsync(process.platform === 'win32' ? 'npm.cmd' : 'npm',
          ['install', '--prefix', dir, '--no-audit', '--no-fund', '--save-exact', '--', `${name}@${label}`], options);
        const pkgRoot = path.join(dir, 'node_modules', name);
        const manifest = JSON.parse(fs.readFileSync(path.join(pkgRoot, 'package.json'), 'utf8'));
        if (manifest.version !== label) throw new Error('npm 安装结果与请求版本不一致');
        const defaultBin = name.split('/').at(-1)!;
        const entries: Record<string, string> = typeof manifest.bin === 'string'
          ? { [defaultBin]: manifest.bin } : (manifest.bin ?? {});
        const bin = cli ?? (entries[defaultBin] ? defaultBin : Object.keys(entries)[0]);
        if (!bin || !entries[bin]) throw new Error('npm 包未提供可用的启动命令');
        const file = path.resolve(pkgRoot, entries[bin]);
        const rel = path.relative(pkgRoot, file);
        if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) || !fs.statSync(file).isFile()) {
          throw new Error('npm 包的启动文件无效');
        }
        fs.writeFileSync(path.join(dir, 'runtime.json'), JSON.stringify({ bin }));
        fs.writeFileSync(path.join(dir, 'launch.cjs'),
          `const { spawn } = require('node:child_process');\n`
          + `const entry = require('node:path').join(__dirname, ${JSON.stringify(path.relative(dir, file))});\n`
          + `const child = spawn(process.execPath, [entry, ...process.argv.slice(2)], { stdio: 'inherit' });\n`
          + `child.on('error', (error) => { console.error(error.message); process.exitCode = 1; });\nchild.on('exit', (code) => { process.exitCode = code ?? 1; });\nfor (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));\n`);
        return { dir, label, command: 'node', args: [path.join(active, 'launch.cjs')] };
      }
      const venv = path.join(dir, 'venv');
      const binFolder = process.platform === 'win32' ? 'Scripts' : 'bin';
      const python = path.join(venv, binFolder, process.platform === 'win32' ? 'python.exe' : 'python3');
      await execFileAsync(process.platform === 'win32' ? 'python' : 'python3', ['-m', 'venv', venv], options);
      await execFileAsync(python, ['-m', 'pip', 'install', '--disable-pip-version-check', `${name}==${label}`], options);
      const output = await execFileAsync(python, ['-c',
        'import importlib.metadata as m, json, sys; d=m.distribution(sys.argv[1]); print(json.dumps([d.version, [e.name for e in d.entry_points if e.group == "console_scripts"]]))',
        name], options);
      const [installed, entries] = JSON.parse(output.stdout) as [string, string[]];
      const bin = cli ?? (entries.includes(name) ? name : entries[0]);
      if (installed !== label || !bin || !entries.includes(bin) || !/^[a-z0-9._-]+$/i.test(bin)) {
        throw new Error('PyPI 包的版本或启动命令无法验证');
      }
      const executable = process.platform === 'win32' ? `${bin}.exe` : bin;
      fs.accessSync(path.join(venv, binFolder, executable));
      fs.writeFileSync(path.join(dir, 'runtime.json'), JSON.stringify({ bin }));
      return { dir, label, command: path.join(active, 'venv', binFolder, executable), args: [] };
    } catch (error) {
      this.store.removeDirSafe(dir);
      throw error;
    }
  }

  private async replaceMcpRuntime(
    asset: AssetRow,
    requestedVersion = 'latest',
    dirtyStrategy: 'abort' | 'backup_and_overwrite' = 'abort'
  ): Promise<UpgradeResultDto> {
    const source = asset.source_type;
    const name = asset.source_url;
    if ((source !== 'npm' && source !== 'pypi') || !name) throw new Error('该 MCP 由外部命令或远程服务提供');
    const spec = JSON.parse(asset.mcp_config_json!) as CanonicalMcpSpec;
    const managed = spec.runtime === 'managed_node' || spec.runtime === 'managed_python';
    const active = this.store.getActivePath('mcp', asset.slug);
    const launch = managed ? null : this.mcpLaunchOptions(spec, source, name);
    const userArgs = launch?.args ?? (source === 'npm' ? spec.args?.slice(1) : spec.args) ?? [];
    const cli = managed ? (JSON.parse(fs.readFileSync(path.join(active, 'runtime.json'), 'utf8')) as { bin: string }).bin : undefined;
    const prepared = await this.prepareMcpRuntime(asset.slug, source, name, requestedVersion, cli);
    const fresh = this.db.getAsset(asset.id);
    if (!fresh || fresh.updated_at !== asset.updated_at || fresh.current_version_id !== asset.current_version_id) {
      this.store.removeDirSafe(prepared.dir);
      throw new Error('安装期间配置或版本已变更，请重试');
    }
    const next: CanonicalMcpSpec = {
      ...spec,
      runtime: source === 'npm' ? 'managed_node' : 'managed_python',
      command: prepared.command,
      args: [...prepared.args, ...userArgs],
    };
    const previousDirectory = this.store.existsLstat(active) ? fs.realpathSync(active) : null;
    try {
      this.linker.atomicSwitchActive(active, prepared.dir);
      if (!managed || spec.command !== next.command || spec.args?.[0] !== next.args?.[0]) {
        this.syncMcpConfig(asset, next, this.resolveMcpEnv(asset.id, next), false, dirtyStrategy === 'backup_and_overwrite');
      }
    } catch (error) {
      if (previousDirectory) this.linker.atomicSwitchActive(active, previousDirectory);
      this.store.removeDirSafe(prepared.dir);
      if (error instanceof McpEntryConflictError && dirtyStrategy === 'abort') {
        return {
          ok: false,
          assetId: asset.id,
          dirtyConflict: true,
          message: error.message,
        };
      }
      throw error;
    }
    const versionId = uuidv4();
    this.db.insertVersion({
      id: versionId, asset_id: asset.id, version_label: prepared.label, commit_sha: null,
      store_rel_path: this.store.getStoreRelPath('mcp', asset.slug, path.basename(prepared.dir)),
      content_hash: '', installed_at: new Date().toISOString(),
    });
    this.db.updateAsset(asset.id, {
      current_version_id: versionId, mcp_config_json: JSON.stringify(next),
      latest_remote_ver: prepared.label, update_available: 0,
    });
    this.pruneOldVersions(asset.id, versionId, this.store.readSettings().keepVersionHistory);
    return { ok: true, assetId: asset.id, newVersion: prepared.label, message: `已安装 MCP ${prepared.label}` };
  }

  private checkMcpEntry(target: McpPatchTarget, entry: string, binding?: AgentBindingRow | null): void {
    const hash = this.mcpPatcher.entryHash(target, entry);
    if (hash && (!binding || (binding.last_synced_hash && binding.last_synced_hash !== hash))) {
      throw new McpEntryConflictError(
        `MCP「${entry}」已存在或已在 Agent 侧修改：${target.configPath}。请保留并重新接管该配置。`,
        target.configPath,
        binding?.agent_id
      );
    }
  }

  private retainBoundMcp(asset: AssetRow, target: McpPatchTarget, binding: AgentBindingRow): void {
    const spec = JSON.parse(asset.mcp_config_json!) as CanonicalMcpSpec;
    const active = this.store.getActivePath('mcp', asset.slug);
    if (spec.runtime !== 'managed_node' && spec.runtime !== 'managed_python') return;
    target = this.authorizedMcpPath(target, this.readOriginal(binding));
    const currentHash = this.mcpPatcher.entryHash(target, spec.slug);
    if (!currentHash) return;
    // 若用户已在 Agent 侧改过配置，直接保留 Agent 侧现状不覆盖
    if (binding.last_synced_hash && binding.last_synced_hash !== currentHash) return;
    const directory = fs.realpathSync(active);
    const pin = (value: string) => value.startsWith(active + path.sep)
      ? path.join(directory, path.relative(active, value)) : value;
    fs.writeFileSync(path.join(directory, '.retained'), '');
    this.mcpPatcher.upsertMcp(target, { ...spec, command: spec.command && pin(spec.command), args: spec.args?.map(pin) },
      this.resolveMcpEnv(asset.id, spec));
  }

  private removeBoundMcp(asset: AssetRow, target: McpPatchTarget, binding: AgentBindingRow) {
    const key = asset.source_subpath ?? asset.slug;
    const pathBefore = target.configPath;
    target = this.authorizedMcpPath(target, this.readOriginal(binding));
    this.checkMcpEntry(target, key, binding);
    const before = this.mcpFileRevision(target.configPath);
    const removed = this.mcpPatcher.removeMcp(target, key);
    this.db.updateTrackedConfig(pathBefore, before, this.mcpFileRevision(target.configPath));
    return removed;
  }

  private syncMcpConfig(
    asset: AssetRow,
    spec: CanonicalMcpSpec,
    resolvedEnv = this.resolveMcpEnv(asset.id, spec),
    keepNativeFields = false,
    forceOverwrite = false
  ): void {
    const targets = this.db.listBindingsByAsset(asset.id).flatMap((b) => {
      const agent = this.getAgentStatus(b.agent_id);
      const target = agent?.manageMcp ? this.getMcpPatchTarget(agent) : null;
      if (!target) return [];
      const patch = this.authorizedMcpPath({ ...target, configPath: b.target_path }, this.readOriginal(b));
      if (!forceOverwrite) {
        this.checkMcpEntry(patch, spec.slug, b);
      }
      return [{ b, patch, before: this.mcpFileRevision(patch.configPath) }];
    });
    const restoredOnFailure: Array<{ configPath: string; contents: Buffer | null; mode: number }> = [];
    try {
      for (const { patch } of targets) {
        const existed = fs.existsSync(patch.configPath);
        const previous = existed ? fs.readFileSync(patch.configPath) : null;
        const mode = existed ? fs.statSync(patch.configPath).mode & 0o777 : 0o600;
        if (keepNativeFields) {
          const original = (this.mcpPatcher.readEntry(patch, spec.slug) ?? {}) as Record<string, unknown>;
          const translated = translateMcpEntry(spec, patch.adapter, resolvedEnv);
          const merged: Record<string, unknown> = { ...original, ...translated };
          for (const envField of ['env', 'environment', 'envs'] as const) {
            if (
              original[envField] &&
              typeof original[envField] === 'object' &&
              translated[envField] &&
              typeof translated[envField] === 'object'
            ) {
              merged[envField] = {
                ...(original[envField] as Record<string, unknown>),
                ...(translated[envField] as Record<string, unknown>),
              };
            }
          }
          this.mcpPatcher.upsertEntry(patch, spec.slug, merged);
        } else this.mcpPatcher.upsertMcp(patch, spec, resolvedEnv);
        restoredOnFailure.push({ configPath: patch.configPath, contents: previous, mode });
      }
    } catch (error) {
      for (const { configPath, contents, mode } of restoredOnFailure.reverse()) {
        if (contents === null) fs.rmSync(configPath, { force: true });
        else fs.writeFileSync(configPath, contents, { mode });
      }
      throw error;
    }
    for (const { b, patch, before } of targets) {
      this.db.updateTrackedConfig(b.target_path, before, this.mcpFileRevision(patch.configPath));
      this.db.upsertBinding({
        assetId: asset.id, agentId: b.agent_id, scope: b.scope, projectRoot: b.project_root,
        targetPath: b.target_path, linkMode: 'config_patch',
        lastSyncedHash: this.mcpPatcher.entryHash(patch, spec.slug), status: 'active',
      });
    }
  }

  async installMcp(req: InstallMcpRequest, adoption?: AdoptDecision, restoreEntryName?: string, cachedNode?: string): Promise<McpItemDto> {
    const slug = sanitizeSlug(req.slug);
    if (this.db.getAssetBySlug('mcp', slug)) {
      throw new Error(`已存在同名 MCP「${slug}」`);
    }

    const checkTargets = () => {
      for (const agentId of req.bindAgentIds ?? []) {
        const agent = this.assertAgentPermission(agentId, 'mcp');
        const target = this.getMcpPatchTarget(agent);
        if (!target) throw new Error(`Agent「${agent.name}」缺少 MCP 配置路径`);
        this.guardBindingTarget('mcp', target.configPath, agent.id, slug);
        this.checkMcpEntry(target, slug);
      }
    };
    checkTargets();
    const adoptionAgent = adoption ? this.assertAgentPermission(adoption.primaryAgentId, 'mcp') : undefined;
    const adoptionTarget = adoptionAgent && this.getMcpPatchTarget(adoptionAgent);
    if (adoptionTarget && adoptionAgent) {
      this.guardBindingTarget('mcp', adoptionTarget.configPath, adoptionAgent.id, adoption?.mcpConfig?.slug);
    }
    const adoptionHash = adoptionTarget && adoption?.mcpConfig
      ? this.mcpPatcher.entryHash(adoptionTarget, adoption.mcpConfig.slug) : null;
    if (adoption && (!adoptionTarget || adoptionTarget.configPath !== adoption.sourcePath || !adoptionHash)) {
      throw new Error('MCP 存量配置已变更，请重新扫描');
    }

    if (adoptionTarget && adoption?.mcpConfig) {
      const fresh = readExistingMcpEntries(adoptionTarget).find((entry) => entry.slug === adoption.mcpConfig!.slug);
      if (!fresh || JSON.stringify(fresh) !== JSON.stringify(adoption.mcpConfig)) {
        throw new Error('MCP 配置在预览后发生变化，请重新扫描');
      }
    }
    const approvedMcpPath = adoption?.entries?.find((entry) => entry.agentId === adoption.primaryAgentId
      && entry.sourcePath === adoption.sourcePath)?.resolvedPath;
    const adoptionOriginal = adoptionTarget && adoption?.mcpConfig
      ? this.captureMcpOriginal(adoptionTarget, adoption.mcpConfig.slug, approvedMcpPath) : null;

    const assetId = uuidv4();
    const versionId = uuidv4();
    const now = new Date().toISOString();

    const spec: CanonicalMcpSpec = {
      ...req.mcpConfig,
      slug: adoption?.mcpConfig?.slug ?? restoreEntryName ?? slug,
      envSchema: req.mcpConfig.envSchema ?? [],
    };

    // 在 store/mcps/<slug>/ 下保存 MCP manifest，形成统一托管记录
    let versionLabel = '外部配置';
    let storeDir = this.store.getStoreDir('mcp', slug, 'external');
    if (req.sourceType === 'npm' || req.sourceType === 'pypi') {
      const packageName = req.sourceUrl?.trim();
      if (!packageName) throw new Error('请填写 MCP 包名');
      const launch = this.mcpLaunchOptions(spec, req.sourceType, packageName);
      let runtime: Awaited<ReturnType<AgentHubService['prepareMcpRuntime']>>;
      if (cachedNode && req.sourceType === 'npm') {
        const dir = this.store.getStoreDir('mcp', slug, `snapshot-${uuidv4()}`);
        fs.mkdirSync(path.dirname(dir), { recursive: true });
        fs.renameSync(cachedNode, dir);
        runtime = { dir, label: launch.requestedVersion, command: 'node',
          args: [path.join(this.store.getActivePath('mcp', slug), 'launch.cjs')] };
      } else runtime = await this.prepareMcpRuntime(slug, req.sourceType, packageName, launch.requestedVersion);
      try {
        if (this.db.getAssetBySlug('mcp', slug)) throw new Error(`已存在同名 MCP「${slug}」`);
        checkTargets();
      } catch (error) {
        this.store.removeDirSafe(runtime.dir);
        throw error;
      }
      versionLabel = runtime.label;
      storeDir = runtime.dir;
      spec.runtime = req.sourceType === 'npm' ? 'managed_node' : 'managed_python';
      spec.command = runtime.command;
      spec.args = [...runtime.args, ...launch.args];
    }
    fs.mkdirSync(storeDir, { recursive: true });
    fs.writeFileSync(path.join(storeDir, 'mcp.manifest.json'), JSON.stringify(spec, null, 2));
    const activePath = this.store.getActivePath('mcp', slug);
    this.linker.atomicSwitchActive(activePath, storeDir);

    this.db.insertAsset({
      id: assetId,
      kind: 'mcp',
      slug,
      display_name: req.displayName?.trim() || slug,
      description: req.description?.trim() || '',
      source_type: req.sourceType,
      source_url: req.sourceUrl?.trim() || null,
      source_ref: null,
      source_subpath: spec.slug === slug ? null : spec.slug,
      current_version_id: versionId,
      latest_remote_ver: null,
      latest_remote_msg: null,
      update_available: 0,
      remote_etag: null,
      last_checked_at: null,
      mcp_config_json: JSON.stringify(spec),
    });

    this.db.insertVersion({
      id: versionId,
      asset_id: assetId,
      version_label: versionLabel,
      commit_sha: null,
      store_rel_path: this.store.getStoreRelPath('mcp', slug, path.basename(storeDir)),
      content_hash: this.store.computeFileHash(path.join(storeDir, 'mcp.manifest.json')),
      installed_at: now,
    });

    if (req.secrets) {
      for (const [envKey, val] of Object.entries(req.secrets)) {
        if (!val) continue;
        const account = `mcp:${assetId}:${envKey}`;
        this.vault.set(account, val);
        this.db.upsertSecretRef(assetId, envKey, account, true);
      }
    }

    for (const agentId of req.bindAgentIds ?? []) {
      const agent = this.getAgentStatus(agentId);
      if (agent && agent.manageMcp) {
        this.toggleMcpBinding({ assetId, agentId, enabled: true });
      }
    }

    if (adoptionAgent && adoptionTarget && adoptionHash) {
      this.db.upsertBinding({
        assetId, agentId: adoptionAgent.id, targetPath: adoptionTarget.configPath,
        linkMode: 'config_patch', lastSyncedHash: adoptionHash, status: 'active',
        originalState: JSON.stringify(adoptionOriginal),
        previousFileHash: this.mcpFileRevision(adoptionTarget.configPath),
      });
    }

    this.db.addLog({
      action: 'install',
      targetSummary: `MCP ${slug}`,
      success: true,
    });

    return this.getMcp(assetId)!;
  }

  updateMcpConfig(params: {
    assetId: string;
    displayName?: string;
    description?: string;
    mcpConfig: CanonicalMcpSpec;
    secrets?: Record<string, string>;
    forceOverwrite?: boolean;
  }): McpItemDto {
    if (this.upgradingAssets.has(params.assetId)) throw new Error('该 MCP 正在升级');
    const asset = this.db.getAsset(params.assetId);
    if (!asset || asset.kind !== 'mcp') throw new Error('MCP 不存在');

    const previous = JSON.parse(asset.mcp_config_json!) as CanonicalMcpSpec;
    const managed = previous.runtime === 'managed_node' || previous.runtime === 'managed_python';
    const normalized: CanonicalMcpSpec = {
      ...params.mcpConfig,
      slug: previous.slug,
      headers: params.mcpConfig.headers ?? previous.headers,
      cwd: params.mcpConfig.cwd ?? previous.cwd,
      ...(managed ? {
        transport: previous.transport, runtime: previous.runtime, command: previous.command, args: previous.args,
      } : {}),
    };

    if (params.secrets) {
      for (const [envKey, val] of Object.entries(params.secrets)) {
        const account = `mcp:${asset.id}:${envKey}`;
        if (val.trim()) {
          this.vault.set(account, val.trim());
          this.db.upsertSecretRef(asset.id, envKey, account, true);
        }
      }
    }

    // 自动重新同步到所有已绑定且授权的 Agent 配置文件
    this.syncMcpConfig(asset, normalized, this.resolveMcpEnv(asset.id, normalized), false, Boolean(params.forceOverwrite));
    this.db.updateAsset(asset.id, {
      display_name: params.displayName?.trim() || asset.display_name,
      description: params.description ?? asset.description,
      mcp_config_json: JSON.stringify(normalized),
      external_update_json: null,
      ...(managed ? {} : { update_available: 0, latest_remote_ver: null }),
    });


    this.db.addLog({
      action: 'update_mcp',
      targetSummary: `MCP ${asset.slug} 配置已同步`,
      success: true,
    });

    return this.getMcp(asset.id)!;
  }

  toggleMcpBinding(params: {
    assetId: string;
    agentId: string;
    enabled: boolean;
    conflictStrategy?: 'abort' | 'detach_only' | 'backup_replace';
  }, saved?: SnapshotBinding['mcpEntry']): BindingResultDto {
    const agent = this.assertAgentPermission(params.agentId, 'mcp');
    const asset = this.db.getAsset(params.assetId);
    if (!asset || asset.kind !== 'mcp') throw new Error('MCP 不存在');
    const aliasTarget = this.getMcpPatchTarget(agent);
    if (!aliasTarget) throw new Error(`Agent「${agent.name}」未配置 MCP 文件路径`);

    const existing = this.db.getBinding(asset.id, agent.id);
    if (!params.enabled) {
      if (!existing) return { ok: true };
      if (params.conflictStrategy === 'detach_only') {
        this.db.deleteBinding(asset.id, agent.id);
        this.db.addLog({
          action: 'unbind',
          targetSummary: `MCP ${asset.slug} <-X-> ${agent.name} (保留 Agent 侧配置)`,
          success: true,
        });
        return { ok: true, message: `已解除 ${agent.name} 的绑定关系（保留原配置文件内容）` };
      }
      const { backupPath } = this.removeBoundMcp(asset, { ...aliasTarget, configPath: existing.target_path }, existing);
      this.db.deleteBinding(asset.id, agent.id);
      this.db.addLog({
        action: 'unbind',
        targetSummary: `MCP ${asset.slug} <-X-> ${agent.name}`,
        backupPath,
        success: true,
      });
      return { ok: true, message: `已从 ${agent.name} 配置文件移除 ${asset.slug}` };
    }

    const spec = JSON.parse(asset.mcp_config_json || '{}') as CanonicalMcpSpec;
    this.guardBindingTarget('mcp', aliasTarget.configPath, agent.id, spec.slug);
    const target = this.authorizedMcpPath(aliasTarget, this.readOriginal(existing));
    if (params.conflictStrategy !== 'backup_replace') {
      this.checkMcpEntry(target, spec.slug, existing?.target_path === aliasTarget.configPath ? existing : null);
    }
    const original = existing ? null : this.captureMcpOriginal(aliasTarget, spec.slug);
    const before = this.mcpFileRevision(target.configPath);
    const resolvedEnv = this.resolveMcpEnv(asset.id, spec);
    const fromBackup = saved?.adapter === target.adapter ? saved.value : null;
    const runtimeManaged = spec.runtime === 'managed_node' || spec.runtime === 'managed_python';
    const entry = fromBackup && runtimeManaged
      ? { ...fromBackup, ...translateMcpEntry(spec, target.adapter, resolvedEnv) } : fromBackup;
    let backupPath: string | null;
    try {
      ({ backupPath } = entry ? this.mcpPatcher.upsertEntry(target, spec.slug, entry)
        : this.mcpPatcher.upsertMcp(target, spec, resolvedEnv));
    } catch (error) {
      if (original) this.vault.delete(original.account);
      throw error;
    }
    const after = this.mcpFileRevision(target.configPath);
    this.db.updateTrackedConfig(aliasTarget.configPath, before, after);

    const bindingRow = this.db.upsertBinding({
      assetId: asset.id,
      agentId: agent.id,
      targetPath: aliasTarget.configPath,
      linkMode: 'config_patch',
      lastSyncedHash: this.mcpPatcher.entryHash(target, spec.slug),
      status: 'active',
      originalState: original ? JSON.stringify(original) : undefined,
      previousFileHash: original ? after : undefined,
    });

    this.db.addLog({
      action: 'bind',
      targetSummary: `MCP ${asset.slug} ---> ${agent.name}`,
      backupPath,
      success: true,
    });

    return {
      ok: true,
      binding: {
        id: bindingRow.id,
        assetId: bindingRow.asset_id,
        agentId: bindingRow.agent_id,
        scope: bindingRow.scope,
        projectRoot: bindingRow.project_root || null,
        targetPath: bindingRow.target_path,
        linkMode: bindingRow.link_mode,
        lastSyncedHash: bindingRow.last_synced_hash,
        status: bindingRow.status,
        updatedAt: bindingRow.updated_at,
      },
    };
  }

  async readoptMcpFromAgent(assetId: string, agentId: string): Promise<McpItemDto> {
    const agent = this.assertAgentPermission(agentId, 'mcp');
    const asset = this.db.getAsset(assetId);
    if (!asset || asset.kind !== 'mcp') throw new Error('MCP 不存在');
    const binding = this.db.getBinding(asset.id, agent.id);
    if (!binding) throw new Error(`MCP「${asset.slug}」未绑定到 ${agent.name}`);
    const aliasTarget = this.getMcpPatchTarget(agent);
    if (!aliasTarget) throw new Error(`Agent「${agent.name}」未配置 MCP 文件路径`);

    const target = this.authorizedMcpPath({ ...aliasTarget, configPath: binding.target_path }, this.readOriginal(binding));
    const currentSpec = JSON.parse(asset.mcp_config_json || '{}') as CanonicalMcpSpec;
    const entryName = currentSpec.slug || asset.slug;
    const liveHash = this.mcpPatcher.entryHash(target, entryName);
    if (!liveHash) {
      throw new Error(`在 ${target.configPath} 中未找到 MCP「${entryName}」，无法重新接管`);
    }
    const freshSpec = readExistingMcpEntries(target).find((e) => e.slug === entryName);
    if (!freshSpec) {
      throw new Error(`无法解析 ${target.configPath} 中的 MCP「${entryName}」配置`);
    }

    // 分离密钥与普通环境变量，保留 Agent 侧全部最新配置
    const plainEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(freshSpec.plainEnv ?? {})) {
      const schemaItem = freshSpec.envSchema.find((s) => s.key === k);
      if (schemaItem?.secret) {
        const account = `mcp:${asset.id}:${k}`;
        this.vault.set(account, v);
        this.db.upsertSecretRef(asset.id, k, account, true);
      } else {
        plainEnv[k] = v;
      }
    }

    const updatedSpec: CanonicalMcpSpec = {
      ...freshSpec,
      slug: entryName,
      plainEnv,
    };

    this.db.updateAsset(asset.id, {
      mcp_config_json: JSON.stringify(updatedSpec),
      external_update_json: null,
      update_available: 0,
      latest_remote_ver: null,
      latest_remote_msg: null,
    });

    this.db.upsertBinding({
      assetId: asset.id,
      agentId: agent.id,
      scope: binding.scope,
      projectRoot: binding.project_root,
      targetPath: binding.target_path,
      linkMode: binding.link_mode,
      lastSyncedHash: liveHash,
      status: 'active',
    });

    const refreshedAsset = this.db.getAsset(asset.id)!;
    if (updatedSpec.runtime === 'system_cmd' || updatedSpec.runtime === 'remote_url') {
      await this.checkExternalMcp(refreshedAsset);
    }

    this.db.addLog({
      action: 'readopt_mcp',
      targetSummary: `已从 ${agent.name} 重新接管 MCP ${asset.slug}`,
      success: true,
    });

    return this.getMcp(asset.id)!;
  }

  async testMcpConnection(assetId: string): Promise<McpHealthResultDto> {
    const mcp = this.getMcp(assetId);
    if (!mcp) throw new Error('MCP 不存在');
    const resolvedEnv = this.resolveMcpEnv(assetId, mcp.mcpConfig);
    return testMcpServerHealth(mcp.mcpConfig, resolvedEnv);
  }

  uninstallMcp(assetId: string, removeFromAgents = true): void {
    if (this.upgradingAssets.has(assetId)) throw new Error('该 MCP 正在升级');
    const asset = this.db.getAsset(assetId);
    if (!asset || asset.kind !== 'mcp') throw new Error('MCP 不存在');

    for (const b of this.db.listBindingsByAsset(asset.id)) {
      if (!this.canSync(b, 'mcp')) continue;
      const agent = this.getAgentStatus(b.agent_id);
      const target = agent && this.getMcpPatchTarget(agent);
      if (!target) continue;
      const patch = { ...target, configPath: b.target_path };
      if (removeFromAgents) this.removeBoundMcp(asset, patch, b);
      else this.retainBoundMcp(asset, patch, b);
    }

    for (const ref of this.db.listSecretRefs(asset.id)) {
      this.vault.delete(ref.keychain_account);
    }

    const activePath = this.store.getActivePath('mcp', asset.slug);
    if (this.store.existsLstat(activePath)) fs.unlinkSync(activePath);
    const packageRoot = path.join(this.store.paths.storeMcps, asset.slug);
    if (fs.existsSync(packageRoot)) {
      for (const entry of fs.readdirSync(packageRoot)) {
        const versionPath = path.join(packageRoot, entry);
        if (!fs.existsSync(path.join(versionPath, '.retained'))) this.store.removeDirSafe(versionPath);
      }
      if (!fs.readdirSync(packageRoot).length) fs.rmdirSync(packageRoot);
    }
    this.db.deleteAsset(asset.id);
    this.db.addLog({
      action: 'uninstall',
      targetSummary: `MCP ${asset.slug}`,
      success: true,
    });
  }

  // ==================== 更新检测与事务化一键升级 ====================

  private async checkExternalMcp(asset: AssetRow): Promise<UpdateCheckResultDto> {
    const spec = JSON.parse(asset.mcp_config_json!) as CanonicalMcpSpec;
    const result: UpdateCheckResultDto = {
      assetId: asset.id, slug: asset.slug, kind: 'mcp', currentVersion: null, latestVersion: null,
      latestMessage: null, updateAvailable: false,
    };
    try {
      if (this.upgradingAssets.has(asset.id)) return result;
      const source = await detectExternalMcp(spec);
      const update = source ? await inspectExternalMcp(spec, source) : null;
      if (this.db.getAsset(asset.id)?.mcp_config_json !== asset.mcp_config_json || this.upgradingAssets.has(asset.id)) {
        return result;
      }
      const message = source ? null : spec.transport === 'stdio' ? '无法确认原安装来源，请按原方式维护' : '版本由远程服务提供方维护';
      this.db.updateAsset(asset.id, {
        external_update_json: update ? JSON.stringify(update) : null,
        latest_remote_ver: update?.latestVersion ?? null, update_available: update?.updateAvailable ? 1 : 0,
        last_checked_at: new Date().toISOString(), latest_remote_msg: message,
      });
      return { ...result, currentVersion: update?.currentVersion ?? null, latestVersion: update?.latestVersion ?? null,
        latestMessage: message, updateAvailable: update?.updateAvailable ?? false };
    } catch (error) {
      if (this.db.getAsset(asset.id)?.mcp_config_json === asset.mcp_config_json && !this.upgradingAssets.has(asset.id)) {
        this.db.updateAsset(asset.id, { latest_remote_msg: '检查失败，请检查安装工具和源连接',
          external_update_json: null, latest_remote_ver: null, update_available: 0, last_checked_at: new Date().toISOString() });
      }
      return { ...result, error: (error as Error).message };
    }
  }

  private async upgradeExternalMcp(
    asset: AssetRow,
    dirtyStrategy: 'abort' | 'backup_and_overwrite' = 'abort'
  ): Promise<UpgradeResultDto> {
    const spec = JSON.parse(asset.mcp_config_json!) as CanonicalMcpSpec;
    const source = await detectExternalMcp(spec);
    const checked = asset.external_update_json && (JSON.parse(asset.external_update_json) as
      { method: string; packageName: string; latestVersion: string; updateAvailable: boolean });
    if (!source || !checked || !checked.updateAvailable || source.kind !== checked.method || source.name !== checked.packageName) {
      throw new Error('来源或可用更新已变化，请重新检查');
    }
    const latest = await inspectExternalMcp(spec, source);
    const alreadyCurrent = !latest.updateAvailable && latest.currentVersion === checked.latestVersion;
    if ((!latest.updateAvailable && !alreadyCurrent) || latest.latestVersion !== checked.latestVersion
        || this.db.getAsset(asset.id)?.mcp_config_json !== asset.mcp_config_json) {
      throw new Error('安装来源或上游版本已变更，请重新检查');
    }
    const launcher = source.kind === 'npx' || source.kind === 'uvx';
    const next = launcher ? withExternalPin(spec, source, latest.latestVersion) : spec;
    if (!alreadyCurrent) {
      if (source.kind === 'npm-global' || source.kind === 'pip') {
        await installOriginalMcpVersion(spec, source, latest.latestVersion);
        const installed = await detectExternalMcp(spec);
        if (installed?.currentVersion !== latest.latestVersion) throw new Error('原安装环境尚未检测到目标版本');
      } else {
        try {
          this.syncMcpConfig(
            asset,
            next,
            this.resolveMcpEnv(asset.id, next),
            true,
            dirtyStrategy === 'backup_and_overwrite'
          );
        } catch (error) {
          if (error instanceof McpEntryConflictError && dirtyStrategy === 'abort') {
            return {
              ok: false,
              assetId: asset.id,
              dirtyConflict: true,
              message: error.message,
            };
          }
          throw error;
        }
      }
    }
    if (this.db.getAsset(asset.id)?.mcp_config_json !== asset.mcp_config_json) {
      throw new Error('升级期间 AgentHub 配置已变化，请重新检查');
    }
    this.db.updateAsset(asset.id, {
      mcp_config_json: JSON.stringify(next), update_available: 0,
      external_update_json: JSON.stringify({ ...latest, currentVersion: latest.latestVersion, updateAvailable: false }),
      latest_remote_msg: alreadyCurrent ? '原安装环境已是检查到的版本'
        : launcher ? '启动命令已固定版本，下次重新连接时由原运行器加载' : '已使用原安装方式更新',
    });
    if (alreadyCurrent) return { ok: true, assetId: asset.id, alreadyCurrent, newVersion: latest.latestVersion, message: '原安装环境已是检查到的版本' };
    this.db.addLog({ action: 'upgrade_external_mcp', targetSummary: `${asset.slug} → ${latest.latestVersion}`, success: true });
    return { ok: true, assetId: asset.id, newVersion: latest.latestVersion,
      message: launcher ? '版本已切换，请重新连接 Agent MCP，由原运行器加载新版' : '已用原安装方式升级，请重启 MCP 连接' };
  }

  async checkDailyMcps(now = new Date()): Promise<number | null> {
    const settings = this.store.readSettings();
    const day = [now.getFullYear(), now.getMonth() + 1, now.getDate()].join('-');
    if (!settings.checkMcpDaily || settings.lastDailyMcpCheck === day) return null;
    this.store.writeSettings({ lastDailyMcpCheck: day });
    const ids = this.db.listAssets('mcp').map((asset) => asset.id);
    if (!ids.length) return 0;
    return (await this.checkUpdates(ids)).filter((result) => result.updateAvailable).length;
  }

  async checkUpdates(assetIds?: string[]): Promise<UpdateCheckResultDto[]> {
    const allAssets = this.db.listAssets();
    const targets =
      assetIds && assetIds.length > 0
        ? allAssets.filter((a) => assetIds.includes(a.id))
        : allAssets;

    const githubToken = this.vault.get('system:github_token');
    const results: UpdateCheckResultDto[] = [];

    // 限制并发度为 5，防止触发上游限流
    const concurrency = 5;
    for (let i = 0; i < targets.length; i += concurrency) {
      const batch = targets.slice(i, i + concurrency);
      const batchResults = await Promise.all(
        batch.map(async (asset): Promise<UpdateCheckResultDto> => {
          const curVer = asset.current_version_id
            ? this.db.getVersion(asset.current_version_id)
            : null;
          const currentLabel = curVer?.version_label ?? null;

          if (asset.kind === 'mcp') {
            const spec = JSON.parse(asset.mcp_config_json!) as CanonicalMcpSpec;
            if (spec.runtime === 'system_cmd' || spec.runtime === 'remote_url') return this.checkExternalMcp(asset);
          }
          if (asset.source_type === 'local' || asset.source_type === 'imported'
            || (asset.kind === 'mcp' && asset.source_type !== 'npm' && asset.source_type !== 'pypi')) {
            return {
              assetId: asset.id,
              slug: asset.slug,
              kind: asset.kind,
              currentVersion: currentLabel,
              latestVersion: currentLabel,
              latestMessage: '本地托管资产',
              updateAvailable: false,
            };
          }

          try {
            const remote = await checkRemoteLatestVersion({
              sourceType: asset.source_type,
              sourceUrl: asset.source_url,
              sourceRef: asset.source_ref,
              sourceSubpath: asset.source_subpath,
              etag: asset.remote_etag,
              githubToken,
              installedCommit: curVer?.commit_sha,
            });

            const fresh = this.db.getAsset(asset.id);
            if (!fresh || fresh.current_version_id !== asset.current_version_id || fresh.source_url !== asset.source_url
                || fresh.source_ref !== asset.source_ref || fresh.source_subpath !== asset.source_subpath) {
              throw new Error('检查期间版本或来源已变更，请重试');
            }
            const now = new Date().toISOString();
            if (!remote) {
              return {
                assetId: asset.id,
                slug: asset.slug,
                kind: asset.kind,
                currentVersion: currentLabel,
                latestVersion: currentLabel,
                latestMessage: null,
                updateAvailable: false,
              };
            }

            if (remote.notModified) {
              this.db.updateAsset(asset.id, { last_checked_at: now });
              return {
                assetId: asset.id,
                slug: asset.slug,
                kind: asset.kind,
                currentVersion: currentLabel,
                latestVersion: asset.latest_remote_ver ?? currentLabel,
                latestMessage: asset.latest_remote_msg,
                updateAvailable: asset.update_available === 1,
              };
            }

            const hasUpdate = Boolean(
              remote.versionLabel &&
                remote.versionLabel !== currentLabel &&
                (!remote.commitSha || remote.commitSha !== curVer?.commit_sha)
            );

            this.db.updateAsset(asset.id, {
              latest_remote_ver: remote.versionLabel,
              latest_remote_msg: remote.message,
              update_available: hasUpdate ? 1 : 0,
              remote_etag: remote.etag ?? asset.remote_etag,
              last_checked_at: now,
            });

            return {
              assetId: asset.id,
              slug: asset.slug,
              kind: asset.kind,
              currentVersion: currentLabel,
              latestVersion: remote.versionLabel,
              latestMessage: remote.message,
              updateAvailable: hasUpdate,
            };
          } catch (err) {
            return {
              assetId: asset.id,
              slug: asset.slug,
              kind: asset.kind,
              currentVersion: currentLabel,
              latestVersion: asset.latest_remote_ver,
              latestMessage: null,
              updateAvailable: asset.update_available === 1,
              error: (err as Error).message,
            };
          }
        })
      );
      results.push(...batchResults);
    }

    return results;
  }

  async previewUpdateDiff(assetId: string): Promise<UpdateDiffDto> {
    const asset = this.db.getAsset(assetId);
    if (!asset || !asset.source_url) throw new Error('该资产不支持远端 Diff 预览');
    if (asset.source_type !== 'github' && asset.source_type !== 'git') {
      throw new Error('仅 Git / GitHub 源支持文件 Diff 预览');
    }
    const curVer = asset.current_version_id ? this.db.getVersion(asset.current_version_id) : null;
    if (!curVer) throw new Error('未找到当前版本');

    const stagingDir = this.store.createStagingDir(`diff-${asset.slug}`);
    try {
      return await buildUpdateDiffPreview({
        assetId: asset.id,
        slug: asset.slug,
        sourceType: asset.source_type,
        sourceUrl: asset.source_url,
        sourceRef: asset.source_ref,
        sourceSubpath: asset.source_subpath,
        currentDir: this.store.resolveStoreRelPath(curVer.store_rel_path),
        fromVersion: curVer.version_label,
        toVersion: asset.latest_remote_ver ?? 'latest',
        stagingDir,
        githubToken: this.vault.get('system:github_token'),
      });
    } finally {
      this.store.removeDirSafe(stagingDir);
    }
  }

  async upgradeBatch(request: BatchUpgradeRequest, onProgress?: (progress: BatchUpgradeProgress) => void): Promise<BatchUpgradeItemResult[]> {
    if (!request || !['skill', 'mcp'].includes(request.kind) || !Array.isArray(request.targets)
      || !request.targets.length || request.targets.some((target) => !target
        || typeof target.assetId !== 'string' || !target.assetId || typeof target.version !== 'string' || !target.version)) {
      throw new Error('没有可处理的更新，请先检查上游版本');
    }
    if (this.batchUpgrading) throw new Error('已有批量更新正在进行');
    const targets = [...new Map(request.targets.map((target) => [target.assetId, target])).values()];
    const results: BatchUpgradeItemResult[] = [];
    this.batchUpgrading = true;
    const batchCacheDir =
      request.kind === 'skill' && targets.length > 1
        ? this.store.createStagingDir('batch-repo-cache')
        : null;
    const repoCloneCache: BatchRepoCloneCache | undefined = batchCacheDir
      ? { cacheRoot: batchCacheDir, repos: new Map() }
      : undefined;
    try {
      for (const target of targets) {
        await yieldTurn();
        const asset = this.db.getAsset(target.assetId);
        const item = { assetId: target.assetId, name: asset?.display_name || asset?.slug || target.assetId };
        onProgress?.({ operationId: request.operationId, processed: results.length, total: targets.length, name: item.name });
        if (!asset || asset.kind !== request.kind || asset.update_available !== 1 || asset.latest_remote_ver !== target.version) {
          results.push({ ...item, status: 'skipped', message: '可用更新已变化，请重新检查' });
          continue;
        }

        try {
          const result = await this.upgradeAsset(asset.id, 'abort', target.version, repoCloneCache);
          if (result.alreadyCurrent) {
            results.push({ ...item, status: 'skipped', version: result.newVersion, message: result.message });
          } else if (result.ok) {
            results.push({ ...item, status: 'updated', version: result.newVersion, message: result.message });
          } else if (result.dirtyConflict) {
            results.push({ ...item, status: 'skipped', message: '检测到本地修改，已保留，请在 Skill 详情中处理' });
          } else {
            results.push({ ...item, status: 'failed', message: result.message ?? '更新未完成' });
          }
        } catch (error) {
          results.push({ ...item, status: 'failed', message: (error as Error).message });
        }
      }
      onProgress?.({ operationId: request.operationId, processed: targets.length, total: targets.length, name: '' });
      return results;
    } finally {
      if (batchCacheDir) this.store.removeDirSafe(batchCacheDir);
      this.batchUpgrading = false;
    }
  }

  async upgradeAsset(
    assetId: string,
    dirtyStrategy: 'abort' | 'backup_and_overwrite' = 'abort',
    checkedVersion?: string,
    repoCloneCache?: BatchRepoCloneCache
  ): Promise<UpgradeResultDto> {
    if (this.upgradingAssets.has(assetId)) throw new Error('该资产正在更新');
    this.upgradingAssets.add(assetId);
    try {
      return await this.upgradeAssetOnce(assetId, dirtyStrategy, checkedVersion, repoCloneCache);
    } finally {
      this.upgradingAssets.delete(assetId);
    }
  }

  private async upgradeAssetOnce(
    assetId: string,
    dirtyStrategy: 'abort' | 'backup_and_overwrite',
    checkedVersion?: string,
    repoCloneCache?: BatchRepoCloneCache
  ): Promise<UpgradeResultDto> {
    const asset = this.db.getAsset(assetId);
    if (!asset) throw new Error('资产不存在');
    if (checkedVersion && (asset.update_available !== 1 || asset.latest_remote_ver !== checkedVersion)) {
      throw new Error('可用版本已变化，请重新检查');
    }
    if (asset.kind === 'mcp') {
      const spec = JSON.parse(asset.mcp_config_json!) as CanonicalMcpSpec;
      if (spec.runtime === 'system_cmd') return this.upgradeExternalMcp(asset, dirtyStrategy);
      if (spec.runtime === 'managed_node' || spec.runtime === 'managed_python') {
        return this.replaceMcpRuntime(asset, checkedVersion, dirtyStrategy);
      }
      throw new Error('该 MCP 由远程服务维护版本');
    }
    if (asset.source_type !== 'github' && asset.source_type !== 'git') {
      throw new Error(`当前来源类型 (${asset.source_type}) 请通过编辑配置升级`);
    }
    if (!asset.source_url) throw new Error('缺少远端源地址');

    const curVer = asset.current_version_id ? this.db.getVersion(asset.current_version_id) : null;
    let originalHash = '';
    let backupPath: string | null = null;

    // 1. 脏改检查
    if (curVer) {
      const curStoreDir = this.store.resolveStoreRelPath(curVer.store_rel_path);
      if (fs.existsSync(curStoreDir)) {
        const liveHash = this.store.computeDirectoryHash(curStoreDir);
        originalHash = liveHash;
        if (!this.store.matchesDirectoryHash(curStoreDir, curVer.content_hash)) {
          if (dirtyStrategy === 'abort') {
            return {
              ok: false,
              assetId: asset.id,
              dirtyConflict: true,
              previousVersion: curVer.version_label,
              message: '检测到本地修改过该 Skill 内容，请选择备份后覆盖或取消升级',
            };
          }
          backupPath = this.store.backupPath(curStoreDir, `dirty_${asset.slug}`);
        }
      }
    }

    // 2. 隔离拉取到 staging
    const stagingDir = this.store.createStagingDir(`upgrade-${asset.slug}`);
    try {
      const fetched = await fetchSourceIntoStaging({
        sourceType: asset.source_type,
        sourceUrl: asset.source_url,
        sourceRef: asset.source_ref ?? undefined,
        sourceSubpath: asset.source_subpath ?? undefined,
        stagingDir,
        repoCloneCache,
      });

      if (!findSkillMd(fetched.fetchedDir)) throw new Error('上游 Skill 缺少 SKILL.md，已保留当前版本');
      const settings = this.store.readSettings();
      const validation = await validateAndPrepareSkillDir(fetched.fetchedDir, asset.slug, {
        installDeps: settings.autoInstallSkillDeps,
      });

      const fresh = this.db.getAsset(asset.id);
      if (!fresh || fresh.current_version_id !== asset.current_version_id || fresh.source_url !== asset.source_url
          || fresh.source_ref !== asset.source_ref || fresh.source_subpath !== asset.source_subpath
          || (checkedVersion && (fresh.update_available !== 1 || fresh.latest_remote_ver !== checkedVersion))) {
        throw new Error('下载期间版本或来源已变更，请重新检查更新');
      }
      if (curVer && this.store.computeDirectoryHash(this.store.resolveStoreRelPath(curVer.store_rel_path)) !== originalHash) {
        throw new Error('下载期间本地 Skill 有新修改，请重新检查更新');
      }
      const copyBindings = this.copyBindings(asset);

      // 3. 落盘到 store/<kind>/<slug>/<new_ver>/
      const versionDirName = `${fetched.versionLabel}-${Date.now().toString(36).slice(-4)}`;
      const destStoreDir = this.store.getStoreDir(asset.kind, asset.slug, versionDirName);
      fs.mkdirSync(path.dirname(destStoreDir), { recursive: true });
      fs.cpSync(fetched.fetchedDir, destStoreDir, { recursive: true, verbatimSymlinks: true });

      const contentHash = this.store.computeDirectoryHash(destStoreDir);

      this.activateVersion(asset, destStoreDir, copyBindings);

      // 6. 更新数据库 & 清理超额历史版本
      const newVerId = uuidv4();
      const now = new Date().toISOString();
      this.db.insertVersion({
        id: newVerId,
        asset_id: asset.id,
        version_label: fetched.versionLabel,
        commit_sha: fetched.commitSha,
        store_rel_path: this.store.getStoreRelPath(asset.kind, asset.slug, versionDirName),
        content_hash: contentHash,
        installed_at: now,
      });

      this.db.updateAsset(asset.id, {
        display_name: validation.name || asset.display_name,
        description: validation.description || asset.description,
        current_version_id: newVerId,
        latest_remote_ver: fetched.versionLabel,
        update_available: 0,
        last_checked_at: now,
      });

      this.pruneOldVersions(asset.id, newVerId, settings.keepVersionHistory);

      this.db.addLog({
        action: 'upgrade',
        targetSummary: `${asset.kind} ${asset.slug}: ${curVer?.version_label ?? 'init'} -> ${fetched.versionLabel}`,
        backupPath,
        success: true,
      });

      return {
        ok: true,
        assetId: asset.id,
        previousVersion: curVer?.version_label,
        newVersion: fetched.versionLabel,
        message: '升级成功，所有已绑定 Agent 已实时同步',
      };
    } finally {
      this.store.removeDirSafe(stagingDir);
    }
  }

  private pruneOldVersions(assetId: string, keepVersionId: string, maxKeep: number): void {
    const versions = this.db.listVersions(assetId);
    if (versions.length <= maxKeep) return;
    const toDelete = versions.slice(maxKeep).filter((v) => v.id !== keepVersionId);
    for (const old of toDelete) {
      this.store.removeDirSafe(this.store.resolveStoreRelPath(old.store_rel_path));
      this.db.deleteVersion(old.id);
    }
  }

  // ==================== Doctor 健康体检与一键修复 ====================

  async runDoctor(): Promise<DoctorReportDto> {
    const [git, node, npm, python, uv] = await Promise.all([
      probeRuntimeVersion('git'),
      probeRuntimeVersion('node'),
      probeRuntimeVersion(process.platform === 'win32' ? 'npm.cmd' : 'npm'),
      probeRuntimeVersion('python3'),
      probeRuntimeVersion('uv'),
    ]);

    const issues: DoctorIssueDto[] = [];

    if (!git) {
      issues.push({
        id: 'runtime:git',
        severity: 'error',
        category: 'missing_runtime',
        title: '未检测到 Git',
        description: '从 GitHub / Git 安装和升级 Skills 需要本机安装 git',
        fixable: false,
      });
    }

    // 检查 Universal Skills 重叠提醒
    const agents = this.listAgents();
    const universalAgent = agents.find((a) => a.id === 'universal-agents');
    if (universalAgent?.manageSkills) {
      const overlapped = agents.filter((a) => a.manageSkills && a.readsUniversalSkills);
      if (overlapped.length > 0) {
        issues.push({
          id: 'universal:overlap',
          severity: 'info',
          category: 'universal_overlap',
          title: 'Universal 目录与专属目录同时启用',
          description: `${overlapped.map((o) => o.name).join('、')} 会自动读取 ~/.agents/skills，建议同一 Skill 不要同时挂载到 Universal 和它们的专属目录`,
          fixable: false,
        });
      }
    }

    // 检查全部 Skills
    for (const skill of await this.listSkillsResponsive()) {
      const layout = inspectSkillDirLayout(skill.activePath);
      if (layout.status === 'empty') {
        issues.push({
          id: `skill_md:${skill.id}`,
          severity: 'warning',
          category: 'missing_skill_md',
          title: `Skill「${skill.slug}」是空目录（无任何文件）`,
          description: `路径 ${skill.activePath} 为空目录，不含 SKILL.md 或任何文件，建议在 Skills 中心清理`,
          fixable: false,
        });
      } else if (layout.status === 'nested_skill_md') {
        const preview = layout.nestedPaths.slice(0, 2).join('、') + (layout.nestedPaths.length > 2 ? ' 等' : '');
        issues.push({
          id: `skill_md:${skill.id}`,
          severity: 'warning',
          category: 'missing_skill_md',
          title: `Skill「${skill.slug}」根目录缺少 SKILL.md（子目录中存在）`,
          description: `在子目录中发现 ${preview}，可能是未展开的源码包或整仓；多数 Agent 只识别根目录下的 SKILL.md`,
          fixable: false,
        });
      } else if (layout.status === 'missing_skill_md') {
        issues.push({
          id: `skill_md:${skill.id}`,
          severity: 'warning',
          category: 'missing_skill_md',
          title: `Skill「${skill.slug}」缺少 SKILL.md`,
          description: `路径 ${skill.activePath} 中未找到 SKILL.md，多数 Agent 将忽略该目录`,
          fixable: false,
        });
      }
      if (skill.isDirty) {
        issues.push({
          id: `dirty:${skill.id}`,
          severity: 'warning',
          category: 'dirty_skill',
          title: `Skill「${skill.slug}」存在本地手动修改`,
          description: '当前目录内容与安装快照不一致，升级前将触发保护确认',
          fixable: false,
        });
      }
      for (const b of skill.bindings) {
        if (b.status === 'broken' || b.status === 'conflict') {
          issues.push({
            id: `rebind_skill:${skill.id}:${b.agentId}`,
            severity: 'error',
            category: 'broken_symlink',
            title: `Skill「${skill.slug}」在 ${b.agentId} 的软链接失效 (${b.status})`,
            description: `目标路径 ${b.targetPath} 未正确指向 ${skill.activePath}`,
            fixable: true,
            meta: { assetId: skill.id, agentId: b.agentId },
          });
        }
      }
    }

    // 检查全部 MCP
    for (const mcp of await this.listMcpsResponsive()) {
      for (const envItem of mcp.mcpConfig.envSchema) {
        if (envItem.required && envItem.secret && !mcp.secretKeysSet.includes(envItem.key)) {
          issues.push({
            id: `secret:${mcp.id}:${envItem.key}`,
            severity: 'warning',
            category: 'missing_secret',
            title: `MCP「${mcp.slug}」缺少必填密钥 ${envItem.key}`,
            description: '请在 MCP 中心填写该环境变量密钥并保存同步',
            fixable: false,
          });
        }
      }
      for (const b of mcp.bindings) {
        if (b.status === 'broken') {
          issues.push({
            id: `rebind_mcp:${mcp.id}:${b.agentId}`,
            severity: 'error',
            category: 'config_missing',
            title: `MCP「${mcp.slug}」未出现在 ${b.agentId} 配置文件中`,
            description: `配置文件 ${b.targetPath} 中缺失该受管条目，可一键重新写入`,
            fixable: true,
            meta: { assetId: mcp.id, agentId: b.agentId },
          });
        } else if (b.status === 'dirty') {
          issues.push({
            id: `dirty_mcp:${mcp.id}:${b.agentId}`,
            severity: 'warning',
            category: 'config_missing',
            title: `MCP「${mcp.slug}」在 ${b.agentId} 侧有外部修改`,
            description: `配置文件 ${b.targetPath} 中的条目与上次同步不一致，请在 MCP 服务页面选择「以 Agent 侧配置重新接管」或「备份后覆盖升级」`,
            fixable: false,
            meta: { assetId: mcp.id, agentId: b.agentId },
          });
        }
      }
    }

    // 检查全部全局指令 (CLAUDE.md / AGENTS.md)
    for (const rule of this.listRules()) {
      for (const b of rule.bindings) {
        if (b.status === 'broken' || b.status === 'conflict' || b.status === 'dirty') {
          issues.push({
            id: `rebind_rule:${rule.id}:${b.agentId}`,
            severity: b.status === 'dirty' ? 'warning' : 'error',
            category: 'broken_rule_link',
            title: `全局指令「${rule.displayName}」在 ${b.agentId} 的链接异常 (${b.status})`,
            description: `目标路径 ${b.targetPath} 未正确同步自 ${rule.activePath}`,
            fixable: true,
            meta: { assetId: rule.id, agentId: b.agentId },
          });
        }
      }
    }

    // 按严重级别和类别封顶扣分，避免同类非致命警告把健康分扣成 0
    const categoryPenalty = new Map<string, number>();
    let hasError = false;
    for (const issue of issues) {
      if (issue.severity === 'info') continue;
      if (issue.severity === 'error') hasError = true;
      const key = `${issue.severity}:${issue.category}`;
      const step = issue.severity === 'error' ? 18 : 5;
      const cap = issue.severity === 'error' ? 54 : 15;
      categoryPenalty.set(key, Math.min(cap, (categoryPenalty.get(key) ?? 0) + step));
    }
    const penalty = Array.from(categoryPenalty.values()).reduce((acc, v) => acc + v, 0);
    const rawScore = Math.max(0, 100 - penalty);
    const score = hasError ? rawScore : Math.max(60, rawScore);

    return {
      score,
      checkedAt: new Date().toISOString(),
      runtimes: { git, node, npm, python, uv },
      issues,
    };
  }

  fixDoctorIssue(issueId: string): void {
    if (issueId.startsWith('rebind_skill:')) {
      const [, assetId, agentId] = issueId.split(':');
      this.toggleSkillBinding({
        assetId,
        agentId,
        enabled: true,
        conflictStrategy: 'backup_replace',
      });
      this.db.addLog({ action: 'repair', targetSummary: `修复 Skill 软链 ${issueId}`, success: true });
      return;
    }
    if (issueId.startsWith('rebind_mcp:')) {
      const [, assetId, agentId] = issueId.split(':');
      this.toggleMcpBinding({ assetId, agentId, enabled: true });
      this.db.addLog({ action: 'repair', targetSummary: `修复 MCP 配置 ${issueId}`, success: true });
      return;
    }
    if (issueId.startsWith('rebind_rule:')) {
      const [, assetId, agentId] = issueId.split(':');
      this.toggleRuleBinding({
        assetId,
        agentId,
        enabled: true,
        conflictStrategy: 'backup_replace',
      });
      this.db.addLog({ action: 'repair', targetSummary: `修复全局指令软链 ${issueId}`, success: true });
      return;
    }
    throw new Error(`不支持自动修复该问题: ${issueId}`);
  }

  // ==================== 设置、日志、备份与 Profile 导入导出 ====================

  getSettings(): AppSettingsDto {
    const { snapshotHistory: _history, defaultGeminiRuleSeeded: _geminiSeeded, ...base } = this.store.readSettings();
    return {
      ...base,
      githubTokenSet: this.vault.has('system:github_token'),
      backupGithubTokenSet: this.vault.has('system:backup_github_token'),
    };
  }

  updateSettings(patch: {
    onboardingCompleted?: boolean;
    autoCheckUpdatesHours?: number;
    checkMcpDaily?: boolean;
    monthlyAutoBackup?: boolean;
    keepVersionHistory?: number;
    autoInstallSkillDeps?: boolean;
    githubToken?: string | null;
    appearance?: Appearance;
  }): AppSettingsDto {
    if (patch.appearance !== undefined && !['system', 'light', 'dark'].includes(patch.appearance)) throw new Error('无效的主题设置');
    if (patch.githubToken !== undefined) {
      if (patch.githubToken && patch.githubToken.trim()) {
        this.vault.set('system:github_token', patch.githubToken.trim());
      } else {
        this.vault.delete('system:github_token');
      }
    }
    const settings = patch as typeof patch & { snapshotDirectory?: string; snapshotHistory?: string[] };
    const { githubToken: _ignored, snapshotDirectory: _directory, snapshotHistory: _history, ...rest } = settings;
    this.store.writeSettings(rest);
    return this.getSettings();
  }

  listLogs(limit = 50): OperationLogDto[] {
    return this.db.listLogs(limit).map((r) => ({
      id: r.id,
      action: r.action,
      targetSummary: r.target_summary,
      backupPath: r.backup_path,
      success: r.success === 1,
      detailJson: r.detail_json,
      createdAt: r.created_at,
    }));
  }

  deleteLogs(ids: string[]): { deleted: number } {
    return { deleted: this.db.deleteLogs(ids) };
  }

  clearLogs(): { deleted: number } {
    return { deleted: this.db.clearLogs() };
  }

  listBackups(): BackupEntryDto[] {
    return this.store.listBackups();
  }

  deleteBackups(paths: string[]): {
    deleted: number;
    freedBytes: number;
    failed: Array<{ path: string; error: string }>;
  } {
    const res = this.store.deleteBackups(paths);
    if (res.deleted > 0) {
      const freedMb = (res.freedBytes / 1024 / 1024).toFixed(2);
      this.db.addLog({
        action: 'delete_backups',
        targetSummary: `删除 ${res.deleted} 份备份快照，释放 ${freedMb} MB`,
        success: res.failed.length === 0,
        detail: res.failed.length > 0 ? { failed: res.failed } : undefined,
      });
    }
    return res;
  }

  /**
   * 每月（30 天）自动整库压缩备份：将 db.sqlite、settings.json 与 store/ 归档至自动快照目录，并自动清理超过 3 份的旧月度备份
   */
  async runMonthlyBackupIfDue(force = false): Promise<{
    ran: boolean;
    backupPath?: string;
    skippedReason?: string;
  }> {
    const settings = this.store.readSettings();
    if (!force && settings.monthlyAutoBackup === false) {
      return { ran: false, skippedReason: 'disabled' };
    }
    const intervalMs = 30 * 24 * 60 * 60 * 1000;
    if (!force && settings.lastMonthlyBackupAt) {
      const elapsed = Date.now() - Date.parse(settings.lastMonthlyBackupAt);
      if (Number.isFinite(elapsed) && elapsed < intervalMs) {
        return { ran: false, skippedReason: 'not_due' };
      }
    }

    const rawRootDir = settings.snapshotDirectory ?? this.store.paths.backups;
    fs.mkdirSync(rawRootDir, { recursive: true });
    const rootDir = fs.realpathSync(rawRootDir);
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const rand = Math.random().toString(36).slice(2, 8).padEnd(6, '0');
    const backupFolder = path.join(rootDir, `${ts}_monthly_full-${rand}`);
    fs.mkdirSync(backupFolder, { recursive: true });

    const archivePath = path.join(backupFolder, 'agenthub-monthly-backup.tar.gz');
    const entriesToPack = ['db.sqlite', 'settings.json', 'store'].filter((name) =>
      fs.existsSync(path.join(this.store.paths.root, name))
    );

    try {
      if (entriesToPack.length > 0) {
        await execFileAsync(
          'tar',
          ['-czf', archivePath, '--exclude=.DS_Store', '-C', this.store.paths.root, ...entriesToPack],
          { timeout: 180_000 }
        );
      }
      const manifest = {
        type: 'monthly_full',
        createdAt: new Date().toISOString(),
        skillsCount: this.db.listAssets('skill').length,
        mcpsCount: this.db.listAssets('mcp').length,
        rulesCount: this.db.listAssets('rule').length,
        archive: path.basename(archivePath),
        archiveBytes: fs.existsSync(archivePath) ? fs.statSync(archivePath).size : 0,
      };
      fs.writeFileSync(path.join(backupFolder, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
    } catch (error) {
      fs.rmSync(backupFolder, { recursive: true, force: true });
      throw error;
    }

    // 仅保留最近 3 份月度整库备份，防止长期占用过多磁盘
    try {
      const monthlyDirs = fs
        .readdirSync(rootDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && /^\d{4}-\d{2}-\d{2}T.*_monthly_full-[A-Za-z0-9]{6}$/.test(e.name))
        .map((e) => e.name)
        .sort((a, b) => b.localeCompare(a));
      for (const stale of monthlyDirs.slice(3)) {
        fs.rmSync(path.join(rootDir, stale), { recursive: true, force: true });
      }
    } catch {
      // ignore pruning error
    }

    const now = new Date().toISOString();
    this.store.writeSettings({ lastMonthlyBackupAt: now });
    this.db.addLog({
      action: 'monthly_backup',
      targetSummary: `月度整库备份完成（${path.basename(backupFolder)}）`,
      backupPath: backupFolder,
      success: true,
    });

    return { ran: true, backupPath: backupFolder };
  }

  setBackupRepository(repo: ProfileRepository & { token?: string | null }): AppSettingsDto {
    const normalized = normalizeRepository(repo);
    const previous = this.store.readSettings().backupRepository;
    const token = repo.token?.trim();
    if (token && !/^https:\/\/github\.com\//i.test(normalized.url)) {
      throw new Error('GitHub 访问令牌用于 GitHub HTTPS 仓库。SSH 或其他仓库请使用本机 Git 凭据。');
    }
    if (token) this.vault.set('system:backup_github_token', token);
    else if (repo.token === null || previous?.url !== normalized.url) this.vault.delete('system:backup_github_token');
    this.store.writeSettings({ backupRepository: normalized });
    return this.getSettings();
  }

  private backupGithubToken(repo: ProfileRepository): string | null {
    return this.store.readSettings().backupRepository?.url === normalizeRepository(repo).url
      ? this.vault.get('system:backup_github_token') : null;
  }

  async testBackupRepository(repo: ProfileRepository): Promise<void> {
    const stage = fs.mkdtempSync(path.join(this.store.paths.staging, 'profile-connect-'));
    try {
      await verifyRepository(stage, repo, this.backupGithubToken(repo));
    } finally {
      await fs.promises.rm(stage, { recursive: true, force: true });
    }
  }

  private async runSnapshot<T>(work: () => Promise<T>): Promise<T> {
    if (this.snapshotOperation) throw new Error('已有备份或恢复任务正在运行');
    this.snapshotOperation = true;
    try {
      return await work();
    } finally {
      this.snapshotOperation = false;
    }
  }

  private snapshotPath(file: string | null): string | undefined {
    if (!file) return undefined;
    const relative = path.relative(this.env.homeDir, file);
    if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return undefined;
    return relative.split(path.sep).join('/');
  }

  private restoreAgentPath(relative?: string): string | null {
    if (!relative) return null;
    if (relative.split('/').some((part) => !part || part === '.' || part === '..' || /[\\:\0]/.test(part))) {
      throw new Error('Agent 路径需要在本机用户目录下');
    }
    return path.join(this.env.homeDir, relative);
  }

  private collectSnapshot(): SnapshotManifest {
    const bindings = new Map<string, AgentBindingRow[]>();
    for (const entry of this.db.listAllBindings()) {
      if (entry.scope !== 'global') continue;
      const group = bindings.get(entry.asset_id) ?? [];
      group.push(entry);
      bindings.set(entry.asset_id, group);
    }
    const agentRows = this.db.listAgents();
    const agentMap = new Map(agentRows.map((a) => [a.id, a]));
    const assets: SnapshotAsset[] = [];
    const agents = new Set<string>();
    for (const row of this.db.listAssets()) {
      const version = row.current_version_id && this.db.getVersion(row.current_version_id);
      if (!version) throw new Error(`资产 ${row.slug} 缺少当前版本，无法完整备份`);
      const describeVersion = (v: AssetVersionRow): SnapshotStoredVersion => ({
        location: v.store_rel_path.split(path.sep).join('/'), label: v.version_label, commit: v.commit_sha,
        installedAt: v.installed_at,
      });
      const item: SnapshotAsset = {
        stored: { current: describeVersion(version), history: this.db.listVersions(row.id).filter((v) => v.id !== version.id).map(describeVersion) },
        kind: row.kind, slug: row.slug, displayName: row.display_name, description: row.description ?? '',
        sourceType: row.source_type,
        sourceUrl: row.kind === 'skill' && ['local', 'imported'].includes(row.source_type) ? null : row.source_url,
        sourceRef: row.source_ref, sourceSubpath: row.source_subpath, version: version.version_label, commit: version.commit_sha,
        bindings: (bindings.get(row.id) ?? []).filter((b) => this.canSync(b, row.kind)).map((b) => {
          agents.add(b.agent_id);
          const binding: SnapshotBinding = { agentId: b.agent_id };
          if (row.kind === 'skill') binding.directoryName = path.basename(b.target_path);
          if (row.kind === 'mcp') {
            const agent = agentMap.get(b.agent_id);
            const target = agent && this.getMcpPatchTarget(this.mapAgentRowToDto(agent, [], new Map()));
            const value = target && this.mcpPatcher.readEntry({ ...target, configPath: b.target_path }, row.source_subpath ?? row.slug);
            if (target && value) binding.mcpEntry = { adapter: target.adapter, value };
          }
          return binding;
        }),
      };
      if (row.kind === 'mcp') {
        const spec = JSON.parse(row.mcp_config_json!) as CanonicalMcpSpec;
        const secrets: Record<string, string> = Object.create(null);
        for (const ref of this.db.listSecretRefs(row.id)) {
          if (!ref.is_set) continue;
          const value = this.vault.get(ref.keychain_account);
          if (value === null) throw new Error(`MCP ${row.slug} 的密钥无法解密，请重新保存密钥后再备份`);
          secrets[ref.env_key] = value;
        }
        const managed = spec.runtime === 'managed_node' || spec.runtime === 'managed_python';
        item.mcp = { spec, secrets, ...(managed ? { managedVersion: version.version_label } : {}) };
      } else {
        const storeDirectory = fs.realpathSync(this.store.resolveStoreRelPath(version.store_rel_path));
        const root = fs.realpathSync(path.join(this.store.paths.root, 'store'));
        if (!storeDirectory.startsWith(root + path.sep)) throw new Error(`版本目录超出托管仓库：${row.slug}`);
        const name = row.kind === 'skill' ? 'SKILL.md' : 'RULE.md';
        if (row.kind === 'skill' ? !findSkillMd(storeDirectory) : !fs.existsSync(path.join(storeDirectory, name))) {
          throw new Error(`资产 ${row.slug} 缺少 ${name}`);
        }
      }
      assets.push(item);
    }
    const savedAgents: SnapshotAgent[] = agentRows.filter((a) => agents.has(a.id)).map((a) => ({
      id: a.id, linkMode: a.link_mode,
      skillsPath: this.snapshotPath(a.skills_path_override),
      mcpPath: this.snapshotPath(a.mcp_path_override),
      rulesPath: this.snapshotPath(a.rules_path_override),
      ...(a.is_builtin ? {} : { custom: { name: a.name, ...JSON.parse(a.custom_spec_json ?? '{}') } }),
    }));
    return {
      format: 1, createdAt: new Date().toISOString(), originHome: this.env.homeDir, originPlatform: this.env.platform,
      library: { architecture: process.arch }, assets, agents: savedAgents,
    };
  }

  private snapshotRevision(): string {
    return JSON.stringify([
      this.db.listAssets().map((asset) => [asset.id, asset.updated_at]),
      this.db.listAllBindings().map((binding) => [binding.id, binding.updated_at]),
    ]);
  }

  async backupProfile(password: string, destination: { file: string } | { repo: ProfileRepository; plaintextSkills?: boolean }): Promise<{ commit?: string; plaintextFiles?: number }> {
    return this.runSnapshot(async () => {
      const stage = fs.mkdtempSync(path.join(this.store.paths.staging, 'profile-backup-'));
      try {
        const revision = this.snapshotRevision();
        const manifest = this.collectSnapshot();
        const database = path.join(stage, 'database');
        await fs.promises.mkdir(database, { mode: 0o700 });
        await fs.promises.copyFile(this.store.paths.dbPath, path.join(database, 'db.sqlite'));
        if (fs.existsSync(this.store.paths.settingsPath)) {
          await fs.promises.copyFile(this.store.paths.settingsPath, path.join(database, 'settings.json'));
        }
        const file = path.join(stage, 'backup.agenthub');
        const publicSkills = 'repo' in destination && destination.plaintextSkills ? path.join(stage, 'public-skills') : undefined;
        const plaintextFiles = await writeSnapshot(file, password, manifest, new Map([
          ['library/store', path.join(this.store.paths.root, 'store')],
          ['library/database', database],
        ]), publicSkills);
        if (revision !== this.snapshotRevision()) throw new Error('备份期间配置已变化，请重新备份');
        if ('file' in destination) {
          const temp = path.join(path.dirname(destination.file), `.agenthub-${uuidv4()}.tmp`);
          try {
            await fs.promises.copyFile(file, temp, fs.constants.COPYFILE_EXCL);
            await fs.promises.rename(temp, destination.file);
          } finally {
            await fs.promises.rm(temp, { force: true });
          }
          return {};
        }
        const working = path.join(stage, 'git');
        await fs.promises.mkdir(working);
        return {
          commit: await publishSnapshot(working, file, destination.repo, this.backupGithubToken(destination.repo),
            plaintextFiles ? publicSkills : undefined),
          plaintextFiles,
        };
      } finally {
        await fs.promises.rm(stage, { recursive: true, force: true });
      }
    });
  }

  discardPreparedSnapshot(id?: string): void {
    const current = this.preparedSnapshot;
    if (!current || (id && id !== current.id)) return;
    this.preparedSnapshot = undefined;
    clearTimeout(current.expires);
    this.store.removeDirSafe(current.stage);
  }

  async previewProfile(password: string, source: { file: string } | { repo: ProfileRepository }): Promise<SnapshotPreview> {
    return this.runSnapshot(async () => {
      this.discardPreparedSnapshot();
      const stage = fs.mkdtempSync(path.join(this.store.paths.staging, 'profile-restore-'));
      try {
        let file: string;
        if ('file' in source) file = source.file;
        else {
          file = path.join(stage, 'backup.agenthub');
          const working = path.join(stage, 'git');
          await fs.promises.mkdir(working);
          await downloadSnapshot(working, file, source.repo, this.backupGithubToken(source.repo), path.join(stage, 'public-skills'));
          await fs.promises.rm(working, { recursive: true, force: true });
        }
        const manifest = await unpackSnapshot(file, password, stage, 'repo' in source ? path.join(stage, 'public-skills') : undefined);
        const id = uuidv4();
        const expires = setTimeout(() => this.discardPreparedSnapshot(id), 15 * 60_000);
        expires.unref();
        this.preparedSnapshot = { id, stage, manifest, expires };
        return {
          id, createdAt: manifest.createdAt,
          skills: manifest.assets.filter((a) => a.kind === 'skill').length,
          mcps: manifest.assets.filter((a) => a.kind === 'mcp').length,
          rules: manifest.assets.filter((a) => a.kind === 'rule').length,
          agents: manifest.agents.map((a) => a.custom?.name ?? getBuiltinAgentById(a.id)?.name ?? a.id),
          fullLibrary: Boolean(manifest.library),
        };
      } catch (error) {
        await fs.promises.rm(stage, { recursive: true, force: true });
        throw error;
      }
    });
  }

  private restorePortableAsset(item: SnapshotAsset, directory: string): string {
    const label = 'snapshot-' + uuidv4();
    const store = this.store.getStoreDir(item.kind, item.slug, label);
    const active = this.store.getActivePath(item.kind, item.slug);
    const id = uuidv4();
    const version = uuidv4();
    if (this.store.existsLstat(active)) throw new Error('目标已有未登记的托管文件');
    fs.mkdirSync(path.dirname(store), { recursive: true });
    fs.renameSync(directory, store);
    try {
      const rule = path.join(store, 'RULE.md');
      if (item.kind === 'rule') this.linker.atomicSwitchActiveFile(active, rule);
      else this.linker.atomicSwitchActive(active, store);
      this.db.batchWrites(() => {
        this.db.insertAsset({
          id, kind: item.kind, slug: item.slug, display_name: item.displayName, description: item.description,
          source_type: item.sourceType, source_url: item.sourceUrl, source_ref: item.sourceRef,
          source_subpath: item.sourceSubpath, current_version_id: version,
          latest_remote_ver: null, latest_remote_msg: null, update_available: 0, remote_etag: null,
          last_checked_at: null, mcp_config_json: null,
        });
        this.db.insertVersion({
          id: version, asset_id: id, version_label: item.version, commit_sha: item.commit,
          store_rel_path: this.store.getStoreRelPath(item.kind, item.slug, label),
          content_hash: item.kind === 'rule' ? this.store.computeFileHash(rule) : this.store.computeDirectoryHash(store),
          installed_at: item.stored?.current.installedAt ?? new Date().toISOString(),
        });
      });
    } catch (error) {
      fs.rmSync(active, { force: true });
      this.store.removeDirSafe(store);
      if (this.db.getAsset(id)) this.db.deleteAsset(id);
      throw error;
    }
    return id;
  }

  private async restoreSnapshotAsset(item: SnapshotAsset, directory: string, installDeps: boolean, sameRuntime: boolean): Promise<string> {
    if (item.kind === 'mcp') {
      const { spec, secrets, managedVersion } = item.mcp!;
      const source = item.sourceType === 'imported' ? 'local' : item.sourceType;
      const managed = managedVersion && (source === 'npm' || source === 'pypi');
      const next: CanonicalMcpSpec = managed ? {
        ...spec, runtime: 'system_cmd', command: source === 'npm' ? 'npx' : 'uvx',
        args: [`${item.sourceUrl}@${managedVersion}`, ...(spec.args ?? []).slice(source === 'npm' ? 1 : 0)],
      } : spec;
      const cachedNode = managed && source === 'npm' && sameRuntime && this.hasRestorableNode(directory, item)
        ? directory : undefined;
      const mcp = await this.installMcp({
        slug: item.slug, displayName: item.displayName, description: item.description,
        sourceType: !managed && (source === 'npm' || source === 'pypi') ? 'local' : source,
        sourceUrl: item.sourceUrl ?? undefined, mcpConfig: next, secrets,
      }, undefined, spec.slug, cachedNode);
      if (!managed && source !== item.sourceType) this.db.updateAsset(mcp.id, { source_type: item.sourceType });
      else if (!managed && (source === 'npm' || source === 'pypi')) this.db.updateAsset(mcp.id, { source_type: source });
      return mcp.id;
    }
    if (item.kind === 'skill') {
      if (!findSkillMd(directory)) throw new Error('备份缺少 SKILL.md 文件');
      await validateAndPrepareSkillDir(directory, item.slug, { installDeps });
    }
    else if (!fs.statSync(path.join(directory, 'RULE.md')).isFile()) throw new Error('备份缺少 RULE.md 文件');
    if (installDeps && this.db.getAssetBySlug(item.kind, item.slug)) throw new Error('安装期间已创建同名资产');
    return this.restorePortableAsset(item, directory);
  }

  private hasRestorableNode(directory: string, item: SnapshotAsset, version = item.version): boolean {
    const name = item.sourceUrl;
    if (!name || !/^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/i.test(name)) return false;
    try {
      const pkg = path.join(directory, 'node_modules', name, 'package.json');
      return fs.lstatSync(path.join(directory, 'launch.cjs')).isFile()
        && fs.lstatSync(path.join(directory, 'runtime.json')).isFile()
        && JSON.parse(fs.readFileSync(pkg, 'utf8')).version === version;
    } catch {
      return false;
    }
  }

  private restoredVersionHistory(
    item: SnapshotAsset, id: string, stage: string, sameRuntime: boolean, issues: string[]
  ): void {
    if (!item.stored?.history.length) return;
    const existing = this.db.listVersions(id);
    const current = this.db.getAsset(id)?.current_version_id;
    const history = item.stored.history.filter((v) => !existing.some((e) =>
      e.version_label === v.label && e.commit_sha === v.commit && e.installed_at === v.installedAt
    ));
    this.db.batchWrites(() => {
      for (const saved of history) {
        const extracted = path.join(stage, 'assets', 'library', 'store', saved.location);
        if (item.kind === 'mcp' && (!sameRuntime || item.sourceType !== 'npm' || !this.hasRestorableNode(extracted, item, saved.label))) continue;
        const label = 'snapshot-history-' + uuidv4();
        const store = this.store.getStoreDir(item.kind, item.slug, label);
        try {
          if (!fs.lstatSync(extracted).isDirectory()) throw new Error('版本路径不是目录');
          fs.renameSync(extracted, store);
          const version = uuidv4();
          const hash = item.kind === 'rule' ? this.store.computeFileHash(path.join(store, 'RULE.md'))
            : item.kind === 'skill' ? this.store.computeDirectoryHash(store) : '';
          this.db.insertVersion({
            id: version, asset_id: id, version_label: saved.label, commit_sha: saved.commit,
            store_rel_path: this.store.getStoreRelPath(item.kind, item.slug, label),
            content_hash: hash, installed_at: saved.installedAt,
          });
        } catch (error) {
          this.store.removeDirSafe(store);
          issues.push(`${item.slug} ${saved.label}：${(error as Error).message}`);
        }
      }
      if (current) this.db.updateAsset(id, { current_version_id: current });
    });
  }

  private async updateSnapshotAsset(asset: AssetRow, item: SnapshotAsset, directory: string, installDeps: boolean): Promise<void> {
    const current = asset.current_version_id && this.db.getVersion(asset.current_version_id);
    if (!current) throw new Error('本机资产缺少当前版本');
    if (item.kind === 'mcp') {
      const { spec, secrets, managedVersion } = item.mcp!;
      let old = JSON.parse(asset.mcp_config_json!) as CanonicalMcpSpec;
      const managed = old.runtime === 'managed_node' || old.runtime === 'managed_python';
      if (spec.slug !== old.slug || managed !== Boolean(managedVersion)
          || (managed && (item.sourceType !== asset.source_type || item.sourceUrl !== asset.source_url))) {
        throw new Error('同名 MCP 使用不同的配置键或安装来源，现有配置已保留');
      }
      const originalSecretValues = this.resolveMcpEnv(asset.id, old);
      const replacementArgs = managed && asset.source_type === 'npm' ? [old.args![0], ...(spec.args ?? []).slice(1)] : spec.args;
      for (const binding of this.db.listBindingsByAsset(asset.id)) {
        const agent = this.getAgentStatus(binding.agent_id);
        const target = agent?.manageMcp && this.getMcpPatchTarget(agent);
        if (target) this.checkMcpEntry({ ...target, configPath: binding.target_path }, old.slug, binding);
      }
      if (managedVersion && managedVersion !== current.version_label) {
        await this.replaceMcpRuntime(asset, managedVersion);
        asset = this.db.getAsset(asset.id)!;
        old = JSON.parse(asset.mcp_config_json!) as CanonicalMcpSpec;
      }
      const next = managed ? { ...spec, command: old.command, runtime: old.runtime, args: replacementArgs } : spec;
      // Keep previous secret values available to restore when syncing the Agent configuration fails.
      this.syncMcpConfig(asset, next, { ...next.plainEnv, ...secrets });
      for (const reference of this.db.listSecretRefs(asset.id)) {
        if (!Object.hasOwn(secrets, reference.env_key)) {
          this.vault.delete(reference.keychain_account);
          this.db.deleteSecretRef(asset.id, reference.env_key);
        }
      }
      for (const [envKey, value] of Object.entries(secrets)) {
        if (originalSecretValues[envKey] === value && this.vault.has(`mcp:${asset.id}:${envKey}`)) continue;
        const account = `mcp:${asset.id}:${envKey}`;
        this.vault.set(account, value);
        this.db.upsertSecretRef(asset.id, envKey, account, true);
      }
      this.db.updateAsset(asset.id, {
        display_name: item.displayName, description: item.description, mcp_config_json: JSON.stringify(next),
        ...(managed ? {} : { source_type: item.sourceType, source_url: item.sourceUrl }),
      });
      return;
    }

    const isRule = item.kind === 'rule';
    const location = (dir: string) => isRule ? path.join(dir, 'RULE.md') : dir;
    const hash = (value: string) => isRule ? this.store.computeFileHash(value) : this.store.computeDirectoryHash(value);
    const currentLoc = location(this.store.resolveStoreRelPath(current.store_rel_path));
    const oldHash = hash(currentLoc);
    const isModified = isRule
      ? oldHash !== current.content_hash
      : !this.store.matchesDirectoryHash(currentLoc, current.content_hash);
    if (isModified) throw new Error('本机版本存在手动修改，已保留');
    if (!isRule && !findSkillMd(directory)) throw new Error('备份缺少 SKILL.md 文件');
    const sourceFields = {
      source_type: item.sourceType, source_url: item.sourceUrl, source_ref: item.sourceRef, source_subpath: item.sourceSubpath,
    };
    if (oldHash === hash(location(directory)) && current.commit_sha === item.commit && current.version_label === item.version) {
      this.db.updateAsset(asset.id, { ...sourceFields, display_name: item.displayName, description: item.description });
      return;
    }
    if (!isRule && installDeps) await validateAndPrepareSkillDir(directory, item.slug, { installDeps: true });
    const fresh = this.db.getAsset(asset.id);
    if (fresh?.current_version_id !== current.id || fresh.updated_at !== asset.updated_at
        || oldHash !== hash(location(this.store.resolveStoreRelPath(current.store_rel_path)))) {
      throw new Error('恢复期间本机版本已变更');
    }
    const copies = this.copyBindings(asset);
    const label = 'snapshot-' + uuidv4();
    const store = this.store.getStoreDir(item.kind, item.slug, label);
    fs.renameSync(directory, store);
    try {
      this.activateVersion(asset, location(store), copies);
    } catch (error) {
      this.store.removeDirSafe(store);
      throw error;
    }
    const version = uuidv4();
    this.db.batchWrites(() => {
      this.db.insertVersion({
        id: version, asset_id: asset.id, version_label: item.version, commit_sha: item.commit,
        store_rel_path: this.store.getStoreRelPath(item.kind, item.slug, label),
        content_hash: hash(location(store)), installed_at: new Date().toISOString(),
      });
      this.db.updateAsset(asset.id, {
        ...sourceFields, display_name: item.displayName, description: item.description,
        current_version_id: version, update_available: 0, latest_remote_ver: null, remote_etag: null,
      });
    });
  }

  private enableSnapshotBindings(manifest: SnapshotManifest, issues: string[]): Set<string> {
    const kindByAgent = new Map<string, Set<AssetKind>>();
    for (const asset of manifest.assets) {
      for (const b of asset.bindings) {
        const kinds = kindByAgent.get(b.agentId) ?? new Set();
        kinds.add(asset.kind);
        kindByAgent.set(b.agentId, kinds);
      }
    }
    const authorized = new Set<string>();
    for (const saved of manifest.agents) {
      try {
        let agent = this.getAgentStatus(saved.id);
        const kinds = kindByAgent.get(saved.id);
        if (!kinds) continue;
        const paths = {
          skillsPathOverride: this.restoreAgentPath(saved.skillsPath),
          mcpPathOverride: this.restoreAgentPath(saved.mcpPath),
          rulesPathOverride: this.restoreAgentPath(saved.rulesPath),
        };
        if (!agent && saved.custom && saved.id.startsWith('custom-')) {
          const { name, description, mcpFormat, mcpRootKey, mcpSchemaAdapter } = saved.custom;
          this.db.insertCustomAgent({ id: saved.id, name,
            ...paths, customSpecJson: JSON.stringify({ description, mcpFormat, mcpRootKey, mcpSchemaAdapter }),
          });
          agent = this.getAgentStatus(saved.id);
        }
        if (!agent) throw new Error('新设备无法识别该 Agent');
        this.updateAgentControl({
          agentId: saved.id,
          manageSkills: agent.manageSkills || kinds.has('skill'),
          manageMcp: agent.manageMcp || kinds.has('mcp'),
          manageRules: agent.manageRules || kinds.has('rule'),
          ...(agent.boundSkillsCount === 0 && !agent.skillsPathOverride && paths.skillsPathOverride
            ? { skillsPathOverride: paths.skillsPathOverride } : {}),
          ...(agent.boundMcpsCount === 0 && !agent.mcpPathOverride && paths.mcpPathOverride
            ? { mcpPathOverride: paths.mcpPathOverride } : {}),
          ...(agent.boundRulesCount === 0 && !agent.rulesPathOverride && paths.rulesPathOverride
            ? { rulesPathOverride: paths.rulesPathOverride } : {}),
          linkMode: agent.boundSkillsCount || agent.boundRulesCount ? agent.linkMode : saved.linkMode,
        });
        authorized.add(saved.id);
      } catch (error) {
        issues.push(`${saved.id}：${(error as Error).message}`);
      }
    }
    return authorized;
  }

  private rebaseSnapshotEntries(manifest: SnapshotManifest): void {
    const origin = manifest.originHome;
    if (!origin || manifest.originPlatform !== this.env.platform || !path.isAbsolute(origin)) return;
    const rebase = (value: string): string => value.startsWith(origin + path.sep)
      ? path.join(this.env.homeDir, path.relative(origin, value)) : value;
    // Preserve the Agent-specific payload and rebase only known runtime path fields.
    const rebaseEntry = (entry: Record<string, unknown>) => {
      for (const key of ['cwd', 'path', 'command', 'cmd', 'args']) {
        const value = entry[key];
        if (typeof value === 'string') entry[key] = rebase(value);
        else if (Array.isArray(value)) entry[key] = value.map((part) => typeof part === 'string' ? rebase(part) : part);
        else if (key === 'command' && value && typeof value === 'object') rebaseEntry(value as Record<string, unknown>);
      }
    };
    for (const item of manifest.assets) {
      if (item.mcp?.spec.command) item.mcp.spec.command = rebase(item.mcp.spec.command);
      if (item.mcp?.spec.args) item.mcp.spec.args = item.mcp.spec.args.map(rebase);
      for (const binding of item.bindings) if (binding.mcpEntry) rebaseEntry(binding.mcpEntry.value);
    }
  }

  async restoreProfile(id: string, bind: boolean, installDeps: boolean, updateExisting = false): Promise<SnapshotRestoreResult> {
    return this.runSnapshot(async () => {
      const prepared = this.preparedSnapshot;
      if (!prepared || prepared.id !== id) throw new Error('备份预览已过期，请重新读取');
      clearTimeout(prepared.expires);
      this.preparedSnapshot = undefined;
      const { manifest, stage } = prepared;
      const result: SnapshotRestoreResult = { restored: 0, skipped: 0, bindings: 0, issues: [] };
      try {
        this.rebaseSnapshotEntries(manifest);
        const sameRuntime = manifest.originPlatform === this.env.platform && manifest.library?.architecture === process.arch;
        const authorized = bind ? this.enableSnapshotBindings(manifest, result.issues) : new Set<string>();
        for (const item of manifest.assets) {
          await yieldTurn();
          const directory = item.stored
            ? path.join(stage, 'assets', 'library', 'store', item.stored.current.location)
            : path.join(stage, 'assets', archiveName(item));
          let assetId: string;
          try {
            if (item.kind !== 'mcp' && !fs.lstatSync(directory).isDirectory()) throw new Error('资产版本路径不是目录');
            const existing = this.db.getAssetBySlug(item.kind, item.slug);
            if (existing) {
              const current = item.kind === 'rule' && (item.slug === 'claude-md' || item.slug === 'agents-md' || item.slug === 'gemini-md')
                ? this.getRule(existing.id) : null;
              const title = item.slug === 'claude-md' ? 'CLAUDE.md' : item.slug === 'gemini-md' ? 'GEMINI.md' : 'AGENTS.md';
              if (current?.versionsCount === 1 && !current.bindings.length
                  && current.content.startsWith(`# Global ${title}\n\n> 由 AgentHub`)) {
                this.saveRuleContent({ assetId: existing.id, content: fs.readFileSync(path.join(directory, 'RULE.md'), 'utf8'),
                  displayName: item.displayName, description: item.description, versionNote: '从备份恢复',
                });
                assetId = existing.id;
              } else if (updateExisting) {
                await this.updateSnapshotAsset(existing, item, directory, installDeps);
                assetId = existing.id;
              } else {
                result.skipped++;
                continue;
              }
            } else assetId = await this.restoreSnapshotAsset(item, directory, installDeps, sameRuntime);
            this.restoredVersionHistory(item, assetId, stage, sameRuntime, result.issues);
            result.restored++;
          } catch (error) {
            result.issues.push(`${item.slug}：${(error as Error).message}`);
            continue;
          }
          for (const binding of item.bindings) {
            if (!authorized.has(binding.agentId)) continue;
            try {
              const options = { assetId, agentId: binding.agentId, enabled: true };
              const restored = this.db.batchWrites(() => item.kind === 'skill'
                ? this.toggleSkillBinding(options, binding.directoryName)
                : item.kind === 'rule' ? this.toggleRuleBinding(options) : this.toggleMcpBinding(options, binding.mcpEntry));
              if (!restored.ok) throw new Error(restored.conflict?.reason ?? '绑定失败');
              result.bindings++;
            } catch (error) {
              result.issues.push(`${item.slug} → ${binding.agentId}：${(error as Error).message}`);
            }
          }
        }
        this.db.addLog({ action: 'restore_profile', targetSummary: `恢复 ${result.restored} 项，挂载 ${result.bindings} 项`,
          success: result.issues.length === 0,
        });
        return result;
      } finally {
        await fs.promises.rm(stage, { recursive: true, force: true });
      }
    });
  }

  exportProfileLockfile(): ProfileLockfile {
    const exportSource = (url: string | null): string | null => {
      if (!url) return null;
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
        try {
          const parsed = new URL(url);
          if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
        } catch {
          return null;
        }
      }
      return url;
    };
    const managedAgents = this.listAgents()
      .filter((a) => a.manageSkills || a.manageMcp || a.manageRules)
      .map((a) => ({
        id: a.id,
        name: a.name,
        manageSkills: a.manageSkills,
        manageMcp: a.manageMcp,
        manageRules: a.manageRules,
        linkMode: a.linkMode,
      }));

    const skills = this.listSkills().map((s) => ({
      slug: s.slug,
      sourceType: s.sourceType,
      sourceUrl: exportSource(s.sourceUrl),
      sourceRef: s.sourceRef,
      sourceSubpath: s.sourceSubpath,
      versionLabel: s.currentVersion?.versionLabel ?? null,
      boundAgentIds: s.bindings.map((b) => b.agentId),
    }));

    const mcps = this.listMcps().map((m) => ({
      slug: m.slug,
      displayName: m.displayName,
      description: m.description,
      sourceType: m.sourceType,
      sourceUrl: exportSource(m.sourceUrl),
      mcpConfig: {
        slug: m.slug,
        transport: m.mcpConfig.transport,
        runtime: m.mcpConfig.runtime,
        envSchema: m.mcpConfig.envSchema.map(({ key, required, secret }) => ({ key, required, secret })),
      },
      boundAgentIds: m.bindings.map((b) => b.agentId),
    }));

    const rules = this.listRules().map((r) => ({
      slug: r.slug,
      displayName: r.displayName,
      description: r.description,
      versionLabel: r.currentVersion?.versionLabel ?? null,
      boundAgentIds: r.bindings.map((b) => b.agentId),
    }));

    return {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      managedAgents,
      skills,
      mcps,
      rules,
    };
  }
}
