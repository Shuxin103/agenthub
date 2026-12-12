export type AgentCategory =
  | 'ide'
  | 'extension'
  | 'cli'
  | 'desktop'
  | 'universal'
  | 'custom';

export type McpConfigFormat = 'json' | 'jsonc' | 'toml' | 'yaml';

export type McpSchemaAdapter =
  | 'standard'      // mcpServers.{slug} = { command, args, env } or { url, headers }
  | 'windsurf'      // mcpServers.{slug} with serverUrl for remote
  | 'vscode'        // servers.{slug} with type: stdio | http
  | 'codex'         // [mcp_servers.{slug}] in TOML
  | 'opencode'      // mcp.{slug} = { type: local|remote, command: [], environment, enabled }
  | 'zed'           // context_servers.{slug} = { command: { path, args, env } }
  | 'goose'         // extensions.{slug} in YAML
  | 'amp';          // "amp.mcpServers".{slug} in JSON

export type LinkMode = 'symlink' | 'copy_sync';

export type AssetKind = 'skill' | 'mcp' | 'rule';

export type SourceType = 'github' | 'git' | 'npm' | 'pypi' | 'local' | 'imported';

export type McpTransport = 'stdio' | 'sse' | 'streamable_http';

export type McpRuntime =
  | 'managed_node'
  | 'managed_python'
  | 'managed_binary'
  | 'system_cmd'
  | 'remote_url';

export interface EnvVarSchema {
  key: string;
  required: boolean;
  secret: boolean;
  description?: string;
  defaultValue?: string;
}

export interface CanonicalMcpSpec {
  slug: string;
  transport: McpTransport;
  runtime: McpRuntime;
  command?: string;
  cwd?: string;
  args?: string[];
  url?: string;
  headers?: Record<string, string>;
  envSchema: EnvVarSchema[];
  plainEnv?: Record<string, string>;
}

export interface AgentDefinition {
  id: string;
  name: string;
  category: AgentCategory;
  description: string;
  supportsSkills: boolean;
  supportsMcp: boolean;
  supportsRules: boolean;
  readsUniversalSkills?: boolean;
  mcpFormat?: McpConfigFormat;
  mcpRootKey?: string;
  mcpSchemaAdapter?: McpSchemaAdapter;
  defaultSkillsPath?: {
    darwin?: string;
    win32?: string;
    linux?: string;
  };
  defaultMcpPath?: {
    darwin?: string;
    win32?: string;
    linux?: string;
  };
  defaultRulesPath?: {
    darwin?: string;
    win32?: string;
    linux?: string;
  };
  detectPaths?: {
    darwin?: string[];
    win32?: string[];
    linux?: string[];
  };
  detectBinaries?: string[];
}

export interface CustomAgentInput {
  name: string;
  description?: string;
  skillsPath?: string;
  mcpPath?: string;
  rulesPath?: string;
  mcpFormat?: McpConfigFormat;
  mcpRootKey?: string;
  mcpSchemaAdapter?: McpSchemaAdapter;
}

export interface AgentStatusDto {
  id: string;
  name: string;
  category: AgentCategory;
  description: string;
  isBuiltin: boolean;
  isDetected: boolean;
  supportsSkills: boolean;
  supportsMcp: boolean;
  supportsRules: boolean;
  readsUniversalSkills: boolean;
  manageSkills: boolean;
  manageMcp: boolean;
  manageRules: boolean;
  effectiveSkillsPath: string | null;
  effectiveMcpPath: string | null;
  effectiveRulesPath: string | null;
  skillsPathOverride: string | null;
  mcpPathOverride: string | null;
  rulesPathOverride: string | null;
  linkMode: LinkMode;
  mcpFormat: McpConfigFormat | null;
  mcpRootKey: string | null;
  mcpSchemaAdapter: McpSchemaAdapter | null;
  boundSkillsCount: number;
  boundMcpsCount: number;
  boundRulesCount: number;
  updatedAt: string;
}

export interface AssetVersionDto {
  id: string;
  assetId: string;
  versionLabel: string;
  commitSha: string | null;
  storeRelPath: string;
  contentHash: string;
  installedAt: string;
  isCurrent: boolean;
}

export interface AgentBindingDto {
  id: string;
  assetId: string;
  agentId: string;
  scope: 'global' | 'project';
  projectRoot: string | null;
  targetPath: string;
  linkMode: 'symlink' | 'junction' | 'copy_sync' | 'config_patch';
  lastSyncedHash: string | null;
  status: 'active' | 'broken' | 'conflict' | 'dirty';
  updatedAt: string;
}

