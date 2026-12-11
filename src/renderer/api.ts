import type { PageRequest, PageResult } from '../shared/pagination';
import type {
  AdoptDecision,
  AdoptResultDto,
  AgentStatusDto,
  AppSettingsDto,
  Appearance,
  ApplySkillAlignmentItem,
  ApplySkillAlignmentResultDto,
  AssetVersionDto,
  AssetKind,
  RestoreAgentResult,
  BackupEntryDto,
  BatchUpgradeItemResult,
  BatchUpgradeProgress,
  BatchUpgradeRequest,
  BindingResultDto,
  CanonicalMcpSpec,
  CreateRuleRequest,
  CustomAgentInput,
  DiscoveredAssetDto,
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
  McpHealthResultDto,
  McpItemDto,
  MergeDuplicateSkillPlan,
  MergeDuplicateSkillsResult,
  OperationLogDto,
  ProjectApplyChoice, ProjectChangeDto, ProjectEditorDto, ProjectFileDto, ProjectLinkDto, ProjectPreviewDto,
  ProjectSource, ProjectWorkspaceDto,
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
  SnapshotPreview,
  SnapshotRestoreResult,
  UpdateCheckResultDto,
  UpdateDiffDto,
  UpgradeResultDto,
} from '../shared/types';

export interface SnapshotRequest {
  mode: 'git' | 'file';
  password: string;
  plaintextSkills?: boolean;
  repository?: { url: string; branch: string };
}

