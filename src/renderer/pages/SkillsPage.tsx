import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpCircle,
  CheckCircle2,
  Eye,
  FolderOpen,
  GitBranch,
  GitMerge,
  Globe,
  History,
  Link2,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type { AssetVersionDto, SkillItemDto, UpdateDiffDto } from '../../shared/types';
import { api } from '../api';
import { Pagination, usePagination } from '../components/Pagination';
import { BatchUpgradeAction } from '../components/BatchUpgradeAction';
import { GitHubSkillSearchModal } from '../components/GitHubSkillSearchModal';
import { SkillAlignmentModal } from '../components/SkillAlignmentModal';
import { SkillDedupeModal } from '../components/SkillDedupeModal';
import { SkillDistributionDialog } from '../components/SkillDistributionDialog';
import { useHubStore } from '../store';

export const SkillsPage: React.FC = () => {
  const {
    agents,
    skills,
    checkingUpdates,
    checkAllUpdates,
    refreshSkills,
    refreshAgents,
    pushToast,
    setActiveTab,
    askConfirm,
  } = useHubStore();

  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'updatable' | 'remote' | 'unaligned' | 'stub'>('all');
  const [selectingSkills, setSelectingSkills] = useState(false);
  const [selectedSkills, setSelectedSkills] = useState<Set<string>>(() => new Set());
  const [distributionMode, setDistributionMode] = useState<'bind' | 'unbind' | null>(null);
  const [batchDeleting, setBatchDeleting] = useState<{ done: number; total: number } | null>(null);
  const [githubSearchModal, setGithubSearchModal] = useState<{
    open: boolean;
    bindToSkill?: SkillItemDto | null;
    initialQuery?: string;
  }>({ open: false });
  const [alignmentModal, setAlignmentModal] = useState<{
    open: boolean;
    initialRepos?: string[];
  }>({ open: false });
  const [showDedupeModal, setShowDedupeModal] = useState(false);

  function selectSkills(ids: string[], select = true) {
    setSelectedSkills((previous) => {
      const next = new Set(previous);
      for (const id of ids) {
        if (select) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }

  const handleBatchDeleteSkills = async () => {
    const validIds = new Set(skills.map((s) => s.id));
    const ids = [...selectedSkills].filter((id) => validIds.has(id));
    if (!ids.length || batchDeleting) return;
    const confirmed = await askConfirm({
      title: '批量卸载 Skills',
      message: `确定批量卸载选中的 ${ids.length} 个 Skills 并移除它们在所有受控 Agent 下的软链接？`,
      confirmLabel: `确认卸载 (${ids.length})`,
      tone: 'danger',
    });
    if (!confirmed) return;
    setBatchDeleting({ done: 0, total: ids.length });
    const removedIds: string[] = [];
    const failed: string[] = [];
    try {
      for (let i = 0; i < ids.length; i++) {
        const id = ids[i];
        try {
          await api.uninstallSkill(id, true);
          removedIds.push(id);
        } catch (err) {
          const item = skills.find((s) => s.id === id);
          failed.push(`${item?.slug ?? id}: ${(err as Error).message}`);
        }
        setBatchDeleting({ done: i + 1, total: ids.length });
      }
      if (removedIds.length > 0) {
        selectSkills(removedIds, false);
        await Promise.all([refreshSkills(), refreshAgents()]);
      }
      if (failed.length === 0) {
        pushToast('success', `已批量卸载 ${removedIds.length} 个 Skills`);
        setSelectingSkills(false);
      } else {
        pushToast(
          'error',
          `已卸载 ${removedIds.length} 个，失败 ${failed.length} 个：${failed.slice(0, 2).join('；')}`
        );
      }
    } finally {
      setBatchDeleting(null);
    }
  };
  const [showInstallModal, setShowInstallModal] = useState(false);
  const [sourceType, setSourceType] = useState<'github' | 'git' | 'local'>('github');
  const [sourceUrl, setSourceUrl] = useState('');
  const [sourceRef, setSourceRef] = useState('');
  const [sourceSubpath, setSourceSubpath] = useState('');
  const [customSlug, setCustomSlug] = useState('');
  const [installBindIds, setInstallBindIds] = useState<string[]>([]);
  const [installing, setInstalling] = useState(false);

  // 更新 Diff 弹窗
  const [diffModal, setDiffModal] = useState<{
    skill: SkillItemDto;
    diff: UpdateDiffDto | null;
    loading: boolean;
    upgrading: boolean;
    dirtyConflict: boolean;
  } | null>(null);

  // 详情抽屉（SKILL.md + 历史版本回滚）
  const [detailSkill, setDetailSkill] = useState<SkillItemDto | null>(null);
  const [upstream, setUpstream] = useState({ url: '', ref: '', subpath: '', type: 'github' as 'github' | 'git' });
  const [savingUpstream, setSavingUpstream] = useState(false);
  const [focusUpstream, setFocusUpstream] = useState(false);
  const [detailMd, setDetailMd] = useState('');
  const [detailVersions, setDetailVersions] = useState<AssetVersionDto[]>([]);

  // 冲突确认弹窗
  const [conflictModal, setConflictModal] = useState<{
    assetId: string;
    agentId: string;
    targetPath: string;
    reason: string;
  } | null>(null);

  const managedSkillAgents = useMemo(
    () => agents.filter((a) => a.manageSkills && a.supportsSkills),
    [agents]
  );

  const statusCounts = useMemo(() => {
    let updatable = 0;
    let remote = 0;
    let unaligned = 0;
    let stub = 0;
    for (const s of skills) {
      if (s.updateAvailable) updatable++;
      if (s.sourceType === 'github' || s.sourceType === 'git') remote++;
      else unaligned++;
      if (s.stubReason) stub++;
    }
    return { all: skills.length, updatable, remote, unaligned, stub };
  }, [skills]);

  const filteredSkills = useMemo(() => {
    const q = search.trim().toLowerCase();
    return skills.filter((s) => {
      if (statusFilter === 'updatable' && !s.updateAvailable) return false;
      if (statusFilter === 'remote' && s.sourceType !== 'github' && s.sourceType !== 'git') return false;
      if (statusFilter === 'unaligned' && (s.sourceType === 'github' || s.sourceType === 'git')) return false;
      if (statusFilter === 'stub' && !s.stubReason) return false;
      if (!q) return true;
      return (
        s.slug.toLowerCase().includes(q) ||
        s.displayName.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q)
      );
    });
  }, [skills, search, statusFilter]);

  const { items, resetPage, ...pagination } = usePagination(filteredSkills);

  const updateTargets = useMemo(() => skills.flatMap((skill) => (
    skill.updateAvailable && skill.latestRemoteVer ? [{ assetId: skill.id, version: skill.latestRemoteVer }] : []
  )), [skills]);

  const openInstallModal = () => {
    setInstallBindIds(managedSkillAgents.map((a) => a.id));
    setSourceUrl('');
    setSourceRef('');
    setSourceSubpath('');
    setCustomSlug('');
    setShowInstallModal(true);
  };

  const handleInstall = async () => {
    if (!sourceUrl.trim()) {
      pushToast('error', '请填写安装源地址或选择本地目录');
      return;
    }
    setInstalling(true);
    try {
      const installed = await api.installSkill({
        sourceType,
        sourceUrl: sourceUrl.trim(),
        sourceRef: sourceRef.trim() || undefined,
        sourceSubpath: sourceSubpath.trim() || undefined,
        slug: customSlug.trim() || undefined,
        bindAgentIds: installBindIds,
        conflictStrategy: 'backup_replace',
      });
      await Promise.all([refreshSkills(), refreshAgents()]);
      pushToast('success', `Skill「${installed.slug}」已安装到托管仓库并完成软链分发`);
      setShowInstallModal(false);
    } catch (err) {
      pushToast('error', (err as Error).message);
    } finally {
      setInstalling(false);
    }
  };

  const handleToggleBind = async (
    skill: SkillItemDto,
    agentId: string,
    currentlyBound: boolean,
    conflictStrategy: 'abort' | 'backup_replace' = 'abort'
  ) => {
    try {
      const res = await api.toggleSkillBinding({
        assetId: skill.id,
        agentId,
        enabled: !currentlyBound,
        conflictStrategy,
      });
      if (!res.ok && res.conflict) {
        setConflictModal({
          assetId: skill.id,
          agentId,
          targetPath: res.conflict.targetPath,
          reason: res.conflict.reason,
        });
        return;
      }
      await Promise.all([refreshSkills(), refreshAgents()]);
      pushToast(
        'success',
        !currentlyBound ? `已软链 ${skill.slug} 到 ${agentId}` : `已从 ${agentId} 移除 ${skill.slug}`
      );
    } catch (err) {
      pushToast('error', (err as Error).message);
    }
  };

  const openUpdateModal = async (skill: SkillItemDto) => {
    setDiffModal({
      skill,
      diff: null,
      loading: true,
      upgrading: false,
      dirtyConflict: false,
    });
    try {
      const diff = await api.previewUpdateDiff(skill.id);
      setDiffModal((prev) => (prev ? { ...prev, diff, loading: false } : null));
    } catch (err) {
      setDiffModal((prev) => (prev ? { ...prev, loading: false } : null));
      pushToast('error', `获取更新差异失败: ${(err as Error).message}`);
    }
  };

  const runUpgrade = async (
    skillId: string,
    dirtyStrategy: 'abort' | 'backup_and_overwrite' = 'abort'
  ) => {
    setDiffModal((prev) => (prev ? { ...prev, upgrading: true } : null));
    try {
      const res = await api.upgradeAsset(skillId, dirtyStrategy);
      if (!res.ok && res.dirtyConflict) {
        setDiffModal((prev) => (prev ? { ...prev, upgrading: false, dirtyConflict: true } : null));
        return;
      }
      await Promise.all([refreshSkills(), refreshAgents()]);
      pushToast('success', res.message || '升级成功，全部已绑定 Agent 已实时生效');
      setDiffModal(null);
    } catch (err) {
      setDiffModal((prev) => (prev ? { ...prev, upgrading: false } : null));
      pushToast('error', (err as Error).message);
    }
  };

  const openDetail = async (skill: SkillItemDto, editSource = false) => {
    setFocusUpstream(editSource);
    setDetailSkill(skill);
    const remote = skill.sourceType === 'github' || skill.sourceType === 'git';
    setUpstream({
      type: skill.sourceType === 'git' ? 'git' : 'github',
      url: remote ? skill.sourceUrl ?? '' : '',
      ref: remote ? skill.sourceRef ?? '' : '',
      subpath: remote ? skill.sourceSubpath ?? '' : '',
    });
    try {
      const [md, versions] = await Promise.all([
        api.readSkillMarkdown(skill.id),
        api.listAssetVersions(skill.id),
      ]);
      setDetailMd(md.content || '（未找到 SKILL.md 内容）');
      setDetailVersions(versions);
    } catch (err) {
      pushToast('error', (err as Error).message);
    }
  };

  return (
    <div className="space-y-5">
      {/* 顶栏 */}
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-xl font-semibold">Skills 托管中心</h1>
          <p className="text-xs text-slate-400 mt-1">
            所有 Skills 安装于 ~/.agenthub/store/skills/，通过两级软链接原子分发与秒级回滚
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            disabled={checkingUpdates}
            onClick={() => checkAllUpdates(skills.map((s) => s.id))}
            className="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-xs text-slate-200 flex items-center gap-1.5"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${checkingUpdates ? 'animate-spin' : ''}`} />
            {checkingUpdates ? '正在检查更新...' : '检查全部更新'}
          </button>

          <BatchUpgradeAction kind="skill" targets={updateTargets} disabled={checkingUpdates}
            onComplete={() => Promise.all([refreshSkills(), refreshAgents()])} />

          <button
            disabled={skills.length === 0 || Boolean(batchDeleting)}
            onClick={() => {
              if (selectingSkills) setSelectedSkills(new Set());
              setSelectingSkills(!selectingSkills);
            }}
            className="rounded-xl bg-slate-800 px-3.5 py-2 text-xs text-slate-200 hover:bg-slate-700 disabled:opacity-50"
          >
            {selectingSkills ? '退出多选' : '批量操作'}
          </button>

          <button
            disabled={skills.length < 2}
            onClick={() => setShowDedupeModal(true)}
            className="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 border border-amber-500/35 text-xs font-medium text-amber-200 flex items-center gap-1.5 disabled:opacity-50"
          >
            <GitMerge className="w-3.5 h-3.5 text-amber-400" />
            去重整理
          </button>

          <button
            onClick={() => setAlignmentModal({ open: true })}
            className="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 border border-emerald-500/35 text-xs font-medium text-emerald-200 flex items-center gap-1.5"
          >
            <Link2 className="w-3.5 h-3.5 text-emerald-400" />
            批量对齐来源
          </button>

          <button
            onClick={() => setGithubSearchModal({ open: true, bindToSkill: null, initialQuery: '' })}
            className="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 border border-indigo-500/35 text-xs font-medium text-indigo-200 flex items-center gap-1.5"
          >
            <Globe className="w-3.5 h-3.5 text-indigo-400" />
            搜索 GitHub
          </button>

          <button
            onClick={openInstallModal}
            className="px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-xs font-medium text-white flex items-center gap-1.5"
          >
            <Plus className="w-3.5 h-3.5" />
            安装 Skill
          </button>
        </div>
      </div>

      {/* 若尚未启用任何 Agent 的 Skills 控制，给出引导条 */}
      {managedSkillAgents.length === 0 && (
        <div className="p-4 rounded-xl bg-amber-500/10 border border-amber-500/30 flex items-center justify-between">
          <div className="text-xs text-amber-200">
            你尚未开启任何软件的 Skills 控制权。请前往 Agents 页面勾选需要同步软链接的软件。
          </div>
          <button
            onClick={() => setActiveTab('agents')}
            className="px-3 py-1.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 text-xs text-amber-200 font-medium"
          >
            前往选择软件
          </button>
        </div>
      )}

      {/* 搜索与状态快捷筛选 */}
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative flex-1 min-w-[220px] max-w-sm">
          <Search className="w-3.5 h-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            value={search}
            onChange={(e) => { setSearch(e.target.value); resetPage(); }}
            placeholder="搜索已安装 Skills..."
            className="w-full pl-8 pr-3 py-2 rounded-xl bg-slate-900 border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
          />
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              { id: 'all', label: '全部', count: statusCounts.all },
              { id: 'updatable', label: '可更新', count: statusCounts.updatable },
              { id: 'remote', label: '已对齐上游', count: statusCounts.remote },
              { id: 'unaligned', label: '未对齐', count: statusCounts.unaligned },
              { id: 'stub', label: '空壳占位', count: statusCounts.stub },
            ] as const
          ).map((pill) => {
            const active = statusFilter === pill.id;
            return (
              <button
                key={pill.id}
                type="button"
                onClick={() => { setStatusFilter(pill.id); resetPage(); }}
                className={`px-2.5 py-1.5 rounded-lg text-xs border transition flex items-center gap-1.5 ${
                  active
                    ? pill.id === 'updatable'
                      ? 'bg-amber-500/20 border-amber-500/50 text-amber-200 font-medium'
                      : pill.id === 'stub'
                        ? 'bg-rose-500/20 border-rose-500/50 text-rose-200 font-medium'
                        : 'bg-indigo-500/20 border-indigo-500/50 text-indigo-200 font-medium'
                    : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200 hover:border-slate-700'
                }`}
              >
                <span>{pill.label}</span>
                <span className={`text-[10px] px-1.5 py-0.5 rounded-md ${active ? 'bg-black/25' : 'bg-slate-800 text-slate-500'}`}>
                  {pill.count}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {selectingSkills && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-slate-800 bg-slate-900 p-2.5 text-xs">
          <span className="px-1 font-medium text-slate-200">已选 {selectedSkills.size} 项</span>
          <button disabled={!items.some((item) => !selectedSkills.has(item.id))}
            onClick={() => selectSkills(items.map((item) => item.id))}
            className="rounded-lg bg-slate-800 px-2.5 py-1.5 disabled:opacity-40">全选本页</button>
          <button disabled={!filteredSkills.some((item) => !selectedSkills.has(item.id))}
            onClick={() => selectSkills(filteredSkills.map((item) => item.id))}
            className="rounded-lg bg-slate-800 px-2.5 py-1.5 disabled:opacity-40">
            {search.trim() || statusFilter !== 'all' ? '全选筛选结果' : '全选已托管 Skills'} ({filteredSkills.length})
          </button>
          <button disabled={!selectedSkills.size || Boolean(batchDeleting)} onClick={() => setSelectedSkills(new Set())}
            className="rounded-lg bg-slate-800 px-2.5 py-1.5 disabled:opacity-40">清空选择</button>
          <button disabled={!selectedSkills.size || !managedSkillAgents.length || Boolean(batchDeleting)} onClick={() => setDistributionMode('bind')}
            className="rounded-lg bg-indigo-600 hover:bg-indigo-500 px-3 py-1.5 text-white disabled:opacity-40">分发到 Agent</button>
          <button disabled={!selectedSkills.size || !managedSkillAgents.length || Boolean(batchDeleting)} onClick={() => setDistributionMode('unbind')}
            className="rounded-lg bg-amber-600 hover:bg-amber-500 px-3 py-1.5 text-white disabled:opacity-40">批量解绑</button>
          <button
            disabled={!selectedSkills.size || Boolean(batchDeleting)}
            onClick={handleBatchDeleteSkills}
            className="rounded-lg bg-rose-600 hover:bg-rose-500 px-3 py-1.5 text-white flex items-center gap-1 disabled:opacity-40"
          >
            <Trash2 className="w-3.5 h-3.5" />
            {batchDeleting
              ? `正在删除 ${batchDeleting.done} / ${batchDeleting.total}...`
              : `批量删除 (${selectedSkills.size})`}
          </button>
        </div>
      )}

      {/* Skills 列表 */}
      {filteredSkills.length === 0 ? (
        <div className="p-12 rounded-2xl bg-slate-900/50 border border-slate-800/80 text-center space-y-3">
          <Sparkles className="w-8 h-8 text-indigo-400/60 mx-auto" />
          <div className="text-sm text-slate-300">
            {skills.length > 0 ? '没有符合筛选条件的 Skill' : '暂无已托管的 Skill'}
          </div>
          {skills.length > 0 ? (
            <button
              type="button"
              onClick={() => { setSearch(''); setStatusFilter('all'); resetPage(); }}
              className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-200"
            >
              重置搜索与筛选
            </button>
          ) : (
            <p className="text-xs text-slate-500 max-w-md mx-auto">
              点击右上角「安装 Skill」粘贴 GitHub 仓库/子目录链接或导入本地文件夹，也可在 Agents 页面扫描接管你电脑上已有的 Skills。
            </p>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          {items.map((skill) => {
            const bindingByAgent = new Map(skill.bindings.map((b) => [b.agentId, b]));
            return (
              <div
                key={skill.id}
                className="p-4 rounded-2xl bg-slate-900/70 border border-slate-800 hover:border-slate-700 transition space-y-3"
              >
                <div className="flex items-start justify-between gap-4">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      {selectingSkills && <input type="checkbox" aria-label={`选择 Skill ${skill.displayName}`}
                        checked={selectedSkills.has(skill.id)} className="size-4 shrink-0 accent-indigo-500"
                        onChange={(event) => selectSkills([skill.id], event.target.checked)} />}
                      <span className="text-sm font-semibold text-slate-100">{skill.displayName}</span>
                      <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-slate-800 text-slate-400">
                        {skill.slug}
                      </span>
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-indigo-500/15 text-indigo-300 border border-indigo-500/20">
                        {skill.currentVersion?.versionLabel ?? 'init'}
                      </span>
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-400 uppercase">
                        {skill.sourceType}
                      </span>
                      {skill.isDirty && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 flex items-center gap-1">
                          <AlertTriangle className="w-3 h-3" /> 本地有修改
                        </span>
                      )}
                      {skill.stubReason && (
                        <span
                          title={skill.stubReason}
                          className="text-[10px] px-1.5 py-0.5 rounded bg-rose-500/15 text-rose-300 border border-rose-500/30 flex items-center gap-1"
                        >
                          <AlertTriangle className="w-3 h-3" /> 空壳占位
                        </span>
                      )}
                    </div>
                    {skill.description && (
                      <p className="text-xs text-slate-400 mt-1 line-clamp-2">{skill.description}</p>
                    )}
                    {skill.sourceUrl && (
                      <div className="text-[11px] text-slate-500 font-mono mt-1 truncate">
                        {skill.sourceUrl}
                        {skill.sourceSubpath ? ` / ${skill.sourceSubpath}` : ''}
                      </div>
                    )}
                    <div className="mt-2 flex items-center gap-3 flex-wrap">
                      <button
                        onClick={() => openDetail(skill, true)}
                        className="inline-flex items-center gap-1.5 text-xs text-indigo-300 hover:text-indigo-200"
                      >
                        <GitBranch className="h-3.5 w-3.5" />
                        {skill.sourceType === 'github' || skill.sourceType === 'git' ? '编辑更新来源' : '设置更新来源'}
                      </button>
                      {skill.sourceType !== 'github' && skill.sourceType !== 'git' && (
                        <button
                          onClick={() => {
                            const guess = (skill.displayName || skill.slug).replace(
                              /^(?:opencode|codex|claude|cursor|antigravity|windsurf|cline|roo)-/i,
                              ''
                            );
                            setGithubSearchModal({
                              open: true,
                              bindToSkill: skill,
                              initialQuery: guess,
                            });
                          }}
                          className="inline-flex items-center gap-1 text-xs text-sky-300 hover:text-sky-200"
                        >
                          <Globe className="h-3.5 w-3.5" />
                          GitHub 反查来源
                        </button>
                      )}
                    </div>
                  </div>

                  {/* 右侧操作区 */}
                  <div className="flex items-center gap-1.5 shrink-0">
                    {skill.updateAvailable ? (
                      <button
                        onClick={() => openUpdateModal(skill)}
                        className="px-3 py-1.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-xs font-medium text-amber-300 flex items-center gap-1.5"
                      >
                        <ArrowUpCircle className="w-3.5 h-3.5" />
                        有更新 ({skill.latestRemoteVer})
                      </button>
                    ) : (
                      (skill.sourceType === 'github' || skill.sourceType === 'git') && (
                        <button
                          onClick={() => checkAllUpdates([skill.id])}
                          className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-300 flex items-center gap-1"
                          title="检查此 Skill 更新"
                        >
                          <RefreshCw className="w-3 h-3" />
                          检查更新
                        </button>
                      )
                    )}

                    <button
                      onClick={() => openDetail(skill)}
                      className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300"
                      title="查看 SKILL.md 与历史版本回滚"
                    >
                      <Eye className="w-3.5 h-3.5" />
                    </button>
                    <button
                      onClick={() => api.openPath(skill.activePath)}
                      className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300"
                      title="打开托管目录"
                    >
                      <FolderOpen className="w-3.5 h-3.5" />
                    </button>
                    <button
                      onClick={async () => {
                        const confirmed = await askConfirm({
                          title: '卸载 Skill',
                          message: `确定卸载 Skill「${skill.slug}」并移除所有受管软链？`,
                          confirmLabel: '确认卸载',
                          tone: 'danger',
                        });
                        if (!confirmed) return;
                        await api.uninstallSkill(skill.id, true);
                        await Promise.all([refreshSkills(), refreshAgents()]);
                        pushToast('success', `已卸载 ${skill.slug}`);
                      }}
                      className="p-1.5 rounded-lg bg-slate-800 hover:bg-rose-500/20 text-slate-400 hover:text-rose-400"
                      title="卸载"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>

                {/* Agent 快捷软链接开关矩阵 */}
                {managedSkillAgents.length > 0 && (
                  <div className="pt-2.5 border-t border-slate-800/80 flex items-center gap-2 flex-wrap">
                    <span className="text-[11px] text-slate-500 flex items-center gap-1 mr-1">
                      <Link2 className="w-3 h-3" /> 软链分发:
                    </span>
                    {managedSkillAgents.map((agent) => {
                      const binding = bindingByAgent.get(agent.id);
                      const isBound = Boolean(binding);
                      const isBroken = binding && (binding.status === 'broken' || binding.status === 'conflict');
                      return (
                        <button
                          key={agent.id}
                          onClick={() => handleToggleBind(skill, agent.id, isBound)}
                          className={`px-2.5 py-1 rounded-lg text-[11px] border flex items-center gap-1.5 transition ${
                            isBroken
                              ? 'bg-rose-500/15 border-rose-500/40 text-rose-300'
                              : isBound
                                ? 'bg-indigo-500/20 border-indigo-500/50 text-indigo-200 font-medium'
                                : 'bg-slate-950 border-slate-800 text-slate-500 hover:text-slate-300 hover:border-slate-700'
                          }`}
                        >
                          <span
                            className={`w-1.5 h-1.5 rounded-full ${
                              isBroken ? 'bg-rose-400' : isBound ? 'bg-emerald-400' : 'bg-slate-600'
                            }`}
                          />
                          {agent.name}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      <Pagination label="Skills 分页" {...pagination} />

      {distributionMode && (
        <SkillDistributionDialog
          agents={managedSkillAgents}
          skillIds={[...selectedSkills]}
          initialMode={distributionMode}
          onClose={() => setDistributionMode(null)}
          onComplete={() => Promise.all([refreshSkills(), refreshAgents()])}
        />
      )}

      {/* 安装 Skill 弹窗 */}
      {showInstallModal && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-50 p-4">
          <div className="bg-slate-900 border border-slate-700 rounded-2xl max-w-lg w-full p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold">安装新 Skill 到中央托管库</h3>
              <button onClick={() => setShowInstallModal(false)} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="grid grid-cols-3 gap-2">
              {(
                [
                  { id: 'github', label: 'GitHub 仓库 / 子目录' },
                  { id: 'git', label: '通用 Git URL' },
                  { id: 'local', label: '本地文件夹' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  onClick={() => setSourceType(tab.id)}
                  className={`py-2 rounded-lg text-xs border ${
                    sourceType === tab.id
                      ? 'bg-indigo-600/20 border-indigo-500 text-indigo-200 font-medium'
                      : 'bg-slate-950 border-slate-800 text-slate-400'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            <div className="space-y-3">
              <div>
                <label className="text-xs text-slate-400">
                  {sourceType === 'github'
                    ? 'GitHub URL 或 owner/repo（自动识别 /tree/branch/subpath）'
                    : sourceType === 'git'
                      ? 'Git 仓库地址'
                      : '本地 Skill 目录路径'}
                </label>
                <div className="flex gap-2 mt-1">
                  <input
                    value={sourceUrl}
                    onChange={(e) => setSourceUrl(e.target.value)}
                    placeholder={
                      sourceType === 'github'
                        ? 'https://github.com/owner/repo/tree/main/skills/my-skill'
                        : sourceType === 'git'
                          ? 'git@gitlab.com:team/skill.git'
                          : '/Users/you/my-skill'
                    }
                    className="flex-1 px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono"
                  />
                  {sourceType === 'local' && (
                    <button
                      onClick={async () => {
                        const dir = await api.pickDirectory();
                        if (dir) setSourceUrl(dir);
                      }}
                      className="px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs"
                    >
                      选择目录
                    </button>
                  )}
                </div>
              </div>

              {sourceType !== 'local' && (
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="text-xs text-slate-400">分支 / Tag（可选）</label>
                    <input
                      value={sourceRef}
                      onChange={(e) => setSourceRef(e.target.value)}
                      placeholder="默认仓库主分支"
                      className="w-full mt-1 px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono"
                    />
                  </div>
                  <div>
                    <label className="text-xs text-slate-400">子目录路径（可选）</label>
                    <input
                      value={sourceSubpath}
                      onChange={(e) => setSourceSubpath(e.target.value)}
                      placeholder="例如 skills/code-review"
                      className="w-full mt-1 px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono"
                    />
                  </div>
                </div>
              )}

              <div>
                <label className="text-xs text-slate-400">本地目录名 Slug（可选，留空自动推断）</label>
                <input
                  value={customSlug}
                  onChange={(e) => setCustomSlug(e.target.value)}
                  placeholder="例如 my-awesome-skill"
                  className="w-full mt-1 px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono"
                />
              </div>

              {managedSkillAgents.length > 0 && (
                <div>
                  <label className="text-xs text-slate-400">安装后自动软链到以下已纳管软件：</label>
                  <div className="flex flex-wrap gap-2 mt-1.5">
                    {managedSkillAgents.map((a) => {
                      const active = installBindIds.includes(a.id);
                      return (
                        <button
                          key={a.id}
                          type="button"
                          onClick={() =>
                            setInstallBindIds((prev) =>
                              active ? prev.filter((id) => id !== a.id) : [...prev, a.id]
                            )
                          }
                          className={`px-2.5 py-1 rounded-lg text-xs border ${
                            active
                              ? 'bg-indigo-500/20 border-indigo-500/50 text-indigo-200'
                              : 'bg-slate-950 border-slate-800 text-slate-500'
                          }`}
                        >
                          {a.name}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                onClick={() => setShowInstallModal(false)}
                className="px-4 py-2 rounded-lg bg-slate-800 text-xs text-slate-300"
              >
                取消
              </button>
              <button
                disabled={installing}
                onClick={handleInstall}
                className="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-xs font-medium text-white"
              >
                {installing ? '正在拉取与校验...' : '确认安装'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 更新 Diff 与升级弹窗 */}
      {diffModal && (
        <div className="fixed inset-0 bg-black/75 flex items-center justify-center z-50 p-4">
          <div className="bg-slate-900 border border-slate-700 rounded-2xl max-w-2xl w-full max-h-[85vh] flex flex-col">
            <div className="p-5 border-b border-slate-800 flex items-center justify-between">
              <div>
                <h3 className="text-base font-semibold flex items-center gap-2">
                  <GitBranch className="w-4 h-4 text-amber-400" />
                  升级 Skill：{diffModal.skill.displayName}
                </h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  {diffModal.skill.currentVersion?.versionLabel} → {diffModal.skill.latestRemoteVer}
                </p>
              </div>
              <button onClick={() => setDiffModal(null)} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-5 space-y-4">
              {diffModal.dirtyConflict && (
                <div className="p-3.5 rounded-xl bg-amber-500/15 border border-amber-500/40 text-xs text-amber-200 space-y-2">
                  <div className="font-semibold flex items-center gap-1.5">
                    <AlertTriangle className="w-4 h-4" /> 检测到本地修改过该 Skill！
                  </div>
                  <p>
                    当前托管目录内容与安装快照不一致。你可以点击下方「备份本地修改并覆盖升级」，AgentHub 会先将当前版本完整备份到 backups/ 目录后再执行原子升级。
                  </p>
                </div>
              )}

              {diffModal.loading ? (
                <div className="py-10 text-center text-xs text-slate-400">正在拉取远端变更与文件 Diff...</div>
              ) : diffModal.diff ? (
                <>
                  {diffModal.diff.commits.length > 0 && (
                    <div className="space-y-1.5">
                      <div className="text-xs font-medium text-slate-300">上游提交记录</div>
                      <div className="space-y-1 bg-slate-950 rounded-xl p-3 border border-slate-800">
                        {diffModal.diff.commits.map((c) => (
                          <div key={c.sha} className="text-xs flex items-center gap-2">
                            <span className="font-mono text-indigo-400">{c.sha}</span>
                            <span className="text-slate-200 truncate">{c.message}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  <div className="space-y-1.5">
                    <div className="text-xs font-medium text-slate-300">
                      变更文件 ({diffModal.diff.changedFiles.length})
                    </div>
                    <div className="bg-slate-950 rounded-xl p-3 border border-slate-800 font-mono text-[11px] space-y-0.5 max-h-32 overflow-y-auto">
                      {diffModal.diff.changedFiles.map((f) => (
                        <div
                          key={f}
                          className={
                            f.startsWith('+')
                              ? 'text-emerald-400'
                              : f.startsWith('-')
                                ? 'text-rose-400'
                                : 'text-amber-300'
                          }
                        >
                          {f}
                        </div>
                      ))}
                    </div>
                  </div>

                  {diffModal.diff.skillMdDiff && (
                    <div className="space-y-1.5">
                      <div className="text-xs font-medium text-slate-300">SKILL.md 差异</div>
                      <pre className="bg-slate-950 rounded-xl p-3 border border-slate-800 font-mono text-[11px] text-slate-300 overflow-x-auto whitespace-pre-wrap max-h-60 overflow-y-auto">
                        {diffModal.diff.skillMdDiff}
                      </pre>
                    </div>
                  )}
                </>
              ) : (
                <div className="text-xs text-slate-400">可直接点击下方按钮升级到最新版本。</div>
              )}
            </div>

            <div className="p-4 border-t border-slate-800 flex justify-end gap-2">
              <button
                onClick={() => setDiffModal(null)}
                className="px-4 py-2 rounded-lg bg-slate-800 text-xs text-slate-300"
              >
                取消
              </button>
              {diffModal.dirtyConflict ? (
                <button
                  disabled={diffModal.upgrading}
                  onClick={() => runUpgrade(diffModal.skill.id, 'backup_and_overwrite')}
                  className="px-4 py-2 rounded-lg bg-amber-600 hover:bg-amber-500 text-xs font-medium text-white"
                >
                  {diffModal.upgrading ? '升级中...' : '备份本地修改并覆盖升级'}
                </button>
              ) : (
                <button
                  disabled={diffModal.upgrading}
                  onClick={() => runUpgrade(diffModal.skill.id, 'abort')}
                  className="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-xs font-medium text-white"
                >
                  {diffModal.upgrading ? '原子升级中...' : '确认一键升级'}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 冲突确认弹窗 */}
      {conflictModal && (
        <div className="fixed inset-0 bg-black/75 flex items-center justify-center z-50 p-4">
          <div className="bg-slate-900 border border-amber-500/40 rounded-2xl max-w-md w-full p-5 space-y-4">
            <h3 className="text-base font-semibold text-amber-300">检测到目标路径冲突</h3>
            <p className="text-xs text-slate-300 leading-relaxed">
              {conflictModal.reason}：
              <br />
              <code className="text-[11px] text-slate-400 break-all">{conflictModal.targetPath}</code>
            </p>
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setConflictModal(null)}
                className="px-3.5 py-2 rounded-lg bg-slate-800 text-xs text-slate-300"
              >
                保留原目录（取消）
              </button>
              <button
                onClick={async () => {
                  const targetSkill = skills.find((s) => s.id === conflictModal.assetId);
                  setConflictModal(null);
                  if (targetSkill) {
                    await handleToggleBind(targetSkill, conflictModal.agentId, false, 'backup_replace');
                  }
                }}
                className="px-3.5 py-2 rounded-lg bg-amber-600 hover:bg-amber-500 text-xs font-medium text-white"
              >
                备份原目录并替换为软链
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Skill 详情与历史版本回滚抽屉 */}
      {detailSkill && (
        <div className="fixed inset-0 bg-black/60 flex justify-end z-50">
          <div className="w-full max-w-xl bg-slate-900 border-l border-slate-800 h-full flex flex-col">
            <div className="p-5 border-b border-slate-800 flex items-center justify-between">
              <div>
                <h3 className="text-base font-semibold">{detailSkill.displayName}</h3>
                <div className="text-xs font-mono text-slate-500 mt-0.5">{detailSkill.activePath}</div>
              </div>
              <button onClick={() => setDetailSkill(null)} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-5 space-y-5">
              <form
                className="space-y-2"
                onSubmit={async (event) => {
                  event.preventDefault();
                  setSavingUpstream(true);
                  try {
                    const saved = await api.setSkillSource({
                      assetId: detailSkill.id, sourceType: upstream.type, sourceUrl: upstream.url,
                      sourceRef: upstream.ref, sourceSubpath: upstream.subpath,
                    });
                    setDetailSkill(saved);
                    await refreshSkills();
                    await checkAllUpdates([saved.id]);
                  } catch (error) {
                    pushToast('error', (error as Error).message);
                  } finally {
                    setSavingUpstream(false);
                  }
                }}
              >
                <label htmlFor="skill-upstream" className="text-xs font-medium text-slate-300">更新来源</label>
                <p className="text-xs text-slate-400">
                  每个 Skill 记录自己的仓库、分支和目录。仓库包含多个 Skills 时，请填含有本条 Skill 的 SKILL.md 的相对目录。
                </p>
                <div className="flex gap-2">
                  <select aria-label="来源类型" className="rounded-lg bg-slate-950 p-2 text-xs" value={upstream.type}
                    onChange={(e) => setUpstream({ ...upstream, type: e.target.value as 'github' | 'git' })}>
                    <option value="github">GitHub</option>
                    <option value="git">Git</option>
                  </select>
                  <input id="skill-upstream" required autoFocus={focusUpstream} className="flex-1 rounded-lg bg-slate-950 p-2 text-xs"
                    value={upstream.url}
                    placeholder={upstream.type === 'github' ? 'owner/repo 或 GitHub 目录链接' : 'Git 克隆地址'} onChange={(e) => setUpstream({ ...upstream, url: e.target.value })} />
                </div>
                <div className="flex gap-2">
                  <input aria-label="分支" className="min-w-0 flex-1 rounded-lg bg-slate-950 p-2 text-xs"
                    value={upstream.ref} placeholder="分支（留空用默认分支）" onChange={(e) => setUpstream({ ...upstream, ref: e.target.value })} />
                  <input aria-label="仓库子目录" className="min-w-0 flex-1 rounded-lg bg-slate-950 p-2 text-xs"
                    value={upstream.subpath} placeholder="例如 skills/code-review" onChange={(e) => setUpstream({ ...upstream, subpath: e.target.value })} />
                </div>
                <button disabled={savingUpstream} className="rounded-lg bg-indigo-600 px-3 py-2 text-xs disabled:opacity-50">
                  {savingUpstream ? '正在检查…' : '保存来源并检查更新'}
                </button>
              </form>

              {/* 历史版本与一键回滚 */}
              <div className="space-y-2">
                <div className="text-xs font-medium text-slate-300 flex items-center gap-1.5">
                  <History className="w-3.5 h-3.5 text-indigo-400" />
                  本地版本库（点击可毫秒级原子回滚）
                </div>
                <div className="space-y-1.5">
                  {detailVersions.map((v) => (
                    <div
                      key={v.id}
                      className="p-2.5 rounded-xl bg-slate-950 border border-slate-800 flex items-center justify-between text-xs"
                    >
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-slate-200">{v.versionLabel}</span>
                        <span className="text-[11px] text-slate-500">
                          {new Date(v.installedAt).toLocaleString()}
                        </span>
                        {v.isCurrent && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-400 flex items-center gap-1">
                            <CheckCircle2 className="w-3 h-3" /> 当前激活
                          </span>
                        )}
                      </div>
                      {!v.isCurrent && (
                        <button
                          onClick={async () => {
                            await api.rollbackAsset(detailSkill.id, v.id);
                            await refreshSkills();
                            const updatedVers = await api.listAssetVersions(detailSkill.id);
                            setDetailVersions(updatedVers);
                            const md = await api.readSkillMarkdown(detailSkill.id);
                            setDetailMd(md.content);
                            pushToast('success', `已回滚至版本 ${v.versionLabel}`);
                          }}
                          className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-indigo-600 text-[11px] text-slate-200 flex items-center gap-1"
                        >
                          <RotateCcw className="w-3 h-3" /> 回滚
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </div>

              {/* SKILL.md 原文 */}
              <div className="space-y-2">
                <div className="text-xs font-medium text-slate-300">SKILL.md 内容预览</div>
                <pre className="p-4 rounded-xl bg-slate-950 border border-slate-800 text-xs text-slate-300 whitespace-pre-wrap font-mono leading-relaxed">
                  {detailMd}
                </pre>
              </div>
            </div>
          </div>
        </div>
      )}
      <GitHubSkillSearchModal
        open={githubSearchModal.open}
        onClose={() => setGithubSearchModal({ open: false })}
        managedSkillAgents={managedSkillAgents}
        bindToSkill={githubSearchModal.bindToSkill}
        initialQuery={githubSearchModal.initialQuery}
        onInstalledOrBound={async () => {
          await Promise.all([refreshSkills(), refreshAgents()]);
        }}
        onAlignWithRepo={(repoFullName) => {
          setGithubSearchModal({ open: false });
          setAlignmentModal({ open: true, initialRepos: [repoFullName] });
        }}
      />

      <SkillAlignmentModal
        open={alignmentModal.open}
        onClose={() => setAlignmentModal({ open: false })}
        initialRepos={alignmentModal.initialRepos}
        onAligned={async () => {
          await Promise.all([refreshSkills(), refreshAgents()]);
        }}
      />

      <SkillDedupeModal
        open={showDedupeModal}
        onClose={() => setShowDedupeModal(false)}
        onMerged={async () => {
          await Promise.all([refreshSkills(), refreshAgents()]);
        }}
      />
    </div>
  );
};