export interface SkillItemDto {
  id: string;
  slug: string;
  displayName: string;
  description: string;
  sourceType: SourceType;
  sourceUrl: string | null;
  sourceRef: string | null;
  sourceSubpath: string | null;
  currentVersion: AssetVersionDto | null;
  versionsCount: number;
  latestRemoteVer: string | null;
  latestRemoteMsg: string | null;
  updateAvailable: boolean;
  lastCheckedAt: string | null;
  isDirty: boolean;
  stubReason?: string | null;
  activePath: string;
  bindings: AgentBindingDto[];
  createdAt: string;
  updatedAt: string;
}

export interface ExternalMcpUpdateDto {
  method: 'npx' | 'npm-global' | 'uvx' | 'pip';
  packageName: string;
  currentVersion: string | null;
  latestVersion: string;
  updateAvailable: boolean;
}

export interface McpItemDto {
  id: string;
  slug: string;
  displayName: string;
  description: string;
  sourceType: SourceType;
  sourceUrl: string | null;
  sourceRef: string | null;
  externalUpdate?: ExternalMcpUpdateDto;
  currentVersion: AssetVersionDto | null;
  versionsCount: number;
  latestRemoteVer: string | null;
  latestRemoteMsg: string | null;
  updateAvailable: boolean;
  lastCheckedAt: string | null;
  mcpConfig: CanonicalMcpSpec;
  secretKeysSet: string[];
  bindings: AgentBindingDto[];
  createdAt: string;
  updatedAt: string;
}

export interface RuleItemDto {
  id: string;
  slug: string;
  displayName: string;
  description: string;
  fileName: string; // e.g. CLAUDE.md, AGENTS.md
  sourceType: SourceType;
  sourceUrl: string | null;
  currentVersion: AssetVersionDto | null;
  versionsCount: number;
  content: string;
  isDirty: boolean;
  activePath: string;
  bindings: AgentBindingDto[];
  createdAt: string;
  updatedAt: string;
}

export interface CreateRuleRequest {
  slug: string;
  displayName?: string;
  description?: string;
  fileName?: string;
  content: string;
  bindAgentIds?: string[];
  conflictStrategy?: 'backup_replace' | 'abort';
}

export interface SaveRuleRequest {
  assetId: string;
  displayName?: string;
  description?: string;
  content: string;
  versionNote?: string;
}

export interface DiscoveredAssetDto {
  id: string;
  kind: AssetKind;
  slug: string;
  displayName: string;
  description: string;
  foundInAgents: Array<{
    agentId: string;
    agentName: string;
    sourcePath: string;
    isSymlink: boolean;
    resolvedPath?: string;
  }>;
  mcpConfig?: CanonicalMcpSpec;
}

export interface AdoptDecision {
  discoveredId: string;
  kind: AssetKind;
  slug: string;
  action: 'adopt' | 'skip';
  primaryAgentId: string;
  sourcePath: string;
  bindAgentIds: string[];
  mcpConfig?: CanonicalMcpSpec;
  entries?: Array<{ agentId: string; sourcePath: string; resolvedPath?: string }>;
}

export interface AdoptResultDto {
  adoptedCount: number;
  skippedCount: number;
  errors: string[];
}

export interface InstallSkillRequest {
  sourceType: 'github' | 'git' | 'local';
  sourceUrl: string;
  sourceRef?: string;
  sourceSubpath?: string;
  slug?: string;
  bindAgentIds?: string[];
  conflictStrategy?: 'backup_replace' | 'abort';
  installDeps?: boolean;
}

export interface SkillSourceRequest {
  assetId: string;
  sourceType: 'github' | 'git';
  sourceUrl: string;
  sourceRef?: string;
  sourceSubpath?: string;
}

export interface InstallMcpRequest {
  slug: string;
  displayName?: string;
  description?: string;
  sourceType: 'npm' | 'pypi' | 'github' | 'git' | 'local';
  sourceUrl?: string;
  mcpConfig: CanonicalMcpSpec;
  secrets?: Record<string, string>;
  bindAgentIds?: string[];
}

export interface BindingResultDto {
  ok: boolean;
  conflict?: {
    agentId: string;
    targetPath: string;
    reason: string;
  };
  binding?: AgentBindingDto;
  message?: string;
}