export interface AgentHubBridge {
  detectLocalAgents(): Promise<AgentStatusDto[]>;
  listAgents(): Promise<AgentStatusDto[]>;
  restoreAgentControl(agentId: string, kind: AssetKind): Promise<RestoreAgentResult>;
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
  }): Promise<AgentStatusDto>;
  addCustomAgent(input: CustomAgentInput): Promise<AgentStatusDto>;
  deleteCustomAgent(agentId: string, cleanup?: boolean): Promise<void>;
  scanUnmanagedAssets(agentIds?: string[]): Promise<DiscoveredAssetDto[]>;
  adoptDiscoveredAssets(decisions: AdoptDecision[]): Promise<AdoptResultDto>;

  searchGitHubSkills(req: GitHubSkillSearchRequest): Promise<GitHubSkillSearchResponse>;
  discoverGitHubRepoSkills(req: {
    owner: string;
    repo: string;
    branch?: string;
  }): Promise<GitHubDiscoveredSkillDto[]>;
  previewGitHubSkillMarkdown(req: {
    owner: string;
    repo: string;
    branch: string;
    subpath: string;
    skillMdPath?: string;
  }): Promise<GitHubSkillPreviewDto>;
  discoverSkillAlignmentHints(): Promise<SkillAlignmentHintsDto>;
  previewGitHubSkillAlignment(
    req: SkillAlignmentPreviewRequest
  ): Promise<SkillAlignmentPreviewDto>;
  applyGitHubSkillAlignment(
    items: ApplySkillAlignmentItem[]
  ): Promise<ApplySkillAlignmentResultDto>;
  scanDuplicateSkills(): Promise<ScanDuplicateSkillsResponse>;
  mergeDuplicateSkills(plans: MergeDuplicateSkillPlan[]): Promise<MergeDuplicateSkillsResult>;
  setSkillSource(req: SkillSourceRequest): Promise<SkillItemDto>;
  listSkills(): Promise<SkillItemDto[]>;
  readSkillMarkdown(assetId: string): Promise<{ content: string; filePath: string | null }>;
  installSkill(req: InstallSkillRequest): Promise<SkillItemDto>;
  toggleSkillBinding(params: {
    assetId: string;
    agentId: string;
    enabled: boolean;
    conflictStrategy?: 'backup_replace' | 'abort';
  }): Promise<BindingResultDto>;
  distributeSkills(request: SkillDistributionRequest): Promise<SkillDistributionResult>;
  onSkillDistributionProgress(callback: (progress: SkillDistributionProgress) => void): () => void;
  uninstallSkill(assetId: string, removeFromAgents?: boolean): Promise<void>;
  listAssetVersions(assetId: string): Promise<AssetVersionDto[]>;
  rollbackAsset(assetId: string, versionId: string): Promise<void>;

  searchGitHubMcps(req: GitHubMcpSearchRequest): Promise<GitHubMcpSearchResponse>;
  inspectGitHubMcpRepo(req: {
    owner: string;
    repo: string;
    branch?: string;
  }): Promise<GitHubMcpRepoInspectDto>;
  listMcps(): Promise<McpItemDto[]>;
  installMcp(req: InstallMcpRequest): Promise<McpItemDto>;
  updateMcpConfig(params: {
    assetId: string;
    displayName?: string;
    description?: string;
    mcpConfig: CanonicalMcpSpec;
    secrets?: Record<string, string>;
    forceOverwrite?: boolean;
  }): Promise<McpItemDto>;
  toggleMcpBinding(params: {
    assetId: string;
    agentId: string;
    enabled: boolean;
    conflictStrategy?: 'abort' | 'detach_only' | 'backup_replace';
  }): Promise<BindingResultDto>;
  readoptMcpFromAgent(assetId: string, agentId: string): Promise<McpItemDto>;
  testMcpConnection(assetId: string): Promise<McpHealthResultDto>;
  uninstallMcp(assetId: string, removeFromAgents?: boolean): Promise<void>;

  ensureDefaultGlobalRules(): Promise<RuleItemDto[]>;
  listRules(): Promise<RuleItemDto[]>;
  createRule(req: CreateRuleRequest): Promise<RuleItemDto>;
  saveRuleContent(req: SaveRuleRequest): Promise<RuleItemDto>;
  toggleRuleBinding(params: {
    assetId: string;
    agentId: string;
    enabled: boolean;
    conflictStrategy?: 'backup_replace' | 'abort';
  }): Promise<BindingResultDto>;
  importRuleFromExistingAgent(assetId: string, agentId: string): Promise<RuleItemDto>;
  readRuleVersionContent(assetId: string, versionId: string): Promise<string>;
  deleteRule(assetId: string, removeFromAgents?: boolean): Promise<void>;

  projectsList(): Promise<ProjectWorkspaceDto[]>;
  projectsAdd(): Promise<ProjectWorkspaceDto | null>;
  projectsSetSource(id: string, source?: ProjectSource): Promise<ProjectWorkspaceDto>;
  projectsFiles(id: string): Promise<ProjectFileDto[]>;
  projectsBrowse(id: string, name: string): Promise<ProjectFileDto[]>;
  projectsReveal(id: string, name: string): Promise<void>;
  projectsRemove(id: string, name: string): Promise<string>;
  projectsMove(id: string, name: string, targetId: string, targetPath: string): Promise<void>;
  projectsTrack(id: string, name: string): Promise<void>;
  projectsCreate(id: string, name: string, folder: boolean): Promise<void>;
  projectsOpen(id: string, name: string): Promise<ProjectEditorDto>;
  projectsWrite(id: string, name: string, content: string, revision: string): Promise<ProjectEditorDto>;
  projectsPreview(id: string): Promise<ProjectPreviewDto>;
  projectsReview(id: string, preview: string, name: string): Promise<Pick<ProjectChangeDto, 'diff' | 'localText' | 'upstreamText'>>;
  projectsApply(id: string, preview: string, choices: ProjectApplyChoice[]): Promise<{ applied: number; issues: Array<{ path: string; reason: string }> }>;
  projectsLinks(id: string): Promise<ProjectLinkDto[]>;
  projectsLink(id: string, file: string, agent: ProjectLinkDto['agent']): Promise<ProjectLinkDto>;
  projectsUnlink(id: string, target: string): Promise<void>;
  checkUpdates(assetIds?: string[]): Promise<UpdateCheckResultDto[]>;
  previewUpdateDiff(assetId: string): Promise<UpdateDiffDto>;
  upgradeAsset(
    assetId: string,
    dirtyStrategy?: 'abort' | 'backup_and_overwrite'
  ): Promise<UpgradeResultDto>;

  upgradeBatch(request: BatchUpgradeRequest): Promise<BatchUpgradeItemResult[]>;
  onBatchUpgradeProgress(callback: (progress: BatchUpgradeProgress) => void): () => void;

  runDoctor(): Promise<DoctorReportDto>;
  fixDoctorIssue(issueId: string): Promise<void>;
  getSettings(): Promise<AppSettingsDto>;
  updateSettings(patch: {
    onboardingCompleted?: boolean;
    autoCheckUpdatesHours?: number;
    checkMcpDaily?: boolean;
    monthlyAutoBackup?: boolean;
    keepVersionHistory?: number;
    autoInstallSkillDeps?: boolean;
    githubToken?: string | null;
    appearance?: Appearance;
  }): Promise<AppSettingsDto>;
  listLogs(limit?: number): Promise<OperationLogDto[]>;
  deleteLogs(ids: string[]): Promise<{ deleted: number }>;
  clearLogs(): Promise<{ deleted: number }>;
  listBackups(): Promise<BackupEntryDto[]>;
  deleteBackups(paths: string[]): Promise<{
    deleted: number;
    freedBytes: number;
    failed: Array<{ path: string; error: string }>;
  }>;
  listBackupPage(request: PageRequest): Promise<PageResult<BackupEntryDto>>;
  chooseSnapshotDirectory(): Promise<boolean>;
  resetSnapshotDirectory(): Promise<void>;
  openSnapshotDirectory(): Promise<void>;
  runMonthlyBackupNow(): Promise<{ ran: boolean; backupPath?: string; skippedReason?: string }>;
  setBackupRepository(repo: { url: string; branch: string; token?: string | null }): Promise<AppSettingsDto>;
  testBackupRepository(repo: { url: string; branch: string }): Promise<void>;
  openGithubSetup(kind: 'repository' | 'token'): Promise<void>;
  backupProfile(request: SnapshotRequest): Promise<{ canceled: boolean; commit?: string; plaintextFiles?: number }>;
  previewProfile(request: SnapshotRequest): Promise<SnapshotPreview | null>;
  restoreProfile(request: { id: string; bind: boolean; installDeps: boolean; updateExisting?: boolean }): Promise<SnapshotRestoreResult>;
  discardProfile(id: string): Promise<void>;
  exportProfileLockfile(): Promise<{ canceled: boolean; filePath?: string }>;
  pickDirectory(): Promise<string | null>;
  openPath(targetPath: string): Promise<boolean>;
  onUpdatesChecked(cb: (payload: { count: number }) => void): () => void;
}

declare global {
  interface Window {
    agenthub: AgentHubBridge;
  }
}

export const api: AgentHubBridge = window.agenthub;
