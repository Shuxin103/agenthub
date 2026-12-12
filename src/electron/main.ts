import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { PageRequest } from '../shared/pagination';
import type { BatchUpgradeRequest, SkillDistributionRequest } from '../shared/types';
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  safeStorage,
  shell,
  Tray,
} from 'electron';
import { getDefaultHubRoot, type SecretCipher } from '../core/secrets';
import { AgentHubService } from '../core/service';

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let service: AgentHubService | null = null;
let dailyMcpTimer: ReturnType<typeof setInterval> | undefined;
let monthlyBackupRunning = false;

async function checkDailyMcps() {
  if (!service) return;
  try {
    const count = await service.checkDailyMcps();
    if (count !== null && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('agenthub:updates-checked', { count });
    }
  } catch (error) {
    console.error('Daily MCP check failed:', (error as Error).message);
  }
}

async function checkMonthlyBackup() {
  if (!service || monthlyBackupRunning) return;
  monthlyBackupRunning = true;
  try {
    await service.runMonthlyBackupIfDue(false);
  } catch (error) {
    console.error('Monthly backup failed:', (error as Error).message);
  } finally {
    monthlyBackupRunning = false;
  }
}

function createElectronCipher(): SecretCipher {
  return {
    isAvailable: () => safeStorage.isEncryptionAvailable(),
    encrypt: (plain: string) => `os:${safeStorage.encryptString(plain).toString('base64')}`,
    decrypt: (cipherText: string) => {
      if (!cipherText.startsWith('os:')) {
        throw new Error('Not OS safeStorage payload');
      }
      const buf = Buffer.from(cipherText.slice(3), 'base64');
      return safeStorage.decryptString(buf);
    },
  };
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1240,
    height: 820,
    minWidth: 980,
    minHeight: 660,
    title: 'AgentHub — MCP & Skills 本地管理中心',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#020617' : '#f6f8fb',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    ...(process.platform === 'darwin' ? { trafficLightPosition: { x: 16, y: 14 } } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  const devOrigin = devUrl ? new URL(devUrl).origin : null;

  // 禁止渲染进程新开不受控窗口；仅放行 http/https 外链交由系统浏览器打开
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  // 阻止意外跳转到外部网页，外链统一转交系统默认浏览器
  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    if (devOrigin && targetUrl.startsWith(devOrigin)) return;
    if (!devUrl && targetUrl.startsWith('file://')) return;
    event.preventDefault();
    if (/^https?:\/\//i.test(targetUrl)) {
      void shell.openExternal(targetUrl);
    }
  });

  if (devUrl) {
    mainWindow.loadURL(devUrl);
  } else {
    mainWindow.webContents.session.webRequest.onHeadersReceived((details, callback) => {
      callback({
        responseHeaders: {
          ...details.responseHeaders,
          'Content-Security-Policy': [
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
          ],
        },
      });
    });
    mainWindow.loadFile(path.join(__dirname, '..', '..', 'dist', 'index.html'));
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function createTray(): void {
  // 创建一个简洁的 16x16 模板图标（SVG dataURL）避免缺少外部图标文件
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><rect x="2" y="2" width="12" height="12" rx="3" fill="none" stroke="black" stroke-width="1.8"/><circle cx="8" cy="8" r="2.5" fill="black"/></svg>`;
  const icon = nativeImage.createFromDataURL(`data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`);
  if (process.platform === 'darwin') {
    icon.setTemplateImage(true);
  }
  try {
    tray = new Tray(icon);
    tray.setToolTip('AgentHub — MCP & Skills 管理器');
    const contextMenu = Menu.buildFromTemplate([
      {
        label: '打开 AgentHub',
        click: () => {
          if (!mainWindow) createWindow();
          else mainWindow.show();
        },
      },
      {
        label: '检查全部更新',
        click: async () => {
          if (!service) return;
          const results = await service.checkUpdates();
          const count = results.filter((r) => r.updateAvailable).length;
          if (mainWindow) {
            mainWindow.show();
            mainWindow.webContents.send('agenthub:updates-checked', { count });
          }
        },
      },
      { type: 'separator' },
      {
        label: '退出 AgentHub',
        click: () => app.quit(),
      },
    ]);
    tray.setContextMenu(contextMenu);
  } catch {
    // 某些无头环境可能不支持 Tray，安全忽略
  }
}

function registerIpcHandlers(svc: AgentHubService): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const handle = (channel: string, fn: (...args: any[]) => Promise<unknown> | unknown) => {
    ipcMain.handle(channel, async (_event, ...args) => {
      try {
        return { ok: true, data: await fn(...args) };
      } catch (err) {
        return { ok: false, error: (err as Error).message || String(err) };
      }
    });
  };

  // Agents
  handle('agents:restoreControl', (agentId, kind) => svc.restoreAgentControl(agentId, kind));
  handle('agents:detect', () => svc.detectLocalAgents());
  handle('agents:list', () => svc.listAgents());
  handle('agents:updateControl', (params) => svc.updateAgentControl(params));
  handle('agents:addCustom', (input) => svc.addCustomAgent(input));
  handle('agents:deleteCustom', (agentId: string, cleanup?: boolean) =>
    svc.deleteCustomAgent(agentId, cleanup)
  );
  handle('agents:scanUnmanaged', (agentIds?: string[]) => svc.scanUnmanagedAssets(agentIds));
  handle('agents:adopt', (decisions) => svc.adoptDiscoveredAssets(decisions));

  // Skills
  handle('skills:searchGitHub', (req) => svc.searchGitHubSkills(req));
  handle('skills:discoverGitHubRepo', (req) => svc.discoverGitHubRepoSkills(req));
  handle('skills:previewGitHubSkill', (req) => svc.previewGitHubSkillMarkdown(req));
  handle('skills:discoverAlignmentHints', () => svc.discoverSkillAlignmentHints());
  handle('skills:previewAlignment', (req) => svc.previewGitHubSkillAlignment(req));
  handle('skills:applyAlignment', (items) => svc.applyGitHubSkillAlignment(items));
  handle('skills:scanDuplicates', () => svc.scanDuplicateSkills());
  handle('skills:mergeDuplicates', (plans) => svc.mergeDuplicateSkills(plans));
  handle('skills:setSource', (req) => svc.setSkillSource(req));
  handle('skills:list', () => svc.listSkillsResponsive());
  handle('skills:readMarkdown', (assetId: string) => svc.readSkillMarkdown(assetId));
  handle('skills:install', (req) => svc.installSkill(req));
  handle('skills:toggleBinding', (params) => svc.toggleSkillBinding(params));
  handle('skills:distribute', (request: SkillDistributionRequest) => svc.distributeSkills(request, (progress) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('agenthub:skills-distribution-progress', progress);
  }));
  handle('skills:uninstall', (assetId: string, removeFromAgents?: boolean) =>
    svc.uninstallSkill(assetId, removeFromAgents)
  );
  handle('assets:listVersions', (assetId: string) => svc.listAssetVersions(assetId));
  handle('assets:rollback', (assetId: string, versionId: string) =>
    svc.rollbackAsset(assetId, versionId)
  );

  // MCP
  handle('mcps:searchGitHub', (req) => svc.searchGitHubMcps(req));
  handle('mcps:inspectGitHubRepo', (req) => svc.inspectGitHubMcpRepo(req));
  handle('mcps:list', () => svc.listMcpsResponsive());
  handle('mcps:install', (req) => svc.installMcp(req));
  handle('mcps:updateConfig', (params) => svc.updateMcpConfig(params));
  handle('mcps:toggleBinding', (params) => svc.toggleMcpBinding(params));
  handle('mcps:readoptFromAgent', (assetId: string, agentId: string) =>
    svc.readoptMcpFromAgent(assetId, agentId)
  );
  handle('mcps:testConnection', (assetId: string) => svc.testMcpConnection(assetId));
  handle('mcps:uninstall', (assetId: string, removeFromAgents?: boolean) =>
    svc.uninstallMcp(assetId, removeFromAgents)
  );

  // Global Rules (CLAUDE.md / AGENTS.md)
  handle('rules:ensureDefaults', () => svc.ensureDefaultGlobalRules());
  handle('rules:list', () => svc.listRules());
  handle('rules:create', (req) => svc.createRule(req));
  handle('rules:save', (req) => svc.saveRuleContent(req));
  handle('rules:toggleBinding', (params) => svc.toggleRuleBinding(params));
  handle('rules:importFromAgent', (assetId: string, agentId: string) =>
    svc.importRuleFromExistingAgent(assetId, agentId)
  );
  handle('rules:readVersion', (assetId: string, versionId: string) =>
    svc.readRuleVersionContent(assetId, versionId)
  );
  handle('rules:delete', (assetId: string, removeFromAgents?: boolean) =>
    svc.deleteRule(assetId, removeFromAgents)
  );

  handle('projects:list', () => svc.projects.list());
  handle('projects:add', async () => {
    const selection = await dialog.showOpenDialog({ properties: ['openDirectory'] });
    return selection.canceled || !selection.filePaths[0] ? null : svc.projects.add(selection.filePaths[0]);
  });
  handle('projects:source', (id, source) => svc.projects.setSource(id, source));
  handle('projects:files', (id) => svc.projects.files(id));
  handle('projects:browse', (id, name) => svc.projects.browse(id, name));
  handle('projects:reveal', (id, name) => shell.showItemInFolder(svc.projects.revealPath(id, name)));
  handle('projects:remove', (id, name) => svc.projects.remove(id, name));
  handle('projects:move', (id, name, targetId, targetPath) => svc.projects.move(id, name, targetId, targetPath));
  handle('projects:track', (id, name) => svc.projects.track(id, name));
  handle('projects:create', (id, name, asDirectory) => svc.projects.create(id, name, asDirectory === true));
  handle('projects:open', (id, name) => svc.projects.open(id, name));
  handle('projects:write', (id, name, content, revision) => svc.projects.write(id, name, content, revision));
  handle('projects:preview', (id) => svc.projects.preview(id));
  handle('projects:review', (id, preview, name) => svc.projects.review(id, preview, name));
  handle('projects:apply', (id, preview, choices) => svc.projects.apply(id, preview, choices));
  handle('projects:links', (id) => svc.projects.links(id));
  handle('projects:link', (id, file, agent) => svc.projects.link(id, file, agent));
  handle('projects:unlink', (id, target) => svc.projects.unlink(id, target));

  // Updates
  handle('updates:check', (assetIds?: string[]) => svc.checkUpdates(assetIds));
  handle('updates:previewDiff', (assetId: string) => svc.previewUpdateDiff(assetId));
  handle('updates:upgrade', (assetId: string, dirtyStrategy?: 'abort' | 'backup_and_overwrite') =>
    svc.upgradeAsset(assetId, dirtyStrategy)
  );
  handle('updates:upgradeBatch', (request: BatchUpgradeRequest) => svc.upgradeBatch(request, (progress) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('agenthub:batch-upgrade-progress', progress);
  }));

  // Doctor, Settings, Backup, System dialogs
  handle('doctor:run', () => svc.runDoctor());
  handle('doctor:fix', (issueId: string) => svc.fixDoctorIssue(issueId));
  handle('settings:get', () => svc.getSettings());
  handle('settings:update', (patch) => {
    const settings = svc.updateSettings(patch);
    if (patch.appearance !== undefined) nativeTheme.themeSource = settings.appearance ?? 'system';
    if (patch.checkMcpDaily === true) void checkDailyMcps();
    return settings;
  });
  handle('logs:list', (limit?: number) => svc.listLogs(limit));
  handle('logs:delete', (ids: string[]) => svc.deleteLogs(ids));
  handle('logs:clear', () => svc.clearLogs());
  handle('backups:list', () => svc.listBackups());
  handle('backups:delete', (paths: string[]) => svc.deleteBackups(paths));
  handle('backups:page', (request?: PageRequest) => svc.store.listBackupPage(request));
  handle('backups:chooseDirectory', async () => {
    const selection = await dialog.showOpenDialog({
      title: '选择自动备份快照目录',
      defaultPath: svc.getSettings().snapshotDirectory ?? svc.store.paths.backups,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (selection.canceled || !selection.filePaths[0]) return false;
    svc.store.setSnapshotDirectory(selection.filePaths[0]);
    return true;
  });
  handle('backups:resetDirectory', () => svc.store.setSnapshotDirectory(null));
  handle('backups:openDirectory', async () => {
    const directory = svc.getSettings().snapshotDirectory ?? svc.store.paths.backups;
    const error = await shell.openPath(directory);
    if (error) throw new Error(error);
  });
  handle('backups:runMonthlyNow', () => svc.runMonthlyBackupIfDue(true));
  handle('profile:setRepository', (repo) => svc.setBackupRepository(repo));
  handle('profile:testRepository', (repo) => svc.testBackupRepository(repo));
  handle('profile:openGithubSetup', async (kind: 'repository' | 'token') => {
    await shell.openExternal(kind === 'repository' ? 'https://github.com/new'
      : 'https://github.com/settings/personal-access-tokens/new');
  });
  handle('profile:backup', async (request: { mode: 'git' | 'file'; password: string; plaintextSkills?: boolean; repository?: { url: string; branch: string } }) => {
    if (request.mode === 'git' && request.repository) {
      const result = await svc.backupProfile(request.password, { repo: request.repository, plaintextSkills: request.plaintextSkills === true });
      svc.setBackupRepository(request.repository);
      return { ...result, canceled: false };
    }
    if (request.mode !== 'file') throw new Error('请选择备份位置');
    const stamp = new Date().toISOString().slice(0, 10);
    const chosen = await dialog.showSaveDialog({
      title: '保存 AgentHub 加密备份',
      defaultPath: `AgentHub-${stamp}.agenthub`,
      filters: [{ name: 'AgentHub 加密备份', extensions: ['agenthub'] }],
    });
    if (chosen.canceled || !chosen.filePath) return { canceled: true };
    await svc.backupProfile(request.password, { file: chosen.filePath });
    return { canceled: false };
  });
  handle('profile:preview', async (request: { mode: 'git' | 'file'; password: string; repository?: { url: string; branch: string } }) => {
    if (request.mode === 'git' && request.repository) {
      const preview = await svc.previewProfile(request.password, { repo: request.repository });
      svc.setBackupRepository(request.repository);
      return preview;
    }
    if (request.mode !== 'file') throw new Error('请选择备份来源');
    const chosen = await dialog.showOpenDialog({
      title: '选择 AgentHub 加密备份',
      properties: ['openFile'],
      filters: [{ name: 'AgentHub 加密备份', extensions: ['agenthub'] }],
    });
    if (chosen.canceled || !chosen.filePaths.length) return null;
    return svc.previewProfile(request.password, { file: chosen.filePaths[0] });
  });
  handle('profile:restore', (request: { id: string; bind: boolean; installDeps: boolean; updateExisting?: boolean }) =>
    svc.restoreProfile(request.id, request.bind === true, request.installDeps === true, request.updateExisting === true)
  );
  handle('profile:discard', (id: string) => svc.discardPreparedSnapshot(id));
  handle('profile:export', async () => {
    const lockfile = svc.exportProfileLockfile();
    const { canceled, filePath } = await dialog.showSaveDialog({
      title: '导出 AgentHub 环境快照 (不包含密钥)',
      defaultPath: 'agenthub.lock.json',
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (canceled || !filePath) return { canceled: true };
    fs.writeFileSync(filePath, JSON.stringify(lockfile, null, 2), 'utf8');
    return { canceled: false, filePath };
  });
  handle('system:pickDirectory', async () => {
    const res = await dialog.showOpenDialog({
      properties: ['openDirectory', 'createDirectory'],
    });
    return res.canceled ? null : res.filePaths[0] ?? null;
  });
  handle('system:openPath', async (targetPath: string) => {
    if (fs.existsSync(targetPath)) {
      shell.showItemInFolder(targetPath);
    } else {
      const parent = path.dirname(targetPath);
      if (fs.existsSync(parent)) {
        await shell.openPath(parent);
      }
    }
    return true;
  });
}

if (!app.requestSingleInstanceLock()) {
  app.exit(0);
}
app.on('second-instance', () => {
  if (!mainWindow) createWindow();
  else {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
});

app.whenReady().then(async () => {
  if (process.platform === 'darwin') {
    const existingPath = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
    process.env.PATH = [...new Set([...existingPath, '/opt/homebrew/bin', '/usr/local/bin',
      path.join(os.homedir(), '.local', 'bin')])].join(path.delimiter);
  }
  service = await AgentHubService.create({
    hubRoot: getDefaultHubRoot(),
    cipher: createElectronCipher(),
  });
  nativeTheme.themeSource = service.getSettings().appearance ?? 'system';
  nativeTheme.on('updated', () => mainWindow?.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#020617' : '#f6f8fb'));
  registerIpcHandlers(service);
  createWindow();
  createTray();
  dailyMcpTimer = setInterval(() => {
    void checkDailyMcps();
    void checkMonthlyBackup();
  }, 5 * 60_000);
  void checkDailyMcps();
  void checkMonthlyBackup();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('before-quit', () => {
  if (dailyMcpTimer) clearInterval(dailyMcpTimer);
  service?.close();
});