export interface SkillDistributionRequest {
  operationId: string;
  agentId: string;
  skillIds: string[];
  mode?: 'bind' | 'unbind';
}

export interface SkillDistributionProgress {
  operationId: string;
  processed: number;
  total: number;
}

export interface SkillDistributionResult {
  total: number;
  linked: number;
  alreadyLinked: number;
  issues: Array<{ assetId: string; name: string; reason: string }>;
  stopped?: string;
}

export interface UpdateCheckResultDto {
  assetId: string;
  slug: string;
  kind: AssetKind;
  currentVersion: string | null;
  latestVersion: string | null;
  latestMessage: string | null;
  updateAvailable: boolean;
  error?: string;
}

export interface UpdateDiffDto {
  assetId: string;
  slug: string;
  fromVersion: string;
  toVersion: string;
  commits: Array<{ sha: string; message: string; date?: string; author?: string }>;
  changedFiles: string[];
  skillMdDiff?: string;
}

export interface UpgradeResultDto {
  ok: boolean;
  assetId: string;
  dirtyConflict?: boolean;
  alreadyCurrent?: boolean;
  previousVersion?: string;
  newVersion?: string;
  message?: string;
}

export interface BatchUpgradeTarget {
  assetId: string;
  version: string;
}

export interface BatchUpgradeRequest {
  operationId: string;
  kind: 'skill' | 'mcp';
  targets: BatchUpgradeTarget[];
}

export interface BatchUpgradeProgress {
  operationId: string;
  processed: number;
  total: number;
  name: string;
}

export interface BatchUpgradeItemResult {
  assetId: string;
  name: string;
  status: 'updated' | 'skipped' | 'failed';
  version?: string;
  message?: string;
}

export interface McpHealthResultDto {
  ok: boolean;
  latencyMs: number;
  serverName?: string;
  serverVersion?: string;
  toolsCount?: number;
  toolNames?: string[];
  error?: string;
}

export interface DoctorIssueDto {
  id: string;
  severity: 'error' | 'warning' | 'info';
  category:
    | 'broken_symlink'
    | 'broken_rule_link'
    | 'dirty_skill'
    | 'missing_skill_md'
    | 'missing_runtime'
    | 'missing_secret'
    | 'universal_overlap'
    | 'config_missing'
    | 'skill_stub'
    | 'context_budget'
    | 'stray_files';
  title: string;
  description: string;
  fixable: boolean;
  meta?: Record<string, string>;
}

export interface DoctorReportDto {
  score: number;
  checkedAt: string;
  runtimes: {
    git: string | null;
    node: string | null;
    npm: string | null;
    python: string | null;
    uv: string | null;
  };
  issues: DoctorIssueDto[];
}

export type Appearance = 'system' | 'light' | 'dark';

export interface AppSettingsDto {
  onboardingCompleted: boolean;
  hubRoot: string;
  githubTokenSet: boolean;
  backupGithubTokenSet?: boolean;
  appearance?: Appearance;
  autoCheckUpdatesHours: number;
  checkMcpDaily?: boolean;
  lastDailyMcpCheck?: string;
  monthlyAutoBackup?: boolean;
  lastMonthlyBackupAt?: string;
  keepVersionHistory: number;
  autoInstallSkillDeps: boolean;
  backupRepository?: { url: string; branch: string };
  snapshotDirectory?: string;
}

export interface OperationLogDto {
  id: string;
  action: string;
  targetSummary: string;
  backupPath: string | null;
  success: boolean;
  detailJson: string | null;
  createdAt: string;
}

export interface BackupEntryDto {
  name: string;
  fullPath: string;
  createdAt: string;
  sizeBytes: number;
}

export interface ProfileLockfile {
  schemaVersion: 1;
  exportedAt: string;
  managedAgents: Array<{
    id: string;
    name: string;
    manageSkills: boolean;
    manageMcp: boolean;
    manageRules: boolean;
    linkMode: LinkMode;
  }>;
  skills: Array<{
    slug: string;
    sourceType: SourceType;
    sourceUrl: string | null;
    sourceRef: string | null;
    sourceSubpath: string | null;
    versionLabel: string | null;
    boundAgentIds: string[];
  }>;
  mcps: Array<{
    slug: string;
    displayName: string;
    description: string;
    sourceType: SourceType;
    sourceUrl: string | null;
    mcpConfig: CanonicalMcpSpec;
    boundAgentIds: string[];
  }>;
  rules: Array<{
    slug: string;
    displayName: string;
    description: string;
    versionLabel: string | null;
    boundAgentIds: string[];
  }>;
}

