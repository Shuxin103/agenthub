import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Archive,
  CheckCircle2,
  Download,
  FolderOpen,
  Info,
  RefreshCw,
  ShieldCheck,
  Wrench,
} from 'lucide-react';
import type { BackupEntryDto, OperationLogDto } from '../../shared/types';
import { api } from '../api';
import { FIRST_PAGE, type PageRequest, type PageResult } from '../../shared/pagination';
import { Pagination, usePagination } from '../components/Pagination';
import { useHubStore } from '../store';

export const DoctorPage: React.FC = () => {
  const { doctor, runDoctor, refreshSkills, refreshMcps, refreshRules, pushToast } = useHubStore();
  const [running, setRunning] = useState(false);
  const [snapshots, setSnapshots] = useState<PageResult<BackupEntryDto>>({ ...FIRST_PAGE, total: 0, entries: [] });
  const { items: issues, resetPage: resetIssuesPage, ...issuesPagination } = usePagination(doctor?.issues ?? []);
  const [loadingBackups, setLoadingBackups] = useState(false);
  const backupRequest = useRef(0);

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
  const [logs, setLogs] = useState<OperationLogDto[]>([]);

  const loadAll = async () => {
    setRunning(true);
    try {
      const [, , lg] = await Promise.all([runDoctor(), loadBackups({ page: 0, pageSize: snapshots.pageSize }), api.listLogs(30)]);
      resetIssuesPage();
      setLogs(lg);
    } catch (error) {
      pushToast('error', (error as Error).message);
    } finally {
      setRunning(false);
    }
  };

  useEffect(() => {
    loadAll();
  }, []);

  const handleFix = async (issueId: string) => {
    try {
      await api.fixDoctorIssue(issueId);
      await Promise.all([loadAll(), refreshSkills(), refreshMcps(), refreshRules()]);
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

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-xl font-semibold">健康体检与备份中心</h1>
          <p className="text-xs text-slate-400 mt-1">
            一键检查软链接完整性、MCP 配置一致性、运行时工具链与本地备份快照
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
            onClick={loadAll}
            className="px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-xs font-medium text-white flex items-center gap-1.5"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${running ? 'animate-spin' : ''}`} />
            重新体检
          </button>
        </div>
      </div>

      {/* 健康总览 */}
      {doctor && (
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
      )}

      {/* 问题列表 */}
      <div className="bg-slate-900/60 border border-slate-800 rounded-2xl p-5 space-y-3">
        <div className="text-sm font-semibold flex items-center gap-2">
          <ShieldCheck className="w-4 h-4 text-indigo-400" />
          诊断条目
        </div>
        {!doctor || doctor.issues.length === 0 ? (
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

      {/* 备份快照与审计日志 */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="bg-slate-900/60 border border-slate-800 rounded-2xl p-5 space-y-3">
          <div className="text-sm font-semibold flex items-center gap-2">
            <Archive className="w-4 h-4 text-emerald-400" />
            自动备份快照 ({snapshots.total})
          </div>
          {snapshots.entries.length === 0 ? (
            <div className="text-xs text-slate-500 py-4 text-center">暂无备份快照</div>
          ) : (
            <div key={`${snapshots.page}-${snapshots.pageSize}`} className="space-y-1.5 max-h-60 overflow-y-auto">
              {snapshots.entries.map((b) => (
                <div
                  key={b.fullPath}
                  className="p-2.5 rounded-xl bg-slate-950 border border-slate-800 flex items-center justify-between gap-2 text-xs"
                >
                  <div className="min-w-0">
                    <div className="font-mono text-[11px] text-slate-200 truncate">{b.name}</div>
                    <div className="text-[10px] text-slate-500">
                      {(b.sizeBytes / 1024).toFixed(1)} KB
                    </div>
                  </div>
                  <button
                    onClick={() => api.openPath(b.fullPath)}
                    className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300"
                    title="在 Finder 中打开"
                  >
                    <FolderOpen className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}
          <Pagination label="自动备份快照分页" total={snapshots.total} value={snapshots} onChange={loadBackups} disabled={loadingBackups} />
        </div>

        <div className="bg-slate-900/60 border border-slate-800 rounded-2xl p-5 space-y-3">
          <div className="text-sm font-semibold">最近操作审计日志</div>
          <div className="space-y-1.5 max-h-60 overflow-y-auto">
            {logs.map((log) => (
              <div
                key={log.id}
                className="p-2.5 rounded-xl bg-slate-950 border border-slate-800 text-xs flex items-center justify-between gap-2"
              >
                <div className="min-w-0">
                  <span className="text-[10px] font-mono uppercase px-1.5 py-0.5 rounded bg-slate-800 text-indigo-300 mr-2">
                    {log.action}
                  </span>
                  <span className="text-slate-300 truncate">{log.targetSummary}</span>
                </div>
                <span className="text-[10px] text-slate-500 shrink-0">
                  {new Date(log.createdAt).toLocaleTimeString()}
                </span>
              </div>
            ))}
            {logs.length === 0 && (
              <div className="text-xs text-slate-500 py-4 text-center">暂无操作记录</div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
