import React, { useEffect, useState } from 'react';
import {
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cpu,
  Download,
  FolderSearch,
  GitBranch,
  Globe,
  KeyRound,
  Loader2,
  Search,
  SlidersHorizontal,
  Star,
  X,
} from 'lucide-react';
import type {
  AgentStatusDto,
  CanonicalMcpSpec,
  GitHubMcpCandidateDto,
  GitHubMcpRepoInspectDto,
  GitHubMcpSearchMode,
  GitHubMcpSearchResponse,
  GitHubRepoSearchItemDto,
} from '../../shared/types';
import { api } from '../api';
import { useHubStore } from '../store';

interface GitHubMcpSearchModalProps {
  open: boolean;
  onClose: () => void;
  managedMcpAgents: AgentStatusDto[];
  initialQuery?: string;
  onInstalled: () => Promise<void>;
  /** 把解析出的候选预填进 McpPage 的添加表单中微调 */
  onFillCreateForm: (candidate: GitHubMcpCandidateDto, repoUrl: string, bindAgentIds: string[]) => void;
}

export const GitHubMcpSearchModal: React.FC<GitHubMcpSearchModalProps> = ({
  open,
  onClose,
  managedMcpAgents,
  initialQuery,
  onInstalled,
  onFillCreateForm,
}) => {
  const { settings, pushToast, setActiveTab } = useHubStore();

  const [mode, setMode] = useState<GitHubMcpSearchMode>('mcp');
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<'stars' | 'updated' | 'best-match'>('stars');
  const [searching, setSearching] = useState(false);
  const [response, setResponse] = useState<GitHubMcpSearchResponse | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [expandedRepos, setExpandedRepos] = useState<
    Record<string, { loading: boolean; data?: GitHubMcpRepoInspectDto; error?: string }>
  >({});

  const [bindAgentIds, setBindAgentIds] = useState<string[]>([]);
  const [installedIds, setInstalledIds] = useState<Set<string>>(new Set());

  // README 预览弹窗
  const [readmePreview, setReadmePreview] = useState<{
    title: string;
    content: string;
  } | null>(null);

  // 一键安装确认浮层（选择托管 vs 外部运行、填写必填密钥/环境变量）
  const [installConfirm, setInstallConfirm] = useState<{
    candidate: GitHubMcpCandidateDto;
    repoUrl: string;
    slug: string;
    runMode: 'managed' | 'external';
    envValues: Record<string, string>;
    installing: boolean;
  } | null>(null);

  useEffect(() => {
    if (!open) return;
    setBindAgentIds(managedMcpAgents.map((a) => a.id));
    setErrorMsg(null);
    setReadmePreview(null);
    setInstallConfirm(null);
    setInstalledIds(new Set());

    const seed = initialQuery?.trim() || '';
    if (seed) {
      setQuery(seed);
      setMode('mcp');
      void runSearch(seed, 'mcp', sort);
    } else if (!response) {
      setQuery('');
    }
  }, [open, initialQuery]);

  if (!open) return null;

  const runSearch = async (q = query, m = mode, s = sort) => {
    const trimmed = q.trim();
    if (!trimmed) {
      pushToast('info', '请输入 MCP 关键字、项目名或 GitHub 仓库地址');
      return;
    }
    setSearching(true);
    setErrorMsg(null);
    setExpandedRepos({});
    setReadmePreview(null);
    try {
      const res = await api.searchGitHubMcps({
        query: trimmed,
        mode: m,
        sort: s,
        perPage: 15,
      });
      setResponse(res);
      if (res.directInspect) {
        setExpandedRepos({
          [res.directInspect.repo.fullName]: {
            loading: false,
            data: res.directInspect,
          },
        });
      }
    } catch (err) {
      setErrorMsg((err as Error).message);
      setResponse(null);
    } finally {
      setSearching(false);
    }
  };

  const handleToggleInspect = async (repo: GitHubRepoSearchItemDto) => {
    const key = repo.fullName;
    if (expandedRepos[key]) {
      setExpandedRepos((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
      return;
    }
    setExpandedRepos((prev) => ({ ...prev, [key]: { loading: true } }));
    try {
      const data = await api.inspectGitHubMcpRepo({
        owner: repo.owner,
        repo: repo.repo,
        branch: repo.defaultBranch,
      });
      setExpandedRepos((prev) => ({ ...prev, [key]: { loading: false, data } }));
    } catch (err) {
      setExpandedRepos((prev) => ({
        ...prev,
        [key]: { loading: false, error: (err as Error).message },
      }));
    }
  };

  const openInstallConfirm = (candidate: GitHubMcpCandidateDto, repoUrl: string) => {
    const initEnv: Record<string, string> = {};
    for (const item of candidate.envSchema) {
      initEnv[item.key] = candidate.defaultEnv?.[item.key] ?? '';
    }
    setInstallConfirm({
      candidate,
      repoUrl,
      slug: candidate.slug,
      runMode: candidate.canManagedInstall ? 'managed' : 'external',
      envValues: initEnv,
      installing: false,
    });
  };

  const handleConfirmInstall = async () => {
    if (!installConfirm) return;
    const { candidate, slug, runMode, envValues } = installConfirm;
    const finalSlug = slug.trim();
    if (!finalSlug) {
      pushToast('error', '请填写 MCP 标识名称 (slug)');
      return;
    }
    setInstallConfirm((prev) => (prev ? { ...prev, installing: true } : null));
    try {
      const secrets: Record<string, string> = {};
      const plainEnv: Record<string, string> = {};
      for (const item of candidate.envSchema) {
        const val = (envValues[item.key] ?? '').trim();
        if (!val) continue;
        if (item.secret) secrets[item.key] = val;
        else plainEnv[item.key] = val;
      }

      const useManaged = runMode === 'managed' && candidate.canManagedInstall && candidate.packageName;
      let spec: CanonicalMcpSpec;
      let sourceType: 'npm' | 'pypi' | 'github' | 'git' | 'local';
      let sourceUrl: string | undefined;

      if (candidate.transport !== 'stdio') {
        sourceType = 'local';
        sourceUrl = undefined;
        spec = {
          slug: finalSlug,
          transport: candidate.transport,
          runtime: 'remote_url',
          url: candidate.url,
          headers: candidate.headers,
          envSchema: candidate.envSchema,
          plainEnv,
        };
      } else if (useManaged && (candidate.sourceType === 'npm' || candidate.sourceType === 'pypi')) {
        // 复用 AgentHub 托管运行时安装链路（隔离目录 + 版本历史一键回滚）
        sourceType = candidate.sourceType;
        sourceUrl = candidate.packageName;
        const launcher = sourceType === 'npm' ? 'npx' : 'uvx';
        // 保留额外参数（去掉原 npx/uvx 包名本身，让 prepareMcpRuntime 自动拼接隔离入口）
        const extraArgs = extractExtraArgs(candidate.args ?? [], candidate.packageName!);
        spec = {
          slug: finalSlug,
          transport: 'stdio',
          runtime: 'system_cmd',
          command: launcher,
          args: [candidate.packageName!, ...extraArgs],
          envSchema: candidate.envSchema,
          plainEnv,
        };
      } else {
        // 外部按原方式运行（保留 npx / uvx / node / docker 等原启动命令）
        sourceType = 'local';
        sourceUrl = undefined;
        spec = {
          slug: finalSlug,
          transport: 'stdio',
          runtime: 'system_cmd',
          command: candidate.command,
          args: candidate.args ?? [],
          envSchema: candidate.envSchema,
          plainEnv,
        };
      }

      await api.installMcp({
        slug: finalSlug,
        displayName: candidate.displayName || finalSlug,
        description: candidate.description,
        sourceType,
        sourceUrl,
        mcpConfig: spec,
        secrets,
        bindAgentIds,
      });

      setInstalledIds((prev) => new Set(prev).add(candidate.id));
      await onInstalled();
      pushToast(
        'success',
        `MCP「${finalSlug}」已安装（${useManaged ? 'AgentHub 托管运行' : '外部运行'}）并同步至所选 Agent`
      );
      setInstallConfirm(null);
    } catch (err) {
      pushToast('error', (err as Error).message);
      setInstallConfirm((prev) => (prev ? { ...prev, installing: false } : null));
    }
  };

  return (
    <div className="fixed inset-0 bg-black/75 flex items-center justify-center z-50 p-4">
      <div className="bg-slate-900 border border-slate-700 rounded-2xl max-w-4xl w-full max-h-[88vh] flex flex-col overflow-hidden">
        {/* 头部 */}
        <div className="p-5 border-b border-slate-800 flex items-center justify-between gap-3 shrink-0">
          <div>
            <h3 className="text-base font-semibold flex items-center gap-2">
              <Globe className="w-4 h-4 text-emerald-400" />
              搜索 GitHub MCP 服务
            </h3>
            <p className="text-xs text-slate-400 mt-0.5">
              按关键字或项目名搜 GitHub 上的开源 MCP，自动解析 README 配置、npm/PyPI 包和环境变量，支持一键托管安装或填入表单微调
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
                onClick={() => setMode('mcp')}
                className={`px-3 py-1.5 rounded-lg text-xs inline-flex items-center gap-1.5 transition ${
                  mode === 'mcp'
                    ? 'bg-emerald-600 text-white font-medium'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <Cpu className="w-3.5 h-3.5" />
                按 MCP 关键字搜
              </button>
              <button
                onClick={() => setMode('repo')}
                className={`px-3 py-1.5 rounded-lg text-xs inline-flex items-center gap-1.5 transition ${
                  mode === 'repo'
                    ? 'bg-emerald-600 text-white font-medium'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <FolderSearch className="w-3.5 h-3.5" />
                按任意项目 / 仓库搜
              </button>
            </div>

            <select
              value={sort}
              onChange={(e) => setSort(e.target.value as typeof sort)}
              className="px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-300"
            >
              <option value="stars">按 Stars 排序</option>
              <option value="updated">按最近更新</option>
              <option value="best-match">按相关度</option>
            </select>

            <div className="ml-auto text-[11px] text-slate-500 inline-flex items-center gap-1">
              <KeyRound className="w-3 h-3" />
              {settings?.githubTokenSet ? (
                <span className="text-emerald-400">已配置 GitHub Token（高额度）</span>
              ) : (
                <button
                  onClick={() => {
                    onClose();
                    setActiveTab('settings');
                  }}
                  className="text-amber-300 hover:underline"
                >
                  未配置 Token（可匿名搜索，填 Token 额度更高）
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
                placeholder="输入 MCP 关键字（如 playwright、postgres、notion、figma）或直接粘贴 owner/repo..."
                className="w-full pl-9 pr-3 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
              />
            </div>
            <button
              type="submit"
              disabled={searching}
              className="px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-xs font-medium text-white inline-flex items-center gap-1.5 shrink-0"
            >
              {searching ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Search className="w-3.5 h-3.5" />}
              {searching ? '搜索中...' : '搜索'}
            </button>
          </form>

          {managedMcpAgents.length > 0 && (
            <div className="flex items-center gap-2 flex-wrap text-[11px]">
              <span className="text-slate-500">安装后自动同步配置至：</span>
              {managedMcpAgents.map((a) => {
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
                        ? 'bg-emerald-500/20 border-emerald-500/50 text-emerald-200'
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

          {!response && !searching && !errorMsg && (
            <div className="py-14 text-center space-y-2 text-xs text-slate-500">
              <Cpu className="w-8 h-8 text-emerald-400/50 mx-auto" />
              <div className="text-slate-300">输入关键字搜索 GitHub 开源 MCP，或直接粘贴仓库地址自动解析配置</div>
              <div className="flex items-center justify-center gap-2 pt-2 flex-wrap">
                {['playwright', 'postgres', 'notion', 'modelcontextprotocol/servers', 'upstash/context7'].map(
                  (sample) => (
                    <button
                      key={sample}
                      onClick={() => {
                        setQuery(sample);
                        void runSearch(sample, mode, sort);
                      }}
                      className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 font-mono"
                    >
                      试试 {sample}
                    </button>
                  )
                )}
              </div>
            </div>
          )}

          {response && (
            <>
              <div className="text-xs text-slate-400">
                共找到 {response.totalCount} 个仓库（当前展示 {response.repos.length} 个，点击「解析 MCP 配置」可自动提取安装命令与密钥项）
              </div>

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
                                  className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-300/80"
                                >
                                  {t}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>

                        <button
                          onClick={() => void handleToggleInspect(repo)}
                          className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-emerald-600 text-xs text-slate-200 hover:text-white inline-flex items-center gap-1 shrink-0 transition"
                        >
                          {expanded ? (
                            <ChevronDown className="w-3.5 h-3.5" />
                          ) : (
                            <ChevronRight className="w-3.5 h-3.5" />
                          )}
                          {expanded ? '收起详情' : '解析 MCP 配置'}
                        </button>
                      </div>

                      {expanded && (
                        <div className="px-3.5 pb-3.5 pt-2.5 border-t border-slate-800/80 bg-slate-900/50 space-y-2.5">
                          {expanded.loading ? (
                            <div className="py-4 text-center text-xs text-slate-400 inline-flex items-center gap-2 w-full justify-center">
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              正在分析 README.md、package.json 与 pyproject.toml...
                            </div>
                          ) : expanded.error ? (
                            <div className="text-xs text-rose-300 py-2">{expanded.error}</div>
                          ) : expanded.data ? (
                            <>
                              <div className="flex items-center justify-between flex-wrap gap-2">
                                <span className="text-[11px] text-slate-400">
                                  自动识别到{' '}
                                  <span className="text-emerald-300 font-medium">
                                    {expanded.data.candidates.length}
                                  </span>{' '}
                                  个可安装 MCP 配置
                                </span>
                                {expanded.data.readmeContent && (
                                  <button
                                    onClick={() =>
                                      setReadmePreview({
                                        title: `${repo.fullName} — README.md`,
                                        content: expanded.data!.readmeContent,
                                      })
                                    }
                                    className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-200 inline-flex items-center gap-1"
                                  >
                                    <BookOpen className="w-3 h-3" />
                                    预览 README
                                  </button>
                                )}
                              </div>

                              {expanded.data.candidates.length === 0 ? (
                                <div className="text-xs text-slate-500 py-2">
                                  未从该仓库自动提取到标准的 mcpServers 示例或可执行 npm/PyPI 包，你可以点右上角「预览 README」查看手动安装说明。
                                </div>
                              ) : (
                                <div className="space-y-2">
                                  {expanded.data.candidates.map((cand) => {
                                    const isInstalled =
                                      cand.alreadyInstalled || installedIds.has(cand.id);
                                    return (
                                      <div
                                        key={cand.id}
                                        className="p-3 rounded-xl bg-slate-950/90 border border-slate-800 flex items-start justify-between gap-3"
                                      >
                                        <div className="min-w-0 flex-1 space-y-1">
                                          <div className="flex items-center gap-2 flex-wrap">
                                            <span className="text-xs font-semibold text-slate-100">
                                              {cand.displayName}
                                            </span>
                                            <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-800 text-slate-400">
                                              {cand.slug}
                                            </span>
                                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 uppercase">
                                              {cand.transport}
                                            </span>
                                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-400">
                                              {cand.detectedFrom === 'readme'
                                                ? 'README 示例'
                                                : cand.detectedFrom === 'package_json'
                                                  ? 'npm 包'
                                                  : cand.detectedFrom === 'pyproject'
                                                    ? 'PyPI 包'
                                                    : 'Monorepo 子包'}
                                            </span>
                                            {cand.canManagedInstall && (
                                              <span className="text-[10px] px-1.5 py-0.5 rounded bg-indigo-500/15 text-indigo-300">
                                                支持托管隔离/回滚
                                              </span>
                                            )}
                                            {isInstalled && (
                                              <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-400 inline-flex items-center gap-1">
                                                <CheckCircle2 className="w-2.5 h-2.5" /> 已安装
                                              </span>
                                            )}
                                          </div>
                                          <div className="text-[11px] font-mono text-slate-500 truncate">
                                            {cand.transport === 'stdio'
                                              ? `$ ${cand.command ?? ''} ${(cand.args ?? []).join(' ')}`
                                              : cand.url}
                                          </div>
                                          {cand.envSchema.length > 0 && (
                                            <div className="text-[11px] text-amber-300/90 flex items-center gap-1 flex-wrap">
                                              <KeyRound className="w-3 h-3 shrink-0" />
                                              <span>
                                                环境变量：{cand.envSchema.map((e) => e.key).join('、')}
                                              </span>
                                            </div>
                                          )}
                                        </div>

                                        <div className="flex items-center gap-1.5 shrink-0">
                                          <button
                                            onClick={() => {
                                              onFillCreateForm(cand, repo.htmlUrl, bindAgentIds);
                                              onClose();
                                            }}
                                            className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-200 inline-flex items-center gap-1"
                                            title="预填到添加 MCP 表单中自由修改参数"
                                          >
                                            <SlidersHorizontal className="w-3 h-3" />
                                            微调
                                          </button>
                                          <button
                                            disabled={isInstalled}
                                            onClick={() => openInstallConfirm(cand, repo.htmlUrl)}
                                            className={`px-3 py-1.5 rounded-lg text-xs font-medium inline-flex items-center gap-1 disabled:opacity-50 ${
                                              isInstalled
                                                ? 'bg-slate-800 text-slate-400'
                                                : 'bg-emerald-600 hover:bg-emerald-500 text-white'
                                            }`}
                                          >
                                            <Download className="w-3.5 h-3.5" />
                                            {isInstalled ? '已安装' : '一键安装'}
                                          </button>
                                        </div>
                                      </div>
                                    );
                                  })}
                                </div>
                              )}
                            </>
                          ) : null}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>
      </div>

      {/* 一键安装确认浮层 */}
      {installConfirm && (
        <div className="fixed inset-0 bg-black/75 flex items-center justify-center z-[60] p-4">
          <div className="bg-slate-900 border border-slate-700 rounded-2xl max-w-lg w-full p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h4 className="text-sm font-semibold">
                安装 MCP：{installConfirm.candidate.displayName}
              </h4>
              <button
                disabled={installConfirm.installing}
                onClick={() => setInstallConfirm(null)}
                className="text-slate-400 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-3">
              <div>
                <label className="text-xs text-slate-400">本地配置标识 Slug</label>
                <input
                  value={installConfirm.slug}
                  onChange={(e) =>
                    setInstallConfirm((prev) => (prev ? { ...prev, slug: e.target.value } : null))
                  }
                  className="w-full mt-1 px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono"
                />
              </div>

              {installConfirm.candidate.canManagedInstall && (
                <div className="space-y-1.5">
                  <label className="text-xs text-slate-400">运行与升级方式</label>
                  <div className="grid grid-cols-2 gap-2 text-xs">
                    <button
                      type="button"
                      onClick={() =>
                        setInstallConfirm((prev) => (prev ? { ...prev, runMode: 'managed' } : null))
                      }
                      className={`p-2.5 rounded-xl border text-left ${
                        installConfirm.runMode === 'managed'
                          ? 'bg-indigo-500/20 border-indigo-500/50 text-indigo-200'
                          : 'bg-slate-950 border-slate-800 text-slate-400'
                      }`}
                    >
                      <div className="font-medium">AgentHub 托管运行（推荐）</div>
                      <div className="text-[10px] opacity-80 mt-0.5">
                        独立隔离环境 · 可离线 · 支持版本回滚
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setInstallConfirm((prev) => (prev ? { ...prev, runMode: 'external' } : null))
                      }
                      className={`p-2.5 rounded-xl border text-left ${
                        installConfirm.runMode === 'external'
                          ? 'bg-emerald-500/20 border-emerald-500/50 text-emerald-200'
                          : 'bg-slate-950 border-slate-800 text-slate-400'
                      }`}
                    >
                      <div className="font-medium">外部运行（按原方式）</div>
                      <div className="text-[10px] opacity-80 mt-0.5">
                        直接写入 {installConfirm.candidate.command} 命令 · 省空间
                      </div>
                    </button>
                  </div>
                </div>
              )}

              {installConfirm.candidate.envSchema.length > 0 && (
                <div className="space-y-2">
                  <label className="text-xs text-slate-400">
                    环境变量 / 密钥（标记密钥将加密存入系统钥匙串，可留空稍后填写）
                  </label>
                  {installConfirm.candidate.envSchema.map((envItem) => (
                    <div key={envItem.key} className="space-y-1">
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="font-mono text-slate-300">{envItem.key}</span>
                        {envItem.secret && <span className="text-indigo-300">加密存储</span>}
                      </div>
                      <input
                        type={envItem.secret ? 'password' : 'text'}
                        value={installConfirm.envValues[envItem.key] ?? ''}
                        onChange={(e) =>
                          setInstallConfirm((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  envValues: { ...prev.envValues, [envItem.key]: e.target.value },
                                }
                              : null
                          )
                        }
                        placeholder={envItem.description || `请输入 ${envItem.key}`}
                        className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono"
                      />
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                disabled={installConfirm.installing}
                onClick={() => setInstallConfirm(null)}
                className="px-4 py-2 rounded-lg bg-slate-800 text-xs text-slate-300"
              >
                取消
              </button>
              <button
                disabled={installConfirm.installing}
                onClick={handleConfirmInstall}
                className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-xs font-medium text-white inline-flex items-center gap-1.5"
              >
                {installConfirm.installing && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                {installConfirm.installing ? '正在安装并同步...' : '确认安装并同步'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* README 预览浮层 */}
      {readmePreview && (
        <div className="fixed inset-0 bg-black/75 flex items-center justify-center z-[60] p-4">
          <div className="bg-slate-900 border border-slate-700 rounded-2xl max-w-2xl w-full max-h-[82vh] flex flex-col overflow-hidden">
            <div className="p-4 border-b border-slate-800 flex items-center justify-between">
              <div className="text-sm font-semibold truncate">{readmePreview.title}</div>
              <button
                onClick={() => setReadmePreview(null)}
                className="text-slate-400 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <pre className="flex-1 overflow-y-auto p-4 bg-slate-950 text-xs font-mono text-slate-300 whitespace-pre-wrap leading-relaxed">
              {readmePreview.content}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
};

function extractExtraArgs(args: string[], packageName: string): string[] {
  const result: string[] = [];
  let skipNext = false;
  let skippedPkg = false;
  for (const a of args) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (a === '-y' || a === '--yes') continue;
    if (a === '--from') {
      skipNext = true;
      continue;
    }
    if (!skippedPkg && !a.startsWith('-')) {
      const cleaned = a.split(/[@=<>!~]/)[0];
      if (cleaned === packageName || a === packageName) {
        skippedPkg = true;
        continue;
      }
    }
    result.push(a);
  }
  return result;
}