export interface SnapshotBinding {
  agentId: string;
  directoryName?: string;
  mcpEntry?: { adapter: McpSchemaAdapter; value: Record<string, unknown> };
}

export interface SnapshotStoredVersion {
  location: string;
  label: string;
  commit: string | null;
  installedAt: string;
}

export interface SnapshotAsset {
  kind: AssetKind;
  slug: string;
  displayName: string;
  description: string;
  sourceType: SourceType;
  sourceUrl: string | null;
  sourceRef: string | null;
  sourceSubpath: string | null;
  version: string;
  commit: string | null;
  bindings: SnapshotBinding[];
  stored?: { current: SnapshotStoredVersion; history: SnapshotStoredVersion[] };
  mcp?: { spec: CanonicalMcpSpec; secrets: Record<string, string>; managedVersion?: string };
}

export interface SnapshotAgent {
  id: string;
  linkMode: LinkMode;
  skillsPath?: string;
  mcpPath?: string;
  rulesPath?: string;
  custom?: CustomAgentInput;
}

export interface SnapshotManifest {
  format: 1;
  createdAt: string;
  originHome?: string;
  originPlatform?: string;
  library?: { architecture: string };
  assets: SnapshotAsset[];
  agents: SnapshotAgent[];
}

export interface SnapshotPreview {
  id: string;
  createdAt: string;
  skills: number;
  mcps: number;
  rules: number;
  agents: string[];
  fullLibrary?: boolean;
}

export interface SnapshotRestoreResult {
  restored: number;
  skipped: number;
  bindings: number;
  issues: string[];
}


export interface RestoreAgentResult {
  restored: number;
  disabled: boolean;
  issues: Array<{ asset: string; targetPath: string; reason: string }>;
}

export interface ProjectSource {
  type: 'git' | 'github';
  url: string;
  ref?: string;
  subpath?: string;
}

export interface ProjectWorkspaceDto {
  id: string;
  name: string;
  root: string;
  source?: ProjectSource;
}

export interface ProjectFileDto {
  path: string;
  kind: 'directory' | 'text' | 'resource' | 'symlink';
}

export interface ProjectEditorDto {
  content: string;
  revision: string;
  readOnly?: boolean;
}

export interface ProjectChangeDto {
  path: string;
  status: 'added' | 'updated' | 'removed' | 'conflict';
  diff?: string;
  localText?: string;
  upstreamText?: string;
}

export interface ProjectPreviewDto {
  id: string;
  version: string;
  changes: ProjectChangeDto[];
}

export interface ProjectApplyChoice {
  path: string;
  action: 'replace' | 'merge';
  content?: string;
}

export interface ProjectLinkDto {
  source: string;
  target: string;
  agent: 'codex' | 'claude-code';
}

export type GitHubSearchMode = 'skill' | 'repo';

export interface GitHubSkillSearchRequest {
  query: string;
  mode: GitHubSearchMode;
  sort?: 'stars' | 'updated' | 'best-match';
  onlySkillRepos?: boolean;
  perPage?: number;
}

export interface GitHubRepoSearchItemDto {
  owner: string;
  repo: string;
  fullName: string;
  description: string;
  stars: number;
  defaultBranch: string;
  updatedAt: string;
  htmlUrl: string;
  topics: string[];
}

export interface GitHubDiscoveredSkillDto {
  id: string;
  owner: string;
  repo: string;
  fullName: string;
  branch: string;
  subpath: string;
  slug: string;
  skillMdPath: string;
  repoUrl: string;
  treeUrl: string;
  htmlUrl: string;
  description?: string;
  stars?: number;
  updatedAt?: string;
  alreadyInstalled: boolean;
}

export interface GitHubSkillSearchResponse {
  mode: GitHubSearchMode;
  effectiveMode: GitHubSearchMode;
  totalCount: number;
  needsTokenForCodeSearch: boolean;
  fallbackNotice?: string;
  skills: GitHubDiscoveredSkillDto[];
  repos: GitHubRepoSearchItemDto[];
}

export interface GitHubSkillPreviewDto {
  owner: string;
  repo: string;
  branch: string;
  subpath: string;
  name?: string;
  description?: string;
  content: string;
  htmlUrl: string;
}

