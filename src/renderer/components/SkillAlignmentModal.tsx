import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  GitBranch,
  Link2,
  Loader2,
  RefreshCw,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import type {
  ApplySkillAlignmentItem,
  SkillAlignmentHintsDto,
  SkillAlignmentPreviewDto,
} from '../../shared/types';
import { api } from '../api';
import { useHubStore } from '../store';

interface SkillAlignmentModalProps {
  open: boolean;
  onClose: () => void;
  initialRepos?: string[];
  onAligned: () => Promise<void>;
}

export const SkillAlignmentModal: React.FC<SkillAlignmentModalProps> = ({
  open,
  onClose,
  initialRepos,
  onAligned,
}) => {
  const { settings, pushToast, setActiveTab } = useHubStore();

  const [step, setStep] = useState<'select' | 'preview'>('select');
  const [loadingHints, setLoadingHints] = useState(false);
  const [hints, setHints] = useState<SkillAlignmentHintsDto | null>(null);
  const [selectedRepos, setSelectedRepos] = useState<Set<string>>(new Set());
  const [customReposText, setCustomReposText] = useState('');
  const [includeLockfiles, setIncludeLockfiles] = useState(true);

  const [scanning, setScanning] = useState(false);
  const [preview, setPreview] = useState<SkillAlignmentPreviewDto | null>(null);
  const [checkedAssetIds, setCheckedAssetIds] = useState<Set<string>>(new Set());
  const [candidateChoice, setCandidateChoice] = useState<Record<string, number>>({});
  const [filterText, setFilterText] = useState('');
  const [applying, setApplying] = useState(false);

  useEffect(() => {
    if (!open) return;
    setStep('select');
    setPreview(null);
    setFilterText('');
    setIncludeLockfiles(true);

    const load = async () => {
      setLoadingHints(true);
      try {
        const data = await api.discoverSkillAlignmentHints();
        setHints(data);
        if (initialRepos && initialRepos.length > 0) {
          setSelectedRepos(new Set(initialRepos));
          setCustomReposText(initialRepos.join('\n'));
        } else {
          // 默认勾选前 15 个本机最常引用的仓库（控制在轻量 API 额度内）
          setSelectedRepos(new Set(data.suggestedRepos.slice(0, 15).map((r) => r.fullName)));
          setCustomReposText('');
        }
      } catch (err) {
        pushToast('error', (err as Error).message);
      } finally {
        setLoadingHints(false);
      }
    };
    void load();
  }, [open, initialRepos?.join(',')]);

  const filteredMatches = useMemo(() => {
    if (!preview) return [];
    const q = filterText.trim().toLowerCase();
    if (!q) return preview.matches;
    return preview.matches.filter((m) => {
      const cand = m.candidates[candidateChoice[m.assetId] ?? 0];
      return (
        m.slug.toLowerCase().includes(q) ||
        m.displayName.toLowerCase().includes(q) ||
        cand.repoFullName.toLowerCase().includes(q) ||
        cand.subpath.toLowerCase().includes(q)
      );
    });
  }, [preview, filterText, candidateChoice]);

  if (!open) return null;

  const collectRepos = (): string[] => {
    const manual = customReposText
      .split(/[\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    return Array.from(new Set([...Array.from(selectedRepos), ...manual]));
  };

  const handleRunPreview = async () => {
    const repos = collectRepos();
    if (repos.length === 0 && !includeLockfiles) {
      pushToast('info', '请至少选择一个 GitHub 仓库或勾选本机锁文件');
      return;
    }
    setScanning(true);
    try {
      const res = await api.previewGitHubSkillAlignment({
        repos,
        includeLockfiles,
        includeAlreadyBound: false,
      });
      setPreview(res);
      const autoChecked = new Set<string>();
      const initChoice: Record<string, number> = {};
      for (const m of res.matches) {
        initChoice[m.assetId] = 0;
        const top = m.candidates[0];
        if (top && (top.confidence === 'exact' || top.confidence === 'high')) {
          autoChecked.add(m.assetId);
        }
      }
      setCandidateChoice(initChoice);
      setCheckedAssetIds(autoChecked);
      setStep('preview');
    } catch (err) {
      pushToast('error', (err as Error).message);
    } finally {
      setScanning(false);
    }
  };

  const handleApply = async () => {
    if (!preview || checkedAssetIds.size === 0) return;
    setApplying(true);
    try {
      const items: ApplySkillAlignmentItem[] = [];
      for (const m of preview.matches) {
        if (!checkedAssetIds.has(m.assetId)) continue;
        const cand = m.candidates[candidateChoice[m.assetId] ?? 0];
        if (!cand) continue;
        items.push({
          assetId: m.assetId,
          sourceUrl: cand.repoUrl,
          sourceRef: cand.branch,
          sourceSubpath: cand.subpath || undefined,
        });
      }
      const res = await api.applyGitHubSkillAlignment(items);
      await onAligned();
      if (res.failed.length > 0) {
        pushToast(
          'info',
          `已同步 ${res.updatedCount} 个 Skills 的更新来源（${res.failed.length} 个失败）`
        );
      } else {
        pushToast(
          'success',
          `已成功为 ${res.updatedCount} 个本地 Skills 对齐并同步 GitHub 更新链接！现在可点「检查全部更新」查看上游版本`
        );
      }
      onClose();
    } catch (err) {
      pushToast('error', (err as Error).message);
    } finally {
      setApplying(false);
    }
  };

  const exactCount = preview?.matches.filter((m) => m.candidates[0]?.confidence === 'exact').length ?? 0;
  const highCount = preview?.matches.filter((m) => m.candidates[0]?.confidence === 'high').length ?? 0;
  const mediumCount = preview?.matches.filter((m) => m.candidates[0]?.confidence === 'medium').length ?? 0;

  return (
    <div className="fixed inset-0 bg-black/75 flex items-center justify-center z-50 p-4">
      <div className="bg-slate-900 border border-slate-700 rounded-2xl max-w-4xl w-full max-h-[88vh] flex flex-col overflow-hidden">
        {/* 头部 */}
        <div className="p-5 border-b border-slate-800 flex items-center justify-between gap-3 shrink-0">
          <div>
            <h3 className="text-base font-semibold flex items-center gap-2">
              <Link2 className="w-4 h-4 text-emerald-400" />
              本地 Skills 批量对齐 GitHub 更新来源
            </h3>
            <p className="text-xs text-slate-400 mt-0.5">
              只同步 GitHub 仓库与子路径更新链接，绝不改动或覆盖你本机已有的 Skill 文件
            </p>
          </div>
          <button onClick={onClose} className="text-slate-400 hover:text-white">
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Step 1: 选择仓库与线索 */}
        {step === 'select' && (
          <>
            <div className="flex-1 overflow-y-auto p-5 space-y-4">
              {loadingHints ? (
                <div className="py-12 text-center text-xs text-slate-400 inline-flex items-center gap-2 w-full justify-center">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  正在离线扫描本机 Skills 与锁文件中的 GitHub 线索...
                </div>
              ) : (
                <>
                  <div className="p-3.5 rounded-xl bg-indigo-500/10 border border-indigo-500/25 flex items-center justify-between flex-wrap gap-2 text-xs">
                    <div className="text-indigo-200">
                      当前共有 <strong className="text-white">{hints?.unboundSkillsCount ?? 0}</strong> 个未绑定上游的本地 Skills，离线挖出{' '}
                      <strong className="text-white">{hints?.suggestedRepos.length ?? 0}</strong> 个相关 GitHub 仓库与{' '}
                      <strong className="text-white">{hints?.lockfileEntriesCount ?? 0}</strong> 条本机锁文件精确记录。
                    </div>
                    {!settings?.githubTokenSet && (
                      <button
                        onClick={() => {
                          onClose();
                          setActiveTab('settings');
                        }}
                        className="text-amber-300 hover:underline text-[11px]"
                      >
                        建议填 GitHub Token 防止多仓库限流 →
                      </button>
                    )}
                  </div>

                  {/* 本机锁文件选项 */}
                  <label className="p-3 rounded-xl bg-slate-950/70 border border-slate-800 flex items-center justify-between cursor-pointer">
                    <div className="flex items-center gap-2.5">
                      <input
                        type="checkbox"
                        checked={includeLockfiles}
                        onChange={(e) => setIncludeLockfiles(e.target.checked)}
                        className="accent-emerald-500"
                      />
                      <div>
                        <div className="text-xs font-medium text-slate-200">
                          包含本机 Skills 锁文件（~/.agents/.skill-lock.json 等）
                        </div>
                        <div className="text-[11px] text-slate-500">
                          100% 精确匹配（当前检测到 {hints?.lockfileEntriesCount ?? 0} 条记录，无需额外网络请求）
                        </div>
                      </div>
                    </div>
                    <span className="text-[10px] px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-300">
                      精确来源
                    </span>
                  </label>

                  {/* 离线发现的推荐仓库 */}
                  {hints && hints.suggestedRepos.length > 0 && (
                    <div className="space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-medium text-slate-300">
                          从你本机 SKILL.md 中自动发现的 GitHub 仓库（勾选要扫描对齐的仓库）：
                        </span>
                        <div className="flex items-center gap-2 text-[11px]">
                          <button
                            onClick={() =>
                              setSelectedRepos(new Set(hints.suggestedRepos.map((r) => r.fullName)))
                            }
                            className="text-indigo-300 hover:text-indigo-200"
                          >
                            全选 ({hints.suggestedRepos.length})
                          </button>
                          <button
                            onClick={() => setSelectedRepos(new Set())}
                            className="text-slate-400 hover:text-slate-200"
                          >
                            清空
                          </button>
                        </div>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-56 overflow-y-auto pr-1">
                        {hints.suggestedRepos.map((repo) => {
                          const checked = selectedRepos.has(repo.fullName);
                          return (
                            <label
                              key={repo.fullName}
                              className={`p-2.5 rounded-xl border flex items-center justify-between gap-2 cursor-pointer text-xs ${
                                checked
                                  ? 'bg-indigo-500/15 border-indigo-500/45 text-slate-100'
                                  : 'bg-slate-950/60 border-slate-800 text-slate-400 hover:border-slate-700'
                              }`}
                            >
                              <span className="flex items-center gap-2 min-w-0">
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={() =>
                                    setSelectedRepos((prev) => {
                                      const next = new Set(prev);
                                      if (checked) next.delete(repo.fullName);
                                      else next.add(repo.fullName);
                                      return next;
                                    })
                                  }
                                  className="accent-indigo-500 shrink-0"
                                />
                                <span className="font-mono truncate">{repo.fullName}</span>
                              </span>
                              <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-400 shrink-0">
                                {repo.fromLockfile ? '锁文件' : `提及 ${repo.mentionCount}`}
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* 手动粘贴更多仓库 */}
                  <div className="space-y-1.5">
                    <label className="text-xs font-medium text-slate-300">
                      手动补充 GitHub 仓库（每行一个，支持 owner/repo 或完整 URL）：
                    </label>
                    <textarea
                      rows={4}
                      value={customReposText}
                      onChange={(e) => setCustomReposText(e.target.value)}
                      placeholder={'anthropics/skills\nopenai/skills\nhttps://github.com/vercel-labs/agent-skills'}
                      className="w-full p-3 rounded-xl bg-slate-950 border border-slate-800 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-500"
                    />
                  </div>
                </>
              )}
            </div>

            <div className="p-4 border-t border-slate-800 flex items-center justify-between shrink-0">
              <span className="text-xs text-slate-400">
                已选 {collectRepos().length} 个仓库（每个仓库仅消耗 1 次 Git Trees API）
              </span>
              <div className="flex items-center gap-2">
                <button
                  onClick={onClose}
                  className="px-4 py-2 rounded-xl bg-slate-800 text-xs text-slate-300"
                >
                  取消
                </button>
                <button
                  disabled={scanning || loadingHints}
                  onClick={handleRunPreview}
                  className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-xs font-medium text-white inline-flex items-center gap-1.5"
                >
                  {scanning ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Sparkles className="w-3.5 h-3.5" />
                  )}
                  {scanning ? '正在拉取仓库目录并对齐...' : '开始扫描对齐'}
                </button>
              </div>
            </div>
          </>
        )}

        {/* Step 2: 预览匹配并一键同步 */}
        {step === 'preview' && preview && (
          <>
            <div className="p-4 border-b border-slate-800/80 space-y-3 shrink-0 bg-slate-900/90">
              <div className="flex items-center justify-between flex-wrap gap-2 text-xs">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="px-2.5 py-1 rounded-lg bg-slate-800 text-slate-200">
                    共对齐命中 <strong>{preview.matches.length}</strong> / {preview.scannedLocalSkills} 个本地 Skills
                  </span>
                  <span className="px-2 py-1 rounded-lg bg-emerald-500/15 text-emerald-300">
                    精确匹配 {exactCount}
                  </span>
                  <span className="px-2 py-1 rounded-lg bg-indigo-500/15 text-indigo-300">
                    高置信度 {highCount}
                  </span>
                  {mediumCount > 0 && (
                    <span className="px-2 py-1 rounded-lg bg-amber-500/15 text-amber-300">
                      中置信度 {mediumCount}（默认未勾）
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2 text-[11px]">
                  <button
                    onClick={() =>
                      setCheckedAssetIds(new Set(preview.matches.map((m) => m.assetId)))
                    }
                    className="text-indigo-300 hover:text-indigo-200"
                  >
                    全选全部
                  </button>
                  <button
                    onClick={() =>
                      setCheckedAssetIds(
                        new Set(
                          preview.matches
                            .filter((m) => m.candidates[0]?.confidence !== 'medium')
                            .map((m) => m.assetId)
                        )
                      )
                    }
                    className="text-emerald-300 hover:text-emerald-200"
                  >
                    仅选高置信度
                  </button>
                  <button
                    onClick={() => setCheckedAssetIds(new Set())}
                    className="text-slate-400 hover:text-slate-200"
                  >
                    全不选
                  </button>
                </div>
              </div>

              {preview.repoErrors.length > 0 && (
                <div className="p-2.5 rounded-xl bg-amber-500/10 border border-amber-500/30 text-[11px] text-amber-200 space-y-1 max-h-24 overflow-y-auto">
                  <div className="font-medium flex items-center gap-1">
                    <AlertTriangle className="w-3.5 h-3.5" />
                    以下 {preview.repoErrors.length} 个仓库扫描未成功（已跳过，不影响其余对齐结果）：
                  </div>
                  {preview.repoErrors.map((e) => (
                    <div key={e.repo} className="font-mono text-amber-300/90">
                      · {e.repo}: {e.error}
                    </div>
                  ))}
                </div>
              )}

              <div className="relative max-w-sm">
                <Search className="w-3.5 h-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  value={filterText}
                  onChange={(e) => setFilterText(e.target.value)}
                  placeholder="过滤对齐结果（Skill 名 / 仓库名）..."
                  className="w-full pl-8 pr-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                />
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-4 space-y-2">
              {filteredMatches.length === 0 ? (
                <div className="py-12 text-center text-xs text-slate-500">
                  本次选定仓库中未找到可匹配的本地 Skill，可返回补充更多仓库地址重试。
                </div>
              ) : (
                filteredMatches.map((m) => {
                  const checked = checkedAssetIds.has(m.assetId);
                  const idx = candidateChoice[m.assetId] ?? 0;
                  const cand = m.candidates[idx] ?? m.candidates[0];
                  return (
                    <div
                      key={m.assetId}
                      className={`p-3 rounded-xl border flex items-start gap-3 transition ${
                        checked
                          ? 'bg-slate-950/90 border-indigo-500/40'
                          : 'bg-slate-950/40 border-slate-800/80 opacity-75'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() =>
                          setCheckedAssetIds((prev) => {
                            const next = new Set(prev);
                            if (checked) next.delete(m.assetId);
                            else next.add(m.assetId);
                            return next;
                          })
                        }
                        className="mt-1 accent-indigo-500 shrink-0"
                      />
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-xs font-semibold text-slate-100">{m.displayName}</span>
                          <span className="text-[11px] font-mono text-slate-500">{m.slug}</span>
                          <span
                            className={`text-[10px] px-1.5 py-0.5 rounded font-medium ${
                              cand.confidence === 'exact'
                                ? 'bg-emerald-500/20 text-emerald-300'
                                : cand.confidence === 'high'
                                  ? 'bg-indigo-500/20 text-indigo-300'
                                  : 'bg-amber-500/20 text-amber-300'
                            }`}
                          >
                            {cand.confidence === 'exact'
                              ? '精确匹配'
                              : cand.confidence === 'high'
                                ? '高置信度'
                                : '中置信度'}
                          </span>
                          <span className="text-[11px] text-slate-400">{cand.reason}</span>
                        </div>

                        {m.candidates.length === 1 ? (
                          <div className="text-[11px] font-mono text-indigo-300/90 flex items-center gap-1.5 flex-wrap">
                            <GitBranch className="w-3 h-3 shrink-0" />
                            <span>{cand.repoFullName}</span>
                            <span className="text-slate-500">({cand.branch})</span>
                            {cand.subpath && <span className="text-slate-400">/ {cand.subpath}</span>}
                          </div>
                        ) : (
                          <div className="flex items-center gap-2">
                            <span className="text-[11px] text-amber-300 shrink-0">
                              命中 {m.candidates.length} 个候选仓库：
                            </span>
                            <select
                              value={idx}
                              onChange={(e) =>
                                setCandidateChoice((prev) => ({
                                  ...prev,
                                  [m.assetId]: Number(e.target.value),
                                }))
                              }
                              className="px-2 py-1 rounded-lg bg-slate-900 border border-slate-700 text-[11px] font-mono text-slate-200 max-w-full"
                            >
                              {m.candidates.map((c, i) => (
                                <option key={`${c.repoFullName}:${c.subpath}`} value={i}>
                                  {c.repoFullName} ({c.branch}){c.subpath ? ` / ${c.subpath}` : ''} — {c.reason}
                                </option>
                              ))}
                            </select>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            <div className="p-4 border-t border-slate-800 flex items-center justify-between shrink-0">
              <button
                disabled={applying}
                onClick={() => setStep('select')}
                className="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs text-slate-300 inline-flex items-center gap-1.5"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                返回修改仓库
              </button>
              <div className="flex items-center gap-2">
                <button
                  disabled={applying}
                  onClick={onClose}
                  className="px-4 py-2 rounded-xl bg-slate-800 text-xs text-slate-300"
                >
                  取消
                </button>
                <button
                  disabled={applying || checkedAssetIds.size === 0}
                  onClick={handleApply}
                  className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-xs font-medium text-white inline-flex items-center gap-1.5"
                >
                  {applying ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <CheckCircle2 className="w-3.5 h-3.5" />
                  )}
                  {applying
                    ? '正在批量同步来源...'
                    : `一键同步更新来源 (${checkedAssetIds.size} 项)`}
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
};
