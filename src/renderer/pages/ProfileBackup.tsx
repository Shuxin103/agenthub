import React, { useState } from 'react';
import type { SnapshotPreview, SnapshotRestoreResult } from '../../shared/types';
import { api, type SnapshotRequest } from '../api';
import { useHubStore } from '../store';

const inputClass = 'mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm';
const buttonClass = 'rounded-lg bg-slate-800 px-3 py-2 text-xs text-slate-100 hover:bg-slate-700 disabled:opacity-50';

export function ProfileBackup({ firstRun = false }: { firstRun?: boolean }) {
  const { settings, refreshSettings, refreshSkills, refreshMcps, refreshRules, refreshAgents } = useHubStore();
  const [url, setUrl] = useState(settings?.backupRepository?.url ?? '');
  const [branch, setBranch] = useState(settings?.backupRepository?.branch ?? 'agenthub-backup');
  const [password, setPassword] = useState('');
  const [token, setToken] = useState('');
  const [plaintextSkills, setPlaintextSkills] = useState(false);
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [preview, setPreview] = useState<SnapshotPreview | null>(null);
  const [result, setResult] = useState<SnapshotRestoreResult | null>(null);
  const [bind, setBind] = useState(false);
  const [installDeps, setInstallDeps] = useState(false);
  const [updateExisting, setUpdateExisting] = useState(false);

  async function run(label: string, action: () => Promise<void>) {
    setBusy(label);
    setError('');
    setMessage('');
    try {
      await action();
    } catch (problem) {
      setError((problem as Error).message);
    } finally {
      setBusy('');
    }
  }

  function request(mode: 'git' | 'file'): SnapshotRequest {
    return { mode, password, ...(mode === 'git' ? { repository: { url, branch }, plaintextSkills } : {}) };
  }

  async function saveConnection(tokenOverride?: string | null) {
    await api.setBackupRepository({ url, branch, token: tokenOverride === undefined ? token.trim() || undefined : tokenOverride });
    setToken('');
    await refreshSettings();
  }

  async function backup(mode: 'git' | 'file') {
    await run(mode === 'git' ? '正在加密并推送到 Git…' : '正在生成加密备份…', async () => {
      if (mode === 'git') await saveConnection();
      const saved = await api.backupProfile(request(mode));
      if (saved.canceled) return;
      setPassword('');
      await refreshSettings();
      setMessage(saved.commit ? `已推送，提交 ${saved.commit.slice(0, 12)}${plaintextSkills ? `，明文 Skill 文件 ${saved.plaintextFiles ?? 0} 个` : ''}` : '加密备份已保存');
    });
  }

  async function read(mode: 'git' | 'file') {
    await run('正在读取并校验备份…', async () => {
      if (mode === 'git') await saveConnection();
      const next = await api.previewProfile(request(mode));
      if (!next) return;
      setPreview(next);
      setBind(false);
      setInstallDeps(false);
      setUpdateExisting(false);
      setResult(null);
      setPassword('');
      await refreshSettings();
    });
  }

  async function restore() {
    if (!preview) return;
    await run('正在恢复资产与配置，请保持 AgentHub 打开…', async () => {
      const restored = await api.restoreProfile({ id: preview.id, bind, installDeps, updateExisting });
      setPreview(null);
      setResult(restored);
      await Promise.all([refreshSkills(), refreshMcps(), refreshRules(), refreshAgents()]);
    });
  }

  return (
    <section className="space-y-4 rounded-2xl border border-slate-800 bg-slate-900/70 p-5">
      <div>
        <h2 className="text-sm font-semibold">GitHub 同步与本地备份</h2>
        <p className="mt-1 text-xs text-slate-400">
          备份包括托管目录、SQLite 数据库、MCP 凭据和挂载记录。恢复加密数据时使用同一口令。
        </p>
      </div>
      {!preview && !result && (
        <>
          <div className="grid grid-cols-[1fr_12rem] gap-3">
            <label className="text-xs">Git 仓库地址
              <input className={inputClass} value={url} disabled={!!busy} onChange={(e) => setUrl(e.target.value)}
                placeholder="你的用户名/my-backups 或 Git 仓库链接" />
            </label>
            <label className="text-xs">备份分支
              <input className={inputClass} value={branch} disabled={!!busy} onChange={(e) => setBranch(e.target.value)} />
            </label>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <button className={buttonClass} disabled={!!busy} onClick={() => run('正在打开 GitHub…', () => api.openGithubSetup('repository'))}>
              在 GitHub 创建私有仓库
            </button>
            <button className={buttonClass} disabled={!!busy} onClick={() => run('正在打开 GitHub…', () => api.openGithubSetup('token'))}>
              创建 GitHub 访问令牌
            </button>
            <button className={buttonClass} disabled={!!busy || !url.trim() || !branch.trim()}
              onClick={() => run('正在检查仓库读取权限…', async () => {
                await saveConnection();
                await api.testBackupRepository({ url, branch });
                setMessage('仓库可读取，上传权限以实际推送结果为准');
              })}>检查连接</button>
          </div>
          <label className="block text-xs">GitHub 访问令牌
            <input className={inputClass} type="password" value={token} disabled={!!busy} autoComplete="off"
              onChange={(e) => setToken(e.target.value)}
              placeholder={settings?.backupGithubTokenSet ? '已保存，留空继续使用' : '也可使用本机 Git 的授权'} />
          </label>
          <p className="text-xs text-slate-400">
            令牌选中这个仓库，推送需要 Contents 读写，恢复只需读取。备份口令用于加密资料库。
            {settings?.backupGithubTokenSet && (
              <button disabled={!!busy || !url.trim()} className="ml-2 text-indigo-300"
                onClick={() => run('正在清除令牌…', () => saveConnection(null))}>清除令牌</button>
            )}
          </p>
          <label className="block text-xs">备份口令
            <input className={inputClass} type="password" value={password} disabled={!!busy}
              onChange={(e) => setPassword(e.target.value)} autoComplete="off" placeholder="备份至少 12 个字符，恢复时填写原口令" />
          </label>
          {!firstRun && (
            <label className="flex items-start gap-2 text-xs text-slate-300">
              <input type="checkbox" checked={plaintextSkills} disabled={!!busy}
                onChange={(e) => setPlaintextSkills(e.target.checked)} />
              <span>
                选择性加密，普通 Skill 文本上传到 Git 明文目录
                <span className="mt-1 block text-slate-400">
                  数据库、MCP、配置及识别出的凭据始终加密。自定义脚本或文档里的敏感内容请先核对，明文提交会留在 Git 历史中。
                </span>
              </span>
            </label>
          )}
          <div className="flex flex-wrap gap-2">
            {!firstRun && (
              <>
                <button className={buttonClass} disabled={!!busy || !url.trim() || !branch.trim()}
                  onClick={() => run('正在保存…', async () => {
                    await saveConnection();
                    setMessage('Git 仓库设置已保存');
                  })}>保存仓库</button>
                <button className={buttonClass} disabled={!!busy || password.length < 12 || !url.trim() || !branch.trim()}
                  onClick={() => backup('git')}>上传完整备份</button>
                <button className={buttonClass} disabled={!!busy || password.length < 12}
                  onClick={() => backup('file')}>保存备份文件</button>
              </>
            )}
            <button className={buttonClass} disabled={!!busy || !password || !url.trim() || !branch.trim()}
              onClick={() => read('git')}>从 Git 读取备份</button>
            <button className={buttonClass} disabled={!!busy || !password}
              onClick={() => read('file')}>打开备份文件</button>
          </div>
        </>
      )}
      {preview && (
        <div className="space-y-3 rounded-xl border border-slate-700 p-4 text-xs">
          <p>{preview.fullLibrary ? '完整资料库' : '资产快照'} · {new Date(preview.createdAt).toLocaleString()}</p>
          <p>{preview.skills} 个 Skills · {preview.mcps} 个 MCP · {preview.rules} 份全局指令</p>
          <p className="text-slate-400">已有同名资产默认保留。同平台下可恢复 npm 运行目录，Python 或跨平台运行环境按备份版本重建。</p>
          {preview.agents.length > 0 && (
            <label className="flex items-start gap-2">
              <input type="checkbox" checked={bind} disabled={!!busy} onChange={(e) => setBind(e.target.checked)} />
              <span>授权并恢复这些 Agent 的挂载关系<br />{preview.agents.join('、')}</span>
            </label>
          )}
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={installDeps} disabled={!!busy} onChange={(e) => setInstallDeps(e.target.checked)} />
            为恢复的 Skills 安装私有依赖
          </label>
          {!firstRun && (
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={updateExisting} disabled={!!busy}
                onChange={(e) => setUpdateExisting(e.target.checked)} />
              更新同名托管资产及其已有绑定
            </label>
          )}
          <div className="flex gap-2">
            <button className={buttonClass} disabled={!!busy} onClick={restore}>确认恢复</button>
            <button className={buttonClass} disabled={!!busy} onClick={() => run('正在清理…', async () => {
              await api.discardProfile(preview.id);
              setPreview(null);
            })}>取消预览</button>
          </div>
        </div>
      )}
      {result && (
        <div className="space-y-3 text-xs">
          <p>已恢复 {result.restored} 项，保留 {result.skipped} 项已有资产，完成 {result.bindings} 项挂载。</p>
          {result.issues.length > 0 && (
            <details className="text-amber-300">
              <summary>{result.issues.length} 项需要处理</summary>
              <ul className="mt-2 max-h-52 space-y-1 overflow-y-auto">
                {result.issues.map((issue, i) => <li key={i}>{issue}</li>)}
              </ul>
            </details>
          )}
          <button className={buttonClass} disabled={!!busy} onClick={() => {
            if (firstRun) void run('正在完成设置…', async () => {
              await api.updateSettings({ onboardingCompleted: true });
              await refreshSettings();
            });
            else setResult(null);
          }}>{firstRun ? '进入 AgentHub' : '完成'}</button>
        </div>
      )}
      {busy && <p role="status" className="text-xs text-indigo-200">{busy}</p>}
      {message && <p role="status" className="text-xs text-emerald-300">{message}</p>}
      {error && <p role="alert" className="whitespace-pre-wrap break-words text-xs text-rose-300">{error}</p>}
    </section>
  );
}