export type SkillAlignmentConfidence = 'exact' | 'high' | 'medium';

export interface SkillAlignmentRepoHintDto {
  fullName: string;
  repoUrl: string;
  mentionCount: number;
  fromLockfile: boolean;
}

export interface SkillAlignmentHintsDto {
  unboundSkillsCount: number;
  lockfileEntriesCount: number;
  suggestedRepos: SkillAlignmentRepoHintDto[];
}

export interface SkillAlignmentCandidateDto {
  repoFullName: string;
  repoUrl: string;
  branch: string;
  subpath: string;
  remoteSlug: string;
  confidence: SkillAlignmentConfidence;
  reason: string;
}

export interface SkillAlignmentMatchDto {
  assetId: string;
  slug: string;
  displayName: string;
  normalizedSlug: string;
  alreadyHasSource: boolean;
  candidates: SkillAlignmentCandidateDto[];
}

export interface SkillAlignmentPreviewRequest {
  repos: string[];
  includeLockfiles?: boolean;
  includeAlreadyBound?: boolean;
}

export interface SkillAlignmentPreviewDto {
  scannedLocalSkills: number;
  scannedRepos: number;
  lockfileMatchesCount: number;
  repoErrors: Array<{ repo: string; error: string }>;
  matches: SkillAlignmentMatchDto[];
}

export interface ApplySkillAlignmentItem {
  assetId: string;
  sourceUrl: string;
  sourceRef: string;
  sourceSubpath?: string;
}

export interface ApplySkillAlignmentResultDto {
  updatedCount: number;
  failed: Array<{ assetId: string; error: string }>;
}

export type GitHubMcpSearchMode = 'mcp' | 'repo';

export interface GitHubMcpSearchRequest {
  query: string;
  mode: GitHubMcpSearchMode;
  sort?: 'stars' | 'updated' | 'best-match';
  perPage?: number;
}

export interface GitHubMcpSearchResponse {
  mode: GitHubMcpSearchMode;
  totalCount: number;
  directInspect?: GitHubMcpRepoInspectDto;
  repos: GitHubRepoSearchItemDto[];
}

export interface GitHubMcpCandidateDto {
  id: string;
  slug: string;
  displayName: string;
  description: string;
  detectedFrom: 'readme' | 'package_json' | 'pyproject' | 'monorepo';
  sourceType: 'npm' | 'pypi' | 'github' | 'local';
  packageName?: string;
  canManagedInstall: boolean;
  transport: McpTransport;
  command?: string;
  args?: string[];
  url?: string;
  headers?: Record<string, string>;
  envSchema: EnvVarSchema[];
  defaultEnv?: Record<string, string>;
  alreadyInstalled: boolean;
}

export interface GitHubMcpRepoInspectDto {
  repo: GitHubRepoSearchItemDto;
  candidates: GitHubMcpCandidateDto[];
  readmeContent: string;
  readmeUrl: string;
}

export type SkillDuplicateKind = 'exact_content' | 'same_source' | 'same_name_diff_content';

export interface SkillDuplicateMemberDto {
  assetId: string;
  slug: string;
  displayName: string;
  sourceType: SourceType;
  sourceUrl: string | null;
  sourceSubpath: string | null;
  contentHash: string;
  isDirty: boolean;
  updatedAt: string;
  bindings: Array<{
    agentId: string;
    targetPath: string;
    linkMode: 'symlink' | 'junction' | 'copy_sync' | 'config_patch';
    status: 'active' | 'broken' | 'conflict' | 'dirty';
  }>;
  recommendedPrimary: boolean;
}

export interface SkillDuplicateGroupDto {
  id: string;
  kind: SkillDuplicateKind;
  baseName: string;
  reason: string;
  recommendedPrimaryId: string;
  members: SkillDuplicateMemberDto[];
  inheritedSourceUrl?: string | null;
}

export interface ScanDuplicateSkillsResponse {
  totalSkills: number;
  groups: SkillDuplicateGroupDto[];
  exactGroupCount: number;
  sameSourceGroupCount: number;
  diffContentGroupCount: number;
  redundantCount: number;
}

export interface MergeDuplicateSkillPlan {
  primaryAssetId: string;
  duplicateAssetIds: string[];
}

export interface MergeDuplicateSkillsResult {
  mergedGroups: number;
  removedSkills: number;
  repointedBindings: number;
  inheritedSources: number;
  errors: string[];
}
