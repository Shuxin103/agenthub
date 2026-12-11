import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  Eye,
  FolderSearch,
  GitBranch,
  Globe,
  KeyRound,
  Link2,
  Loader2,
  Search,
  Sparkles,
  Star,
  X,
} from 'lucide-react';
import type {
  AgentStatusDto,
  GitHubDiscoveredSkillDto,
  GitHubRepoSearchItemDto,
  GitHubSearchMode,
  GitHubSkillPreviewDto,
  GitHubSkillSearchResponse,
  SkillItemDto,
} from '../../shared/types';
import { api } from '../api';
import { useHubStore } from '../store';

interface GitHubSkillSearchModalProps {
  open: boolean;
  onClose: () => void;
  managedSkillAgents: AgentStatusDto[];
  /** 若传入该参数，则弹窗进入「为本地已导入 Skill 反查并绑定 GitHub 来源」模式 */
  bindToSkill?: SkillItemDto | null;
  initialQuery?: string;
  onInstalledOrBound: () => Promise<void>;
  onAlignWithRepo?: (repoFullName: string) => void;
}

export const GitHubSkillSearchModal: React.FC<GitHubSkillSearchModalProps> = ({
  open,
  onClose,
  managedSkillAgents,
  bindToSkill,
  initialQuery,
  onInstalledOrBound,
  onAlignWithRepo,
}) => {
  const { settings, pushToast, setActiveTab } = useHubStore();

  const [mode, setMode] = useState<GitHubSearchMode>('skill');
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<'stars' | 'updated' | 'best-match'>('stars');
  const [onlySkillRepos, setOnlySkillRepos] = useState(true);
  const [searching, setSearching] = useState(false);
  const [response, setResponse] = useState<GitHubSkillSearchResponse | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // 展开仓库内 Skills 状态
  const [expandedRepos, setExpandedRepos] = useState<
    Record<string, { loading: boolean; skills: GitHubDiscoveredSkillDto[]; error?: string }>
  >({});

  // 安装后的默认软链目标
  const [bindAgentIds, setBindAgentIds] = useState<string[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [installedIds, setInstalledIds] = useState<Set<string>>(new Set());

  // SKILL.md 预览
  const [preview, setPreview] = useState<{
    loading: boolean;
    skill: GitHubDiscoveredSkillDto;
    data: GitHubSkillPreviewDto | null;
    error?: string;
  } | null>(null);

  useEffect(() => {
    if (!open) return;
    setBindAgentIds(managedSkillAgents.map((a) => a.id));
    setErrorMsg(null);
    setPreview(null);
    setExpandedRepos({});
    setInstalledIds(new Set());

    const seed = initialQuery?.trim() || '';
    if (seed) {
      setQuery(seed);
      setMode('skill');
      void runSearch(seed, 'skill', sort, onlySkillRepos);
    } else if (!response) {
      setQuery('');
    }
  }, [open, bindToSkill?.id, initialQuery]);

  if (!open) return null;

  const runSearch = async (
    q = query,
    m = mode,
    s = sort,
    onlySkills = onlySkillRepos
  ) => {
    const trimmed = q.trim();
    if (!trimmed) {
      pushToast('info', '请输入 Skill 关键字、项目名或 GitHub 仓库地址');
      return;
    }
    setSearching(true);
    setErrorMsg(null);
    setExpandedRepos({});
    setPreview(null);
    try {
      const res = await api.searchGitHubSkills({
        query: trimmed,
        mode: m,
        sort: s,
        onlySkillRepos: onlySkills,
        perPage: 20,
      });
      setResponse(res);
    } catch (err) {
      setErrorMsg((err as Error).message);
      setResponse(null);
    } finally {
      setSearching(false);
    }
  };

  const handleToggleRepoExpand = async (repo: GitHubRepoSearchItemDto) => {
    const key = repo.fullName;
    if (expandedRepos[key]) {
      setExpandedRepos((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
      return;
    }
    setExpandedRepos((prev) => ({ ...prev, [key]: { loading: true, skills: [] } }));
    try {
      const list = await api.discoverGitHubRepoSkills({
        owner: repo.owner,
        repo: repo.repo,
        branch: repo.defaultBranch,
      });
      setExpandedRepos((prev) => ({ ...prev, [key]: { loading: false, skills: list } }));
    } catch (err) {
      setExpandedRepos((prev) => ({
        ...prev,
        [key]: { loading: false, skills: [], error: (err as Error).message },
      }));
    }
  };

  const handlePreview = async (skill: GitHubDiscoveredSkillDto) => {
    setPreview({ loading: true, skill, data: null });
    try {
      const data = await api.previewGitHubSkillMarkdown({
        owner: skill.owner,
        repo: skill.repo,
        branch: skill.branch,
        subpath: skill.subpath,
        skillMdPath: skill.skillMdPath,
      });
      setPreview({ loading: false, skill, data });
    } catch (err) {
      setPreview({ loading: false, skill, data: null, error: (err as Error).message });
    }
  };

  const handleInstallOrBind = async (skill: GitHubDiscoveredSkillDto) => {
    setBusyId(skill.id);
    try {
      if (bindToSkill) {
        await api.setSkillSource({
          assetId: bindToSkill.id,
          sourceType: 'github',
          sourceUrl: skill.repoUrl,
          sourceRef: skill.branch,
          sourceSubpath: skill.subpath || undefined,
        });
        await api.checkUpdates([bindToSkill.id]);
        await onInstalledOrBound();
        pushToast(
          'success',
          `已为「${bindToSkill.displayName}」绑定更新来源 ${skill.fullName}${skill.subpath ? ` / ${skill.subpath}` : ''}`
        );
        onClose();
        return;
      }

      const installed = await api.installSkill({
        sourceType: 'github',
        sourceUrl: skill.repoUrl,
        sourceRef: skill.branch,
        sourceSubpath: skill.subpath || undefined,
        slug: skill.slug,
        bindAgentIds,
        conflictStrategy: 'backup_replace',
      });
      setInstalledIds((prev) => new Set(prev).add(skill.id));
      await onInstalledOrBound();
      pushToast('success', `Skill「${installed.slug}」已安装到中央托管库并完成软链分发`);
    } catch (err) {
      pushToast('error', (err as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  const renderSkillRow = (skill: GitHubDiscoveredSkillDto, compact = false) => {
    const isInstalled = !bindToSkill && (skill.alreadyInstalled || installedIds.has(skill.id));
    const isBusy = busyId === skill.id;
    return (
      <div
        key={skill.id}
        className={`${
          compact ? 'p-3 rounded-xl bg-slate-950/90' : 'p-3.5 rounded-xl bg-slate-950/70'
        } border border-slate-800 hover:border-slate-700 flex items-start justify-between gap-3`}
      >
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-xs font-semibold text-slate-100">{skill.slug}</span>
            <span className="text-[11px] font-mono text-indigo-300/90">{skill.fullName}</span>
            {skill.stars !== undefined && (
              <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-amber-300 inline-flex items-center gap-1">
                <Star className="w-2.5 h-2.5" /> {skill.stars}
              </span>
            )}
            {isInstalled && (
              <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-400 inline-flex items-center gap-1">
                <CheckCircle2 className="w-2.5 h-2.5" /> 已安装
              </span>
            )}
          </div>
          <div className="text-[11px] font-mono text-slate-500 mt-1 truncate">
            {skill.subpath ? `${skill.subpath}/SKILL.md` : 'SKILL.md（仓库根目录）'} · 分支 {skill.branch}
          </div>
          {!compact && skill.description && (
            <p className="text-xs text-slate-400 mt-1 line-clamp-2">{skill.description}</p>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            onClick={() => handlePreview(skill)}
            className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-200 inline-flex items-center gap-1"
            title="预览 SKILL.md 内容"
          >
            <Eye className="w-3.5 h-3.5" />
            预览
          </button>
          <button
            disabled={isBusy || isInstalled}
            onClick={() => handleInstallOrBind(skill)}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium inline-flex items-center gap-1 disabled:opacity-50 ${
              bindToSkill
                ? 'bg-emerald-600 hover:bg-emerald-500 text-white'
                : isInstalled
                  ? 'bg-slate-800 text-slate-400'
                  : 'bg-indigo-600 hover:bg-indigo-500 text-white'
            }`}
          >
            {isBusy ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : bindToSkill ? (
              <Link2 className="w-3.5 h-3.5" />
            ) : (
              <Download className="w-3.5 h-3.5" />
            )}
            {isBusy
              ? bindToSkill
                ? '绑定中...'
                : '安装中...'
              : bindToSkill
                ? '绑定此来源'
                : isInstalled
                  ? '已安装'
                  : '一键安装'}
          </button>
        </div>
      </div>
    );
  };

  return (
    <div className="fixed inset-0 bg-black/75 flex items-center justify-center z-50 p-4">
      <div className="bg-slate-900 border border-slate-700 rounded-2xl max-w-4xl w-full max-h-[88vh] flex flex-col overflow-hidden">
        {/* 头部 */}
        <div className="p-5 border-b border-slate-800 flex items-center justify-between gap-3 shrink-0">
          <div>
            <h3 className="text-base font-semibold flex items-center gap-2">
              <Globe className="w-4 h-4 text-indigo-400" />
              {bindToSkill
                ? `从 GitHub 反查更新来源：${bindToSkill.displayName}`
                : '搜索 GitHub Skills'}
            </h3>
            <p className="text-xs text-slate-400 mt-0.5">
              支持按 Skill 关键字精准搜 SKILL.md、按项目关键字搜仓库并一键展开目录，也可直接粘贴 owner/repo
            </p>
          </div>
          <button onClick={onClose} className="text-slate-400 hover:text-white">
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* 搜索控制区 */}
        <div className="p-4 border-b border-slate-800/80 space-y-3 shrink-0 bg-slate-900/90">
          <div className="flex items-center gap-2 flex-wrap">
            <div className="inline-flex rounded-xl bg-slate-950 p-1 border border-slate-800">
              <button
                onClick={() => setMode('skill')}
                className={`px-3 py-1.5 rounded-lg text-xs inline-flex items-center gap-1.5 transition ${
                  mode === 'skill'
                    ? 'bg-indigo-600 text-white font-medium'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <Sparkles className="w-3.5 h-3.5" />
                按 Skill 关键字搜
              </button>
              <button
                onClick={() => setMode('repo')}
                className={`px-3 py-1.5 rounded-lg text-xs inline-flex items-center gap-1.5 transition ${
                  mode === 'repo'
                    ? 'bg-indigo-600 text-white font-medium'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <FolderSearch className="w-3.5 h-3.5" />
                按项目 / 仓库搜
              </button>
            </div>

            {mode === 'repo' && (
              <>
                <select
                  value={sort}
                  onChange={(e) => setSort(e.target.value as typeof sort)}
                  className="px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-300"
                >
                  <option value="stars">按 Stars 排序</option>
                  <option value="updated">按最近更新</option>
                  <option value="best-match">按相关度</option>
                </select>
                <label className="inline-flex items-center gap-1.5 text-xs text-slate-400 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={onlySkillRepos}
                    onChange={(e) => setOnlySkillRepos(e.target.checked)}
                    className="accent-indigo-500"
                  />
                  优先限定含 skills / agent 仓库
                </label>
              </>
            )}

            <div className="ml-auto text-[11px] text-slate-500 inline-flex items-center gap-1">
              <KeyRound className="w-3 h-3" />
              {settings?.githubTokenSet ? (
                <span className="text-emerald-400">已配置 GitHub Token（支持全站 SKILL.md 直搜）</span>
              ) : (
                <button
                  onClick={() => {
                    onClose();
                    setActiveTab('settings');
                  }}
                  className="text-amber-300 hover:underline"
                >
                  未配置 Token（点此设置可解锁全站 SKILL.md 精准直搜）
                </button>
              )}
            </div>
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              void runSearch();
            }}
            className="flex gap-2"
          >
            <div className="relative flex-1">
              <Search className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={
                  mode === 'skill'
                    ? '输入 Skill 关键字（如 code-review、playwright、ffmpeg）或粘贴 owner/repo...'
                    : '输入项目/作者关键字（如 nextlevelbuilder、anthropic、claude skills）...'
                }
                className="w-full pl-9 pr-3 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-xs text-slate-100 focus:outline-none focus:border-indigo-500"
              />
            </div>
            <button
              type="submit"
              disabled={searching}
              className="px-5 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-xs font-medium text-white inline-flex items-center gap-1.5 shrink-0"
            >
              {searching ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Search className="w-3.5 h-3.5" />}
              {searching ? '搜索中...' : '搜索'}
            </button>
          </form>

          {/* 安装后自动软链的目标 Agent */}
          {!bindToSkill && managedSkillAgents.length > 0 && (
            <div className="flex items-center gap-2 flex-wrap text-[11px]">
              <span className="text-slate-500">安装后自动软链至：</span>
              {managedSkillAgents.map((a) => {
                const active = bindAgentIds.includes(a.id);
                return (
                  <button
                    key={a.id}
                    type="button"
                    onClick={() =>
                      setBindAgentIds((prev) =>
                        active ? prev.filter((id) => id !== a.id) : [...prev, a.id]
                      )
                    }
                    className={`px-2 py-0.5 rounded-md border ${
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
          )}
        </div>

        {/* 结果主体区 */}
        <div className="flex-1 overflow-y-auto p-4 space-y-3">
          {errorMsg && (
            <div className="p-3.5 rounded-xl bg-rose-500/15 border border-rose-500/35 text-xs text-rose-200">
              {errorMsg}
            </div>
          )}

          {response?.fallbackNotice && (
            <div className="p-3.5 rounded-xl bg-amber-500/10 border border-amber-500/30 text-xs text-amber-200 flex items-center justify-between gap-3">
              <span>{response.fallbackNotice}</span>
              <button
                onClick={() => {
                  onClose();
                  setActiveTab('settings');
                }}
                className="px-2.5 py-1 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 shrink-0"
              >
                去填 Token
              </button>
            </div>
          )}

          {!response && !searching && !errorMsg && (
            <div className="py-14 text-center space-y-2 text-xs text-slate-500">
              <Globe className="w-8 h-8 text-indigo-400/50 mx-auto" />
              <div className="text-slate-300">输入关键字即可在 GitHub 搜索开源 Skills</div>
              <div className="flex items-center justify-center gap-2 pt-2 flex-wrap">
                {['ui-ux-pro-max', 'playwright', 'code-review', 'anthropics/skills'].map((sample) => (
                  <button
                    key={sample}
                    onClick={() => {
                      setQuery(sample);
                      void runSearch(sample, mode, sort, onlySkillRepos);
                    }}
                    className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 font-mono"
                  >
                    试试 {sample}
                  </button>
                ))}
              </div>
            </div>
          )}

          {response && (
            <>
              <div className="text-xs text-slate-400 flex items-center justify-between">
                <span>
                  共匹配 {response.totalCount} 条结果
                  {response.skills.length > 0
                    ? `（当前展示 ${response.skills.length} 个 Skill）`
                    : response.repos.length > 0
                      ? `（当前展示 ${response.repos.length} 个仓库，点击可展开扫描仓库内所有 SKILL.md）`
                      : ''}
                </span>
              </div>

              {/* 命中的 Skill 列表 */}
              {response.skills.length > 0 && (
                <div className="space-y-2">{response.skills.map((s) => renderSkillRow(s))}</div>
              )}

              {/* 命中的仓库列表（可一键展开扫描内部所有 SKILL.md） */}
              {response.repos.length > 0 && response.skills.length === 0 && (
                <div className="space-y-2.5">
                  {response.repos.map((repo) => {
                    const expanded = expandedRepos[repo.fullName];
                    return (
                      <div
                        key={repo.fullName}
                        className="rounded-xl bg-slate-950/70 border border-slate-800 overflow-hidden"
                      >
                        <div className="p-3.5 flex items-start justify-between gap-3">
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="text-sm font-semibold text-slate-100 font-mono">
                                {repo.fullName}
                              </span>
                              <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-amber-300 inline-flex items-center gap-1">
                                <Star className="w-2.5 h-2.5" /> {repo.stars}
                              </span>
                              <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-400 inline-flex items-center gap-1">
                                <GitBranch className="w-2.5 h-2.5" /> {repo.defaultBranch}
                              </span>
                              {repo.updatedAt && (
                                <span className="text-[10px] text-slate-500">
                                  更新于 {new Date(repo.updatedAt).toLocaleDateString()}
                                </span>
                              )}
                            </div>
                            {repo.description && (
                              <p className="text-xs text-slate-400 mt-1 line-clamp-2">{repo.description}</p>
                            )}
                            {repo.topics.length > 0 && (
                              <div className="flex flex-wrap gap-1 mt-1.5">
                                {repo.topics.slice(0, 6).map((t) => (
                                  <span
                                    key={t}
                                    className="text-[10px] px-1.5 py-0.5 rounded bg-indigo-500/10 text-indigo-300/80"
                                  >
                                    {t}
                                  </span>
                                ))}
                              </div>
                            )}
                          </div>

                          <div className="flex items-center gap-1.5 shrink-0">
                            {!bindToSkill && onAlignWithRepo && (
                              <button
                                onClick={() => onAlignWithRepo(repo.fullName)}
                                className="px-2.5 py-1.5 rounded-lg bg-emerald-600/20 hover:bg-emerald-600 border border-emerald-500/40 text-xs text-emerald-200 hover:text-white inline-flex items-center gap-1 transition"
                                title="将该仓库内的 Skills 与本机未绑定 Skills 批量对齐更新来源"
                              >
                                <Link2 className="w-3.5 h-3.5" />
                                与本机对齐
                              </button>
                            )}
                            <button
                              onClick={() => void handleToggleRepoExpand(repo)}
                              className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-indigo-600 text-xs text-slate-200 hover:text-white inline-flex items-center gap-1 transition"
                            >
                              {expanded ? (
                                <ChevronDown className="w-3.5 h-3.5" />
                              ) : (
                                <ChevronRight className="w-3.5 h-3.5" />
                              )}
                              {expanded ? '收起 Skills' : '扫描仓库内 Skills'}
                            </button>
                          </div>
                        </div>

                        {expanded && (
                          <div className="px-3.5 pb-3.5 pt-2 border-t border-slate-800/80 bg-slate-900/50 space-y-2">
                            {expanded.loading ? (
                              <div className="py-4 text-center text-xs text-slate-400 inline-flex items-center gap-2 w-full justify-center">
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                正在扫描仓库目录树中的 SKILL.md...
                              </div>
                            ) : expanded.error ? (
                              <div className="text-xs text-rose-300 py-2">{expanded.error}</div>
                            ) : expanded.skills.length === 0 ? (
                              <div className="text-xs text-slate-500 py-2">
                                该仓库默认分支（{repo.defaultBranch}）中未检测到标准的 SKILL.md 文件。
                              </div>
                            ) : (
                              <>
                                <div className="text-[11px] text-slate-400">
                                  在仓库中发现 <span className="text-indigo-300 font-medium">{expanded.skills.length}</span> 个 Skill：
                                </div>
                                {expanded.skills.map((s) => renderSkillRow(s, true))}
                              </>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {response.skills.length === 0 && response.repos.length === 0 && (
                <div className="py-10 text-center text-xs text-slate-500">
                  未找到匹配结果，可以换个关键字，或在「按项目 / 仓库搜」中取消勾选“优先限定含 skills 仓库”扩大范围。
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* SKILL.md 内容预览叠加弹窗 */}
      {preview && (
        <div className="fixed inset-0 bg-black/75 flex items-center justify-center z-[60] p-4">
          <div className="bg-slate-900 border border-slate-700 rounded-2xl max-w-2xl w-full max-h-[82vh] flex flex-col overflow-hidden">
            <div className="p-4 border-b border-slate-800 flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-sm font-semibold truncate">
                  {preview.data?.name || preview.skill.slug}
                </div>
                <div className="text-[11px] font-mono text-slate-500 truncate">
                  {preview.skill.fullName}/{preview.skill.skillMdPath}
                </div>
              </div>
              <button onClick={() => setPreview(null)} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-4">
              {preview.loading ? (
                <div className="py-10 text-center text-xs text-slate-400 inline-flex items-center gap-2 w-full justify-center">
                  <Loader2 className="w-4 h-4 animate-spin" /> 正在拉取 SKILL.md...
                </div>
              ) : preview.error ? (
                <div className="text-xs text-rose-300">{preview.error}</div>
              ) : (
                <div className="space-y-3">
                  {preview.data?.description && (
                    <div className="p-3 rounded-xl bg-indigo-500/10 border border-indigo-500/25 text-xs text-indigo-200">
                      {preview.data.description}
                    </div>
                  )}
                  <pre className="p-3.5 rounded-xl bg-slate-950 border border-slate-800 text-xs font-mono text-slate-300 whitespace-pre-wrap leading-relaxed">
                    {preview.data?.content}
                  </pre>
                </div>
              )}
            </div>
            <div className="p-3.5 border-t border-slate-800 flex justify-end gap-2">
              <button
                onClick={() => setPreview(null)}
                className="px-3.5 py-1.5 rounded-lg bg-slate-800 text-xs text-slate-300"
              >
                关闭
              </button>
              <button
                disabled={busyId === preview.skill.id}
                onClick={async () => {
                  const s = preview.skill;
                  setPreview(null);
                  await handleInstallOrBind(s);
                }}
                className="px-4 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-xs font-medium text-white"
              >
                {bindToSkill ? '绑定此来源' : '一键安装此 Skill'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
