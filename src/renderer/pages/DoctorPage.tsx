import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Archive,
  CheckCircle2,
  Download,
  FolderOpen,
  Info,
  Play,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Wrench,
} from 'lucide-react';
import type { BackupEntryDto, OperationLogDto } from '../../shared/types';
import { api } from '../api';
import { FIRST_PAGE, type PageRequest, type PageResult } from '../../shared/pagination';
import { Pagination, usePagination } from '../components/Pagination';
import { useHubStore } from '../store';

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

export const DoctorPage: React.FC = () => {
  const { doctor, runDoctor, refreshSkills, refreshMcps, refreshRules, pushToast, askConfirm } = useHubStore();
  const [running, setRunning] = useState(false);
  const [snapshots, setSnapshots] = useState<PageResult<BackupEntryDto>>({ ...FIRST_PAGE, total: 0, entries: [] });
  const { items: issues, resetPage: resetIssuesPage, ...issuesPagination } = usePagination(doctor?.issues ?? []);
  const [loadingBackups, setLoadingBackups] = useState(false);
  const backupRequest = useRef(0);
  const [logs, setLogs] = useState<OperationLogDto[]>([]);

  // 备份快照多选状态
  const [selectingBackups, setSelectingBackups] = useState(false);
  const [selectedBackups, setSelectedBackups] = useState<Set<string>>(() => new Set());
  const [deletingBackups, setDeletingBackups] = useState(false);

  // 操作审计日志多选状态
  const [selectingLogs, setSelectingLogs] = useState(false);
  const [selectedLogs, setSelectedLogs] = useState<Set<string>>(() => new Set());
  const [deletingLogs, setDeletingLogs] = useState(false);

  async function loadBackups(request: PageRequest) {
    const id = ++backupRequest.current;
    setLoadingBackups(true);
    try {
      const result = await api.listBackupPage(request);
      if (id === backupRequest.current) setSnapshots(result);
    } catch (error) {
      if (id === backupRequest.current) pushToast('error', (error as Error).message);
    } finally {
      if (id === backupRequest.current) setLoadingBackups(false);
    }
  }

  async function loadLogs() {
    try {
      const lg = await api.listLogs(50);
      setLogs(lg);
    } catch (error) {
      pushToast('error', (error as Error).message);
    }
  }

  // 进入页面只加载快照与日志，健康体检改为手动点击触发
  useEffect(() => {
    void Promise.all([loadBackups({ page: 0, pageSize: FIRST_PAGE.pageSize }), loadLogs()]);
  }, []);

  const handleRunDoctor = async () => {
    setRunning(true);
    try {
      await Promise.all([
        runDoctor(),
        loadBackups({ page: snapshots.page, pageSize: snapshots.pageSize }),
        loadLogs(),
      ]);
      resetIssuesPage();
    } catch (error) {
      pushToast('error', (error as Error).message);
    } finally {
      setRunning(false);
    }
  };

  const handleFix = async (issueId: string) => {
    try {
      await api.fixDoctorIssue(issueId);
      await Promise.all([handleRunDoctor(), refreshSkills(), refreshMcps(), refreshRules()]);
      pushToast('success', '已自动修复该项异常');
    } catch (err) {
      pushToast('error', (err as Error).message);
    }
  };

  const handleExportProfile = async () => {
    try {
      const res = await api.exportProfileLockfile();
      if (!res.canceled) {
        pushToast('success', `已导出环境快照至 ${res.filePath}`);
      }
    } catch (err) {
      pushToast('error', (err as Error).message);
    }
  };

  const toggleBackupSelection = (paths: string[], select = true) => {
    setSelectedBackups((prev) => {
      const next = new Set(prev);
      for (const p of paths) {
        if (select) next.add(p);
        else next.delete(p);
      }
      return next;
    });
  };

  const selectAllBackups = async () => {
    try {
      const all = await api.listBackups();
      setSelectedBackups(new Set(all.map((b) => b.fullPath)));
    } catch (err) {
      pushToast('error', (err as Error).message);
    }
  };

  const handleDeleteBackups = async (paths: string[]) => {
    if (!paths.length || deletingBackups) return;
    const confirmed = await askConfirm({
      title: '永久删除备份快照',
      message: `确定永久删除选中的 ${paths.length} 份备份快照？对应的磁盘目录及文件将一并删除且不可恢复。`,
      confirmLabel: '确认永久删除',
      tone: 'danger',
    });
    if (!confirmed) return;
    setDeletingBackups(true);
    try {
      const res = await api.deleteBackups(paths);
      toggleBackupSelection(paths, false);
      const nextPage =
        snapshots.page > 0 && res.deleted >= snapshots.entries.length
          ? Math.max(0, snapshots.page - 1)
          : snapshots.page;
      await Promise.all([loadBackups({ page: nextPage, pageSize: snapshots.pageSize }), loadLogs()]);
      if (res.failed.length === 0) {
        pushToast('success', `已删除 ${res.deleted} 份备份快照，释放 ${formatBytes(res.freedBytes)}`);
        if (selectingBackups && selectedBackups.size <= paths.length) setSelectingBackups(false);
      } else {
        pushToast(
          'error',
          `已删除 ${res.deleted} 份，失败 ${res.failed.length} 份：${res.failed[0]?.error ?? ''}`
        );
      }
    } catch (err) {
      pushToast('error', (err as Error).message);
    } finally {
      setDeletingBackups(false);
    }
  };

  const toggleLogSelection = (ids: string[], select = true) => {
    setSelectedLogs((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        if (select) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  };

  const handleDeleteLogs = async (ids: string[]) => {
    if (!ids.length || deletingLogs) return;
    const confirmed = await askConfirm({
      title: '删除操作审计日志',
      message: `确定删除选中的 ${ids.length} 条操作审计日志？`,
      confirmLabel: '确认删除',
      tone: 'danger',
    });
    if (!confirmed) return;
    setDeletingLogs(true);
    try {
      const res = await api.deleteLogs(ids);
      toggleLogSelection(ids, false);
      await loadLogs();
      pushToast('success', `已删除 ${res.deleted} 条审计日志`);
      if (selectingLogs && selectedLogs.size <= ids.length) setSelectingLogs(false);
    } catch (err) {
      pushToast('error', (err as Error).message);
    } finally {
      setDeletingLogs(false);
    }
  };

  const handleClearAllLogs = async () => {
    if (deletingLogs) return;
    const confirmed = await askConfirm({
      title: '清空操作审计日志',
      message: '确定清空全部历史操作审计日志？此操作不可恢复。',
      confirmLabel: '确认清空',
      tone: 'danger',
    });
    if (!confirmed) return;
    setDeletingLogs(true);
    try {
      const res = await api.clearLogs();
      setSelectedLogs(new Set());
      setSelectingLogs(false);
      await loadLogs();
      pushToast('success', `已清空全部 ${res.deleted} 条审计日志`);
    } catch (err) {
      pushToast('error', (err as Error).message);
    } finally {
      setDeletingLogs(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-xl font-semibold">健康体检与备份中心</h1>
          <p className="text-xs text-slate-400 mt-1">
            手动点击检查软链接完整性、MCP 配置一致性、运行时工具链，并管理本地备份快照与审计日志
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={handleExportProfile}
            className="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs text-slate-200 flex items-center gap-1.5"
          >
            <Download className="w-3.5 h-3.5" />
            导出 Profile 快照
          </button>
          <button
            disabled={running}
            onClick={handleRunDoctor}
            className="px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-xs font-medium text-white flex items-center gap-1.5"
          >
            {running ? (
              <RefreshCw className="w-3.5 h-3.5 animate-spin" />
            ) : doctor ? (
              <RefreshCw className="w-3.5 h-3.5" />
            ) : (
              <Play className="w-3.5 h-3.5" />
            )}
            {running ? '正在体检...' : doctor ? '重新体检' : '开始体检'}
          </button>
        </div>
      </div>

      {/* 健康总览 */}
      {doctor ? (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div className="p-5 rounded-2xl bg-slate-900/80 border border-slate-800 flex items-center gap-4">
            <div
              className={`w-14 h-14 rounded-2xl flex items-center justify-center text-xl font-bold ${
                doctor.score >= 90
                  ? 'bg-emerald-500/15 text-emerald-400 border border-emerald-500/30'
                  : doctor.score >= 70
                    ? 'bg-amber-500/15 text-amber-400 border border-amber-500/30'
                    : 'bg-rose-500/15 text-rose-400 border border-rose-500/30'
              }`}
            >
              {doctor.score}
            </div>
            <div>
              <div className="text-sm font-semibold">环境健康分</div>
              <div className="text-xs text-slate-400 mt-0.5">
                {doctor.issues.length === 0 ? '全部软链与配置完好无损' : `发现 ${doctor.issues.length} 项提示/问题`}
              </div>
              <div className="text-[10px] text-slate-500 mt-0.5">
                检查时间：{new Date(doctor.checkedAt).toLocaleTimeString()}
              </div>
            </div>
          </div>

          <div className="md:col-span-2 p-5 rounded-2xl bg-slate-900/80 border border-slate-800">
            <div className="text-xs font-medium text-slate-400 mb-2.5">本机运行时工具链状态</div>
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-xs">
              {(Object.entries(doctor.runtimes) as Array<[string, string | null]>).map(([k, v]) => (
                <div
                  key={k}
                  className="p-2 rounded-xl bg-slate-950 border border-slate-800 flex flex-col"
                >
                  <span className="font-mono uppercase text-[10px] text-slate-500">{k}</span>
                  <span className={`mt-1 truncate font-medium ${v ? 'text-emerald-400' : 'text-slate-600'}`}>
                    {v ? v.replace(/^[a-zA-Z]+\s+version\s+/i, '') : '未安装'}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>
      ) : (
        <div className="p-6 rounded-2xl bg-slate-900/70 border border-slate-800 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-2xl bg-indigo-500/15 border border-indigo-500/30 flex items-center justify-center text-indigo-400">
              <ShieldCheck className="w-5 h-5" />
            </div>
            <div>
              <div className="text-sm font-semibold text-slate-100">按需执行环境健康体检</div>
              <div className="text-xs text-slate-400 mt-0.5">
                已改为手动触发，避免切换页面时重复扫描磁盘；点击右侧「开始体检」立即检测全部软链、MCP 与工具链。
              </div>
            </div>
          </div>
          <button
            disabled={running}
            onClick={handleRunDoctor}
            className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-xs font-medium text-white flex items-center gap-1.5"
          >
            {running ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
            {running ? '正在体检...' : '开始体检'}
          </button>
        </div>
      )}

      {/* 问题列表（仅在已执行体检后展示明细） */}
      {doctor && (
        <div className="bg-slate-900/60 border border-slate-800 rounded-2xl p-5 space-y-3">
          <div className="text-sm font-semibold flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-indigo-400" />
            诊断条目
          </div>
          {doctor.issues.length === 0 ? (
            <div className="py-6 text-center text-xs text-emerald-400 flex items-center justify-center gap-2">
              <CheckCircle2 className="w-4 h-4" /> 一切健康，未发现断链、冲突或缺失配置！
            </div>
          ) : (
            <div className="space-y-2">
              {issues.map((issue) => (
                <div
                  key={issue.id}
                  className="p-3.5 rounded-xl bg-slate-950 border border-slate-800 flex items-center justify-between gap-3"
                >
                  <div className="flex items-start gap-3">
                    {issue.severity === 'error' ? (
                      <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                    ) : issue.severity === 'warning' ? (
                      <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                    ) : (
                      <Info className="w-4 h-4 text-sky-400 shrink-0 mt-0.5" />
                    )}
                    <div>
                      <div className="text-xs font-medium text-slate-200">{issue.title}</div>
                      <div className="text-[11px] text-slate-400 mt-0.5">{issue.description}</div>
                    </div>
                  </div>
                  {issue.fixable && (
                    <button
                      onClick={() => handleFix(issue.id)}
                      className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-xs text-white flex items-center gap-1 shrink-0"
                    >
                      <Wrench className="w-3 h-3" /> 一键修复
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
          <Pagination label="诊断条目分页" {...issuesPagination} />
        </div>
      )}

      {/* 备份快照与审计日志 */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* 自动备份快照 */}
        <div className="bg-slate-900/60 border border-slate-800 rounded-2xl p-5 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="text-sm font-semibold flex items-center gap-2">
              <Archive className="w-4 h-4 text-emerald-400" />
              自动备份快照 ({snapshots.total})
            </div>
            <button
              disabled={snapshots.total === 0 || deletingBackups}
              onClick={() => {
                if (selectingBackups) setSelectedBackups(new Set());
                setSelectingBackups(!selectingBackups);
              }}
              className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-200 disabled:opacity-40"
            >
              {selectingBackups ? '退出多选' : '批量删除'}
            </button>
          </div>

          {selectingBackups && (
            <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-slate-800 bg-slate-950 p-2 text-[11px]">
              <span className="px-1 text-slate-300 font-medium">已选 {selectedBackups.size}</span>
              <button
                disabled={!snapshots.entries.some((b) => !selectedBackups.has(b.fullPath)) || deletingBackups}
                onClick={() => toggleBackupSelection(snapshots.entries.map((b) => b.fullPath), true)}
                className="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 disabled:opacity-40"
              >
                全选本页
              </button>
              <button
                disabled={snapshots.total === 0 || deletingBackups}
                onClick={selectAllBackups}
                className="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 disabled:opacity-40"
              >
                全选全部 ({snapshots.total})
              </button>
              <button
                disabled={selectedBackups.size === 0 || deletingBackups}
                onClick={() => setSelectedBackups(new Set())}
                className="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-400 disabled:opacity-40"
              >
                清空
              </button>
              <button
                disabled={selectedBackups.size === 0 || deletingBackups}
                onClick={() => handleDeleteBackups([...selectedBackups])}
                className="ml-auto px-2.5 py-1 rounded bg-rose-600 hover:bg-rose-500 text-white flex items-center gap-1 disabled:opacity-40"
              >
                <Trash2 className="w-3 h-3" />
                {deletingBackups ? '删除中...' : `删除快照及文件 (${selectedBackups.size})`}
              </button>
            </div>
          )}

          {snapshots.entries.length === 0 ? (
            <div className="text-xs text-slate-500 py-4 text-center">暂无备份快照</div>
          ) : (
            <div key={`${snapshots.page}-${snapshots.pageSize}`} className="space-y-1.5 max-h-64 overflow-y-auto">
              {snapshots.entries.map((b) => {
                const checked = selectedBackups.has(b.fullPath);
                return (
                  <div
                    key={b.fullPath}
                    className={`p-2.5 rounded-xl border flex items-center justify-between gap-2 text-xs ${
                      checked
                        ? 'bg-rose-950/20 border-rose-500/40'
                        : 'bg-slate-950 border-slate-800'
                    }`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      {selectingBackups && (
                        <input
                          type="checkbox"
                          aria-label={`选择备份快照 ${b.name}`}
                          checked={checked}
                          onChange={(e) => toggleBackupSelection([b.fullPath], e.target.checked)}
                          className="size-3.5 shrink-0 accent-rose-500"
                        />
                      )}
                      <div className="min-w-0">
                        <div className="font-mono text-[11px] text-slate-200 truncate">{b.name}</div>
                        <div className="text-[10px] text-slate-500">{formatBytes(b.sizeBytes)}</div>
                      </div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        onClick={() => api.openPath(b.fullPath)}
                        className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300"
                        title="在 Finder 中打开"
                      >
                        <FolderOpen className="w-3.5 h-3.5" />
                      </button>
                      <button
                        disabled={deletingBackups}
                        onClick={() => handleDeleteBackups([b.fullPath])}
                        className="p-1.5 rounded-lg bg-slate-800 hover:bg-rose-500/20 text-slate-400 hover:text-rose-400 disabled:opacity-40"
                        title="删除该备份快照及磁盘文件"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
          <Pagination label="自动备份快照分页" total={snapshots.total} value={snapshots} onChange={loadBackups} disabled={loadingBackups} />
        </div>

        {/* 最近操作审计日志 */}
        <div className="bg-slate-900/60 border border-slate-800 rounded-2xl p-5 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="text-sm font-semibold">最近操作审计日志 ({logs.length})</div>
            <button
              disabled={logs.length === 0 || deletingLogs}
              onClick={() => {
                if (selectingLogs) setSelectedLogs(new Set());
                setSelectingLogs(!selectingLogs);
              }}
              className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-200 disabled:opacity-40"
            >
              {selectingLogs ? '退出多选' : '批量删除'}
            </button>
          </div>

          {selectingLogs && (
            <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-slate-800 bg-slate-950 p-2 text-[11px]">
              <span className="px-1 text-slate-300 font-medium">已选 {selectedLogs.size}</span>
              <button
                disabled={!logs.some((l) => !selectedLogs.has(l.id)) || deletingLogs}
                onClick={() => toggleLogSelection(logs.map((l) => l.id), true)}
                className="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 disabled:opacity-40"
              >
                全选当前 ({logs.length})
              </button>
              <button
                disabled={selectedLogs.size === 0 || deletingLogs}
                onClick={() => setSelectedLogs(new Set())}
                className="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-400 disabled:opacity-40"
              >
                清空
              </button>
              <button
                disabled={deletingLogs}
                onClick={handleClearAllLogs}
                className="px-2 py-1 rounded bg-slate-800 hover:bg-rose-500/20 text-rose-300 disabled:opacity-40"
              >
                清空全部历史
              </button>
              <button
                disabled={selectedLogs.size === 0 || deletingLogs}
                onClick={() => handleDeleteLogs([...selectedLogs])}
                className="ml-auto px-2.5 py-1 rounded bg-rose-600 hover:bg-rose-500 text-white flex items-center gap-1 disabled:opacity-40"
              >
                <Trash2 className="w-3 h-3" />
                {deletingLogs ? '删除中...' : `删除选中 (${selectedLogs.size})`}
              </button>
            </div>
          )}

          <div className="space-y-1.5 max-h-64 overflow-y-auto">
            {logs.map((log) => {
              const checked = selectedLogs.has(log.id);
              return (
                <div
                  key={log.id}
                  className={`p-2.5 rounded-xl border text-xs flex items-center justify-between gap-2 ${
                    checked
                      ? 'bg-rose-950/20 border-rose-500/40'
                      : 'bg-slate-950 border-slate-800'
                  }`}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    {selectingLogs && (
                      <input
                        type="checkbox"
                        aria-label={`选择日志 ${log.targetSummary}`}
                        checked={checked}
                        onChange={(e) => toggleLogSelection([log.id], e.target.checked)}
                        className="size-3.5 shrink-0 accent-rose-500"
                      />
                    )}
                    <div className="min-w-0 truncate">
                      <span className="text-[10px] font-mono uppercase px-1.5 py-0.5 rounded bg-slate-800 text-indigo-300 mr-2">
                        {log.action}
                      </span>
                      <span className="text-slate-300">{log.targetSummary}</span>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <span className="text-[10px] text-slate-500">
                      {new Date(log.createdAt).toLocaleTimeString()}
                    </span>
                    <button
                      disabled={deletingLogs}
                      onClick={() => handleDeleteLogs([log.id])}
                      className="p-1 rounded-lg bg-slate-800 hover:bg-rose-500/20 text-slate-400 hover:text-rose-400 disabled:opacity-40"
                      title="删除该条日志"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                </div>
              );
            })}
            {logs.length === 0 && (
              <div className="text-xs text-slate-500 py-4 text-center">暂无操作记录</div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
