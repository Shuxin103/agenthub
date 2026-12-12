import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  GitMerge,
  Loader2,
  RefreshCw,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import type {
  MergeDuplicateSkillPlan,
  MergeDuplicateSkillsResult,
  ScanDuplicateSkillsResponse,
  SkillDuplicateGroupDto,
} from '../../shared/types';
import { api } from '../api';
import { Pagination, usePagination } from './Pagination';
import { useHubStore } from '../store';

interface Props {
  open: boolean;
  onClose: () => void;
  onMerged: () => Promise<void>;
}

type FilterMode = 'all' | 'exact' | 'diff';

export const SkillDedupeModal: React.FC<Props> = ({ open, onClose, onMerged }) => {
  const { pushToast, askConfirm } = useHubStore();
  const [scanning, setScanning] = useState(false);
  const [merging, setMerging] = useState(false);
  const [report, setReport] = useState<ScanDuplicateSkillsResponse | null>(null);
  const [result, setResult] = useState<MergeDuplicateSkillsResult | null>(null);
  const [filterMode, setFilterMode] = useState<FilterMode>('all');
  const [query, setQuery] = useState('');
  const [selectedGroups, setSelectedGroups] = useState<Set<string>>(() => new Set());
  const [primaryByGroup, setPrimaryByGroup] = useState<Record<string, string>>({});

  const runScan = async () => {
    setScanning(true);
    setResult(null);
    try {
      const res = await api.scanDuplicateSkills();
      setReport(res);
      const nextPrimary: Record<string, string> = {};
      const nextSelected = new Set<string>();
      for (const g of res.groups) {
        nextPrimary[g.id] = g.recommendedPrimaryId;
        // 默认只自动勾选 100% 同内容无损组，差异组由用户手动确认
        if (g.kind === 'exact_content') {
          nextSelected.add(g.id);
        }
      }
      setPrimaryByGroup(nextPrimary);
      setSelectedGroups(nextSelected);
    } catch (err) {
      pushToast('error', `扫描重复 Skills 失败: ${(err as Error).message}`);
    } finally {
      setScanning(false);
    }
  };

  useEffect(() => {
    if (open) {
      runScan();
    } else {
      setQuery('');
      setFilterMode('all');
      setResult(null);
    }
  }, [open]);

  const filteredGroups = useMemo(() => {
    if (!report) return [];
    const q = query.trim().toLowerCase();
    return report.groups.filter((g) => {
      if (filterMode === 'exact' && g.kind !== 'exact_content') return false;
      if (filterMode === 'diff' && g.kind === 'exact_content') return false;
      if (!q) return true;
      return (
        g.baseName.toLowerCase().includes(q) ||
        g.members.some(
          (m) =>
            m.slug.toLowerCase().includes(q) ||
            m.displayName.toLowerCase().includes(q) ||
            (m.sourceUrl ?? '').toLowerCase().includes(q)
        )
      );
    });
  }, [report, filterMode, query]);

  const { items: pageGroups, resetPage, ...pagination } = usePagination(filteredGroups);

  const selectedStats = useMemo(() => {
    if (!report) return { groups: 0, redundant: 0 };
    let groups = 0;
    let redundant = 0;
    for (const g of report.groups) {
      if (!selectedGroups.has(g.id)) continue;
      groups++;
      redundant += g.members.length - 1;
    }
    return { groups, redundant };
  }, [report, selectedGroups]);

  if (!open) return null;

  const toggleGroup = (id: string) => {
    setSelectedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectAllExact = () => {
    if (!report) return;
    setSelectedGroups(new Set(report.groups.filter((g) => g.kind === 'exact_content').map((g) => g.id)));
  };

  const handleMerge = async () => {
    if (!report || selectedStats.groups === 0) return;
    const plans: MergeDuplicateSkillPlan[] = [];
    let hasDiffSelected = false;
    for (const g of report.groups) {
      if (!selectedGroups.has(g.id)) continue;
      if (g.kind !== 'exact_content') hasDiffSelected = true;
      const primaryAssetId = primaryByGroup[g.id] || g.recommendedPrimaryId;
      const duplicateAssetIds = g.members
        .map((m) => m.assetId)
        .filter((id) => id !== primaryAssetId);
      if (duplicateAssetIds.length > 0) {
        plans.push({ primaryAssetId, duplicateAssetIds });
      }
    }
    if (plans.length === 0) return;

    const confirmMsg = hasDiffSelected
      ? `确定合并选中的 ${plans.length} 组（共清理 ${selectedStats.redundant} 个重复副本）？其中包含存在内容差异的组，合并后将统一指向你勾选的主版本，各 Agent 软链目录名保持不变。`
      : `确定合并选中的 ${plans.length} 组同内容 Skills（共清理 ${selectedStats.redundant} 个冗余副本）？各 Agent 目录下的软链将原子重指到同一份共享文件，不影响使用。`;
    const confirmed = await askConfirm({
      title: '确认合并重复 Skills',
      message: confirmMsg,
      confirmLabel: '确认合并',
      tone: hasDiffSelected ? 'danger' : 'default',
    });
    if (!confirmed) return;

    setMerging(true);
    try {
      const res = await api.mergeDuplicateSkills(plans);
      setResult(res);
      await onMerged();
      pushToast(
        res.errors.length === 0 ? 'success' : 'info',
        `已合并 ${res.mergedGroups} 组，清理 ${res.removedSkills} 个重复副本，迁移 ${res.repointedBindings} 个 Agent 绑定`
      );
      await runScan();
      setResult(res);
    } catch (err) {
      pushToast('error', `合并失败: ${(err as Error).message}`);
    } finally {
      setMerging(false);
    }
  };

  const badgeForKind = (kind: SkillDuplicateGroupDto['kind']) => {
    if (kind === 'exact_content') {
      return (
        <span className="px-2 py-0.5 rounded-md text-[10px] font-medium bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
          内容 100% 一致 · 无损合并
        </span>
      );
    }
    if (kind === 'same_source') {
      return (
        <span className="px-2 py-0.5 rounded-md text-[10px] font-medium bg-amber-500/15 text-amber-300 border border-amber-500/30">
          同上游源 · 版本有差异
        </span>
      );
    }
    return (
      <span className="px-2 py-0.5 rounded-md text-[10px] font-medium bg-rose-500/15 text-rose-300 border border-rose-500/30">
        同名不同内容 · 需人工确认
      </span>
    );
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="w-full max-w-4xl max-h-[88vh] flex flex-col rounded-2xl bg-slate-900 border border-slate-800 shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-slate-100 flex items-center gap-2">
              <GitMerge className="w-4 h-4 text-amber-400" />
              本地 Skills 去重整理
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              同内容或同源的多个副本合并为同一份托管文件，所有 Agent 软链接自动原子重指（不改变各 Agent 目录名）
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              disabled={scanning || merging}
              onClick={runScan}
              className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-200 flex items-center gap-1.5 disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${scanning ? 'animate-spin' : ''}`} />
              重新扫描
            </button>
            <button
              disabled={merging}
              onClick={onClose}
              className="p-1.5 rounded-lg hover:bg-slate-800 text-slate-400 hover:text-slate-200"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Summary & Controls */}
        <div className="px-5 py-3 border-b border-slate-800/80 bg-slate-950/50 space-y-3">
          {report && (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
              <div className="p-2.5 rounded-xl bg-slate-900 border border-slate-800">
                <div className="text-[10px] text-slate-500">当前托管总数</div>
                <div className="text-base font-semibold text-slate-100 mt-0.5">{report.totalSkills}</div>
              </div>
              <div className="p-2.5 rounded-xl bg-slate-900 border border-emerald-500/25">
                <div className="text-[10px] text-emerald-400/80">内容一致可无损合并</div>
                <div className="text-base font-semibold text-emerald-300 mt-0.5">{report.exactGroupCount} 组</div>
              </div>
              <div className="p-2.5 rounded-xl bg-slate-900 border border-amber-500/25">
                <div className="text-[10px] text-amber-400/80">同源 / 同名有差异</div>
                <div className="text-base font-semibold text-amber-300 mt-0.5">
                  {report.sameSourceGroupCount + report.diffContentGroupCount} 组
                </div>
              </div>
              <div className="p-2.5 rounded-xl bg-slate-900 border border-indigo-500/25">
                <div className="text-[10px] text-indigo-400/80">预计可清理冗余副本</div>
                <div className="text-base font-semibold text-indigo-300 mt-0.5">{report.redundantCount} 个</div>
              </div>
            </div>
          )}

          {result && (
            <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-xs text-emerald-200 space-y-1">
              <div className="flex items-center gap-1.5 font-medium">
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                本次合并完成：合并 {result.mergedGroups} 组，清理 {result.removedSkills} 个冗余副本，迁移{' '}
                {result.repointedBindings} 个 Agent 绑定
                {result.inheritedSources > 0 ? `，自动继承 ${result.inheritedSources} 个上游来源` : ''}
              </div>
              {result.errors.length > 0 && (
                <div className="text-[11px] text-amber-300">
                  有 {result.errors.length} 项跳过/失败：{result.errors.slice(0, 3).join('；')}
                </div>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              {(
                [
                  ['all', `全部 (${report?.groups.length ?? 0})`],
                  ['exact', `内容一致 (${report?.exactGroupCount ?? 0})`],
                  [
                    'diff',
                    `存在差异 (${(report?.sameSourceGroupCount ?? 0) + (report?.diffContentGroupCount ?? 0)})`,
                  ],
                ] as Array<[FilterMode, string]>
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  onClick={() => {
                    setFilterMode(mode);
                    resetPage();
                  }}
                  className={`px-2.5 py-1 rounded-lg text-xs border transition ${
                    filterMode === mode
                      ? 'bg-indigo-500/20 border-indigo-500/40 text-indigo-200 font-medium'
                      : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="relative w-56">
              <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  resetPage();
                }}
                placeholder="筛选 Skill 名称或来源..."
                className="w-full pl-8 pr-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
              />
            </div>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-3">
          {scanning ? (
            <div className="py-16 flex flex-col items-center justify-center gap-2 text-xs text-slate-400">
              <Loader2 className="w-5 h-5 animate-spin text-indigo-400" />
              正在比对本地 Skills 目录内容哈希与上游来源...
            </div>
          ) : !report || filteredGroups.length === 0 ? (
            <div className="py-14 flex flex-col items-center justify-center gap-2 text-xs text-emerald-400">
              <CheckCircle2 className="w-6 h-6" />
              {report && report.groups.length === 0
                ? '太干净了！本地没有发现任何重复的 Skills。'
                : '当前筛选条件下没有匹配的重复组。'}
            </div>
          ) : (
            pageGroups.map((group) => {
              const checked = selectedGroups.has(group.id);
              const selectedPrimaryId = primaryByGroup[group.id] || group.recommendedPrimaryId;
              return (
                <div
                  key={group.id}
                  className={`p-4 rounded-xl border transition space-y-2.5 ${
                    checked
                      ? 'bg-slate-950/90 border-indigo-500/40'
                      : 'bg-slate-950/50 border-slate-800'
                  }`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <label className="flex items-start gap-2.5 cursor-pointer min-w-0">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleGroup(group.id)}
                        className="mt-1 rounded border-slate-700 bg-slate-900 text-indigo-500"
                      />
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-xs font-semibold text-slate-100">{group.baseName}</span>
                          {badgeForKind(group.kind)}
                          <span className="text-[11px] text-slate-400">
                            共 {group.members.length} 份 → 合并为 1 份
                          </span>
                        </div>
                        <div className="text-[11px] text-slate-400 mt-0.5">{group.reason}</div>
                        {group.inheritedSourceUrl && (
                          <div className="text-[11px] text-emerald-300/90 mt-0.5 flex items-center gap-1">
                            <Sparkles className="w-3 h-3" />
                            合并后主条目将自动继承上游来源：{group.inheritedSourceUrl}
                          </div>
                        )}
                      </div>
                    </label>
                  </div>

                  {/* Members */}
                  <div className="pl-6 space-y-1.5">
                    {group.members.map((m) => {
                      const isPrimary = m.assetId === selectedPrimaryId;
                      return (
                        <label
                          key={m.assetId}
                          className={`flex items-center justify-between gap-3 p-2.5 rounded-lg border text-xs cursor-pointer transition ${
                            isPrimary
                              ? 'bg-indigo-500/10 border-indigo-500/40 text-slate-100'
                              : 'bg-slate-900/70 border-slate-800/80 text-slate-300 hover:border-slate-700'
                          }`}
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <input
                              type="radio"
                              name={`primary-${group.id}`}
                              checked={isPrimary}
                              onChange={() =>
                                setPrimaryByGroup((prev) => ({ ...prev, [group.id]: m.assetId }))
                              }
                            />
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <span className="font-mono font-medium">{m.slug}</span>
                                {isPrimary && (
                                  <span className="px-1.5 py-0.5 rounded text-[10px] bg-indigo-500/25 text-indigo-200">
                                    保留为主文件
                                  </span>
                                )}
                                <span className="px-1.5 py-0.5 rounded text-[10px] bg-slate-800 text-slate-400 uppercase">
                                  {m.sourceType}
                                </span>
                                <span className="font-mono text-[10px] text-slate-500">
                                  #{m.contentHash.slice(0, 8)}
                                </span>
                                {m.isDirty && (
                                  <span className="px-1.5 py-0.5 rounded text-[10px] bg-amber-500/20 text-amber-300 flex items-center gap-0.5">
                                    <AlertTriangle className="w-2.5 h-2.5" /> 本地修改
                                  </span>
                                )}
                              </div>
                              {m.sourceUrl && (
                                <div className="text-[10px] text-slate-500 truncate mt-0.5">
                                  {m.sourceUrl}
                                  {m.sourceSubpath ? ` (${m.sourceSubpath})` : ''}
                                </div>
                              )}
                            </div>
                          </div>

                          <div className="flex items-center gap-1 shrink-0 flex-wrap justify-end">
                            {m.bindings.map((b) => (
                              <span
                                key={`${b.agentId}:${b.targetPath}`}
                                className="px-2 py-0.5 rounded-md text-[10px] bg-slate-800 text-slate-300 border border-slate-700/70"
                                title={b.targetPath}
                              >
                                {b.agentId}
                              </span>
                            ))}
                            {m.bindings.length === 0 && (
                              <span className="text-[10px] text-slate-500">未挂载</span>
                            )}
                          </div>
                        </label>
                      );
                    })}
                  </div>
                </div>
              );
            })
          )}
          {filteredGroups.length > 0 && <Pagination label="重复组分页" {...pagination} />}
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 border-t border-slate-800 bg-slate-950/70 flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-2 text-xs">
            <button
              disabled={!report || report.exactGroupCount === 0 || merging}
              onClick={selectAllExact}
              className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 disabled:opacity-40"
            >
              全选无损一致组 ({report?.exactGroupCount ?? 0})
            </button>
            <button
              disabled={selectedGroups.size === 0 || merging}
              onClick={() => setSelectedGroups(new Set())}
              className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-400 hover:text-slate-200 disabled:opacity-40"
            >
              清空选择
            </button>
          </div>

          <div className="flex items-center gap-2">
            <button
              disabled={merging}
              onClick={onClose}
              className="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs text-slate-200"
            >
              关闭
            </button>
            <button
              disabled={merging || scanning || selectedStats.groups === 0}
              onClick={handleMerge}
              className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-xs font-medium text-white flex items-center gap-1.5"
            >
              {merging ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  正在合并去重...
                </>
              ) : (
                <>
                  <GitMerge className="w-3.5 h-3.5" />
                  一键合并选中（{selectedStats.groups} 组，清理 {selectedStats.redundant} 个副本）
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
