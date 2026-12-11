import type { PageRequest } from '../shared/pagination';
import type { BatchUpgradeProgress, BatchUpgradeRequest, SkillDistributionProgress, SkillDistributionRequest } from '../shared/types';
import { contextBridge, ipcRenderer } from 'electron';

async function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  const res = (await ipcRenderer.invoke(channel, ...args)) as
    | { ok: true; data: T }
    | { ok: false; error: string };
  if (!res.ok) {
    throw new Error(res.error || '未知错误');
  }
  return res.data;
}

const api = {
  // Agents
  detectLocalAgents: () => invoke('agents:detect'),
  restoreAgentControl: (agentId: string, kind: string) => invoke('agents:restoreControl', agentId, kind),
  listAgents: () => invoke('agents:list'),
  updateAgentControl: (params: unknown) => invoke('agents:updateControl', params),
  addCustomAgent: (input: unknown) => invoke('agents:addCustom', input),
  deleteCustomAgent: (agentId: string, cleanup?: boolean) =>
    invoke('agents:deleteCustom', agentId, cleanup),
  scanUnmanagedAssets: (agentIds?: string[]) => invoke('agents:scanUnmanaged', agentIds),
  adoptDiscoveredAssets: (decisions: unknown) => invoke('agents:adopt', decisions),

  // Skills
  searchGitHubSkills: (req: unknown) => invoke('skills:searchGitHub', req),
  discoverGitHubRepoSkills: (req: unknown) => invoke('skills:discoverGitHubRepo', req),
  previewGitHubSkillMarkdown: (req: unknown) => invoke('skills:previewGitHubSkill', req),
  discoverSkillAlignmentHints: () => invoke('skills:discoverAlignmentHints'),
  previewGitHubSkillAlignment: (req: unknown) => invoke('skills:previewAlignment', req),
  applyGitHubSkillAlignment: (items: unknown) => invoke('skills:applyAlignment', items),
  scanDuplicateSkills: () => invoke('skills:scanDuplicates'),
  mergeDuplicateSkills: (plans: unknown) => invoke('skills:mergeDuplicates', plans),
  setSkillSource: (req: unknown) => invoke('skills:setSource', req),
  listSkills: () => invoke('skills:list'),
  readSkillMarkdown: (assetId: string) => invoke('skills:readMarkdown', assetId),
  installSkill: (req: unknown) => invoke('skills:install', req),
  toggleSkillBinding: (params: unknown) => invoke('skills:toggleBinding', params),
  distributeSkills: (request: SkillDistributionRequest) => invoke('skills:distribute', request),
  onSkillDistributionProgress: (callback: (progress: SkillDistributionProgress) => void) => {
    const listener = (_event: unknown, progress: SkillDistributionProgress) => callback(progress);
    ipcRenderer.on('agenthub:skills-distribution-progress', listener);
    return () => ipcRenderer.removeListener('agenthub:skills-distribution-progress', listener);
  },
  uninstallSkill: (assetId: string, removeFromAgents?: boolean) =>
    invoke('skills:uninstall', assetId, removeFromAgents),
  listAssetVersions: (assetId: string) => invoke('assets:listVersions', assetId),
  rollbackAsset: (assetId: string, versionId: string) =>
    invoke('assets:rollback', assetId, versionId),

  // MCP
  searchGitHubMcps: (req: unknown) => invoke('mcps:searchGitHub', req),
  inspectGitHubMcpRepo: (req: unknown) => invoke('mcps:inspectGitHubRepo', req),
  listMcps: () => invoke('mcps:list'),
  installMcp: (req: unknown) => invoke('mcps:install', req),
  updateMcpConfig: (params: unknown) => invoke('mcps:updateConfig', params),
  toggleMcpBinding: (params: unknown) => invoke('mcps:toggleBinding', params),
  readoptMcpFromAgent: (assetId: string, agentId: string) =>
    invoke('mcps:readoptFromAgent', assetId, agentId),
  testMcpConnection: (assetId: string) => invoke('mcps:testConnection', assetId),
  uninstallMcp: (assetId: string, removeFromAgents?: boolean) =>
    invoke('mcps:uninstall', assetId, removeFromAgents),

  // Global Rules (CLAUDE.md / AGENTS.md)
  ensureDefaultGlobalRules: () => invoke('rules:ensureDefaults'),
  listRules: () => invoke('rules:list'),
  createRule: (req: unknown) => invoke('rules:create', req),
  saveRuleContent: (req: unknown) => invoke('rules:save', req),
  toggleRuleBinding: (params: unknown) => invoke('rules:toggleBinding', params),
  importRuleFromExistingAgent: (assetId: string, agentId: string) =>
    invoke('rules:importFromAgent', assetId, agentId),
  readRuleVersionContent: (assetId: string, versionId: string) =>
    invoke('rules:readVersion', assetId, versionId),
  deleteRule: (assetId: string, removeFromAgents?: boolean) =>
    invoke('rules:delete', assetId, removeFromAgents),

  // Updates
  projectsList: () => invoke('projects:list'),
  projectsAdd: () => invoke('projects:add'),
  projectsSetSource: (id: string, source: unknown) => invoke('projects:source', id, source),
  projectsFiles: (id: string) => invoke('projects:files', id),
  projectsBrowse: (id: string, name: string) => invoke('projects:browse', id, name),
  projectsReveal: (id: string, name: string) => invoke('projects:reveal', id, name),
  projectsRemove: (id: string, name: string) => invoke('projects:remove', id, name),
  projectsMove: (id: string, name: string, targetId: string, targetPath: string) => invoke('projects:move', id, name, targetId, targetPath),
  projectsTrack: (id: string, name: string) => invoke('projects:track', id, name),
  projectsCreate: (id: string, name: string, folder: boolean) => invoke('projects:create', id, name, folder),
  projectsOpen: (id: string, name: string) => invoke('projects:open', id, name),
  projectsWrite: (id: string, name: string, content: string, revision: string) => invoke('projects:write', id, name, content, revision),
  projectsPreview: (id: string) => invoke('projects:preview', id),
  projectsReview: (id: string, preview: string, name: string) => invoke('projects:review', id, preview, name),
  projectsApply: (id: string, preview: string, choices: unknown) => invoke('projects:apply', id, preview, choices),
  projectsLinks: (id: string) => invoke('projects:links', id),
  projectsLink: (id: string, file: string, agent: string) => invoke('projects:link', id, file, agent),
  projectsUnlink: (id: string, target: string) => invoke('projects:unlink', id, target),
  checkUpdates: (assetIds?: string[]) => invoke('updates:check', assetIds),
  previewUpdateDiff: (assetId: string) => invoke('updates:previewDiff', assetId),
  upgradeAsset: (assetId: string, dirtyStrategy?: 'abort' | 'backup_and_overwrite') =>
    invoke('updates:upgrade', assetId, dirtyStrategy),
  upgradeBatch: (request: BatchUpgradeRequest) => invoke('updates:upgradeBatch', request),
  onBatchUpgradeProgress: (callback: (progress: BatchUpgradeProgress) => void) => {
    const listener = (_event: unknown, progress: BatchUpgradeProgress) => callback(progress);
    ipcRenderer.on('agenthub:batch-upgrade-progress', listener);
    return () => ipcRenderer.removeListener('agenthub:batch-upgrade-progress', listener);
  },

  // Doctor & System
  runDoctor: () => invoke('doctor:run'),
  fixDoctorIssue: (issueId: string) => invoke('doctor:fix', issueId),
  getSettings: () => invoke('settings:get'),
  updateSettings: (patch: unknown) => invoke('settings:update', patch),
  listLogs: (limit?: number) => invoke('logs:list', limit),
  deleteLogs: (ids: string[]) => invoke('logs:delete', ids),
  clearLogs: () => invoke('logs:clear'),
  listBackups: () => invoke('backups:list'),
  deleteBackups: (paths: string[]) => invoke('backups:delete', paths),
  listBackupPage: (request: PageRequest) => invoke('backups:page', request),
  chooseSnapshotDirectory: () => invoke('backups:chooseDirectory'),
  resetSnapshotDirectory: () => invoke('backups:resetDirectory'),
  openSnapshotDirectory: () => invoke('backups:openDirectory'),
  runMonthlyBackupNow: () => invoke('backups:runMonthlyNow'),
  testBackupRepository: (repo: unknown) => invoke('profile:testRepository', repo),
  openGithubSetup: (kind: string) => invoke('profile:openGithubSetup', kind),
  setBackupRepository: (repo: unknown) => invoke('profile:setRepository', repo),
  backupProfile: (request: unknown) => invoke('profile:backup', request),
  previewProfile: (request: unknown) => invoke('profile:preview', request),
  restoreProfile: (request: unknown) => invoke('profile:restore', request),
  discardProfile: (id: string) => invoke('profile:discard', id),
  exportProfileLockfile: () => invoke('profile:export'),
  pickDirectory: () => invoke('system:pickDirectory'),
  openPath: (targetPath: string) => invoke('system:openPath', targetPath),

  onUpdatesChecked: (cb: (payload: { count: number }) => void) => {
    const listener = (_event: unknown, payload: { count: number }) => cb(payload);
    ipcRenderer.on('agenthub:updates-checked', listener);
    return () => ipcRenderer.removeListener('agenthub:updates-checked', listener);
  },
};

contextBridge.exposeInMainWorld('agenthub', api);
