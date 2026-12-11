import React, { useState } from 'react';
import { FolderOpen, KeyRound, Monitor, Moon, RotateCcw, Save, Sun } from 'lucide-react';
import type { Appearance } from '../../shared/types';
import { api } from '../api';
import { useHubStore } from '../store';
import { ProfileBackup } from './ProfileBackup';

export const SettingsPage: React.FC = () => {
  const { settings, refreshSettings, pushToast, setActiveTab } = useHubStore();
  const [githubToken, setGithubToken] = useState('');
  const [keepVersions, setKeepVersions] = useState(settings?.keepVersionHistory ?? 3);
  const [autoDeps, setAutoDeps] = useState(settings?.autoInstallSkillDeps ?? true);
  const [saving, setSaving] = useState(false);
  const [changingTheme, setChangingTheme] = useState(false);
  const [changingSnapshotDirectory, setChangingSnapshotDirectory] = useState(false);
  const [runningMonthlyBackup, setRunningMonthlyBackup] = useState(false);

  async function changeTheme(appearance: Appearance) {
    setChangingTheme(true);
    try {
      await api.updateSettings({ appearance });
      await refreshSettings();
    } catch (error) {
      pushToast('error', (error as Error).message);
    } finally {
      setChangingTheme(false);
    }
  }

  async function changeSnapshotDirectory(reset: boolean) {
    setChangingSnapshotDirectory(true);
    try {
      if (reset) await api.resetSnapshotDirectory();
      else if (!await api.chooseSnapshotDirectory()) return;
      await refreshSettings();
      pushToast('success', '自动快照目录已更新');
    } catch (error) {
      pushToast('error', (error as Error).message);
    } finally {
      setChangingSnapshotDirectory(false);
    }
  }

  if (!settings) return null;

  const handleSave = async () => {
    setSaving(true);
    try {
      await api.updateSettings({
        keepVersionHistory: Number(keepVersions) || 3,
        autoInstallSkillDeps: autoDeps,
        ...(githubToken.trim() ? { githubToken: githubToken.trim() } : {}),
      });
      await refreshSettings();
      setGithubToken('');
      pushToast('success', '设置已保存');
    } catch (err) {
      pushToast('error', (err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="max-w-2xl space-y-6">
      <div>
        <h1 className="text-xl font-semibold">系统设置</h1>
        <p className="text-xs text-slate-400 mt-1">管理中央托管目录、更新检查鉴权与版本保留策略</p>
      </div>

      <fieldset className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5">
        <legend className="px-1 text-sm font-semibold">外观</legend>
        <div className="grid grid-cols-3 gap-2">
          {([{ value: 'system', label: '跟随系统', icon: Monitor }, { value: 'light', label: '明亮', icon: Sun },
            { value: 'dark', label: '暗色', icon: Moon }] as const).map(({ value, label, icon: Icon }) => (
            <label key={value} className="flex cursor-pointer items-center justify-center gap-2 rounded-lg border border-slate-700
              bg-slate-800 px-3 py-3 text-sm has-checked:border-indigo-500 has-checked:text-indigo-300 focus-within:ring-2 focus-within:ring-indigo-500">
              <input type="radio" name="appearance" value={value} className="sr-only"
                checked={(settings.appearance ?? 'system') === value} disabled={changingTheme} onChange={() => changeTheme(value)} />
              <Icon size={16} aria-hidden="true" />{label}
            </label>
          ))}
        </div>
      </fieldset>

      <fieldset disabled={changingSnapshotDirectory || runningMonthlyBackup} className="space-y-3 rounded-2xl border border-slate-800 bg-slate-900/70 p-5">
        <legend className="px-1 text-sm font-semibold">自动备份快照（含每月整库备份）</legend>
        <div className="break-all font-mono text-xs text-slate-300" aria-label="当前自动快照目录">
          {settings.snapshotDirectory ?? settings.hubRoot + '/backups'}
        </div>
        <p className="text-xs text-slate-400">
          高风险操作前自动快照与每月整库压缩备份（db.sqlite、settings.json、store/，保留最近 3 份月度包）均保存到此目录，可在健康体检中查看。
        </p>
        <label className="flex items-center gap-2 text-xs text-slate-200 cursor-pointer pt-1">
          <input
            type="checkbox"
            checked={settings.monthlyAutoBackup !== false}
            onChange={async (e) => {
              try {
                await api.updateSettings({ monthlyAutoBackup: e.target.checked });
                await refreshSettings();
                pushToast('success', e.target.checked ? '已开启每月自动整库备份（每 30 天）' : '已关闭每月自动整库备份');
              } catch (err) {
                pushToast('error', (err as Error).message);
              }
            }}
            className="accent-indigo-500"
          />
          每月自动整库备份（每 30 天自动打包一次全部 Skills、MCP 与数据库）
        </label>
        <div className="text-[11px] text-slate-400">
          上次整库备份：
          {settings.lastMonthlyBackupAt
            ? new Date(settings.lastMonthlyBackupAt).toLocaleString()
            : '尚未执行（应用运行后将自动触发）'}
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            className="rounded-lg bg-indigo-600 hover:bg-indigo-500 px-3 py-2 text-xs font-medium text-white disabled:opacity-50"
            onClick={async () => {
              setRunningMonthlyBackup(true);
              try {
                const res = await api.runMonthlyBackupNow();
                await refreshSettings();
                if (res.ran) pushToast('success', `整库备份已完成：${res.backupPath ?? ''}`);
              } catch (error) {
                pushToast('error', `备份失败: ${(error as Error).message}`);
              } finally {
                setRunningMonthlyBackup(false);
              }
            }}
          >
            {runningMonthlyBackup ? '正在打包备份...' : '立即整库备份'}
          </button>
          <button className="rounded-lg bg-slate-800 px-3 py-2 text-xs" onClick={() => changeSnapshotDirectory(false)}>
            更改快照目录
          </button>
          <button className="rounded-lg bg-slate-800 px-3 py-2 text-xs" onClick={async () => {
            try { await api.openSnapshotDirectory(); }
            catch (error) { pushToast('error', (error as Error).message); }
          }}>
            打开快照目录
          </button>
          {settings.snapshotDirectory && (
            <button className="rounded-lg bg-slate-800 px-3 py-2 text-xs" onClick={() => changeSnapshotDirectory(true)}>
              恢复默认快照目录
            </button>
          )}
        </div>
      </fieldset>

      <ProfileBackup />

      <div className="bg-slate-900/70 border border-slate-800 rounded-2xl p-5 space-y-5">
        <div className="flex items-center justify-between">
          <div>
            <div className="text-xs font-medium text-slate-200">中央托管仓库根目录</div>
            <div className="text-xs font-mono text-slate-500 mt-0.5">{settings.hubRoot}</div>
          </div>
          <button
            onClick={() => api.openPath(settings.hubRoot)}
            className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-200 flex items-center gap-1.5"
          >
            <FolderOpen className="w-3.5 h-3.5" /> 打开目录
          </button>
        </div>

        <div className="border-t border-slate-800 pt-4 flex items-start justify-between gap-4">
          <div>
            <h2 className="text-xs font-medium text-slate-200">Skills 更新来源</h2>
            <p className="mt-1 text-xs text-slate-400">在 Skills 列表为每个 Skill 设置仓库、分支和目录。</p>
          </div>
          <button type="button" onClick={() => setActiveTab('skills')}
            className="shrink-0 rounded-lg bg-slate-800 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-700">
            打开 Skills 列表
          </button>
        </div>

        <div className="border-t border-slate-800 pt-4 space-y-2">
          <div className="flex items-center justify-between">
            <label className="text-xs font-medium text-slate-200 flex items-center gap-1.5">
              <KeyRound className="w-3.5 h-3.5 text-indigo-400" />
              GitHub Personal Access Token（可选，存入系统钥匙串）
            </label>
            {settings.githubTokenSet && (
              <button
                onClick={async () => {
                  await api.updateSettings({ githubToken: null });
                  await refreshSettings();
                  pushToast('info', '已清除 GitHub Token');
                }}
                className="text-[11px] text-rose-400 hover:text-rose-300"
              >
                清除已存 Token
              </button>
            )}
          </div>
          <p className="text-[11px] text-slate-400">
            填入后可将 GitHub 检查更新 API 限额从 60 次/小时提升至 5000 次/小时，并支持私有仓库更新检查。
          </p>
          <input
            type="password"
            value={githubToken}
            onChange={(e) => setGithubToken(e.target.value)}
            placeholder={settings.githubTokenSet ? '已安全保存（输入新值以覆盖）' : 'ghp_xxxxxxxxxxxx'}
            className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono"
          />
        </div>

        <div className="border-t border-slate-800 pt-4 grid grid-cols-2 gap-4">
          <div>
            <label className="text-xs font-medium text-slate-200">每个资产保留历史版本数</label>
            <input
              type="number"
              min={1}
              max={20}
              value={keepVersions}
              onChange={(e) => setKeepVersions(Number(e.target.value))}
              className="w-full mt-1.5 px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs"
            />
            <p className="text-[11px] text-slate-500 mt-1">
              设为 1 时：新版本更新成功后自动删除旧版本（更新失败则保留当前版本）
            </p>
          </div>
          <div className="flex items-center pt-5">
            <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={autoDeps}
                onChange={(e) => setAutoDeps(e.target.checked)}
                className="accent-indigo-500"
              />
              安装/升级 Skill 时自动初始化私有依赖 (npm / uv)
            </label>
          </div>
        </div>

        <div className="border-t border-slate-800 pt-4 flex items-center justify-between">
          <button
            onClick={async () => {
              await api.updateSettings({ onboardingCompleted: false });
              await refreshSettings();
            }}
            className="px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-300 flex items-center gap-1.5"
          >
            <RotateCcw className="w-3.5 h-3.5" /> 重新运行首次启动向导
          </button>

          <button
            disabled={saving}
            onClick={handleSave}
            className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-xs font-medium text-white flex items-center gap-1.5"
          >
            <Save className="w-3.5 h-3.5" />
            {saving ? '保存中...' : '保存设置'}
          </button>
        </div>
      </div>
    </div>
  );
};
