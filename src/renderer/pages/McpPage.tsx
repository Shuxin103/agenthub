import React, { useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Cpu,
  Edit3,
  Globe,
  KeyRound,
  Link2,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import type {
  AssetVersionDto,
  CanonicalMcpSpec,
  EnvVarSchema,
  GitHubMcpCandidateDto,
  McpHealthResultDto,
  McpItemDto,
  McpTransport,
} from '../../shared/types';
import { api } from '../api';
import { GitHubMcpSearchModal } from '../components/GitHubMcpSearchModal';
import { McpDistributionDialog } from '../components/McpDistributionDialog';
import { Pagination, usePagination } from '../components/Pagination';
import { BatchUpgradeAction } from '../components/BatchUpgradeAction';
import { useHubStore } from '../store';

const MCP_PRESETS: Array<{
  label: string;
  slug: string;
  displayName: string;
  description: string;
  sourceType: 'npm' | 'pypi' | 'local';
  sourceUrl: string;
  transport: McpTransport;
  command: string;
  args: string;
  envKeys: string[];
}> = [
  {
    label: 'Filesystem',
    slug: 'filesystem',
    displayName: 'Filesystem MCP',
    description: '安全读写本地指定目录文件',
    sourceType: 'npm',
    sourceUrl: '@modelcontextprotocol/server-filesystem',
    transport: 'stdio',
    command: 'npx',
    args: '-y @modelcontextprotocol/server-filesystem /Users',
    envKeys: [],
  },
  {
    label: 'GitHub',
    slug: 'github',
    displayName: 'GitHub MCP',
    description: '访问 GitHub Issues / PR / 代码仓库',
    sourceType: 'npm',
    sourceUrl: '@modelcontextprotocol/server-github',
    transport: 'stdio',
    command: 'npx',
    args: '-y @modelcontextprotocol/server-github',
    envKeys: ['GITHUB_PERSONAL_ACCESS_TOKEN'],
  },
  {
    label: 'Playwright',
    slug: 'playwright',
    displayName: 'Playwright MCP',
    description: '浏览器自动化与网页交互',
    sourceType: 'npm',
    sourceUrl: '@playwright/mcp',
    transport: 'stdio',
    command: 'npx',
    args: '-y @playwright/mcp@latest',
    envKeys: [],
  },
  {
    label: 'Context7',
    slug: 'context7',
    displayName: 'Context7 Docs MCP',
    description: '实时拉取最新开源库官方文档',
    sourceType: 'npm',
    sourceUrl: '@upstash/context7-mcp',
    transport: 'stdio',
    command: 'npx',
    args: '-y @upstash/context7-mcp',
    envKeys: [],
  },
];

export const McpPage: React.FC = () => {
  const { agents, mcps, checkingUpdates, checkAllUpdates, refreshMcps, refreshAgents, pushToast, setActiveTab, settings, refreshSettings } =
    useHubStore();

  const [runtimeHistory, setRuntimeHistory] = useState<{ mcp: McpItemDto; versions: AssetVersionDto[] } | null>(null);
  const [changingVersion, setChangingVersion] = useState(false);
  const [savingSchedule, setSavingSchedule] = useState(false);
  const [conflictDialog, setConflictDialog] = useState<{
    mcp: McpItemDto;
    mode: 'upgrade' | 'bind' | 'unbind' | 'inspect';
    agentId?: string;
    message: string;
  } | null>(null);
  const [uninstallTarget, setUninstallTarget] = useState<McpItemDto | null>(null);
  const [selectingMcps, setSelectingMcps] = useState(false);
  const [selectedMcps, setSelectedMcps] = useState<Set<string>>(() => new Set());
  const [showDistribution, setShowDistribution] = useState(false);
  const [showBatchUninstallModal, setShowBatchUninstallModal] = useState(false);
  const [batchDeleting, setBatchDeleting] = useState<{ done: number; total: number } | null>(null);
  const [resolvingConflict, setResolvingConflict] = useState(false);
  const [githubSearch, setGithubSearch] = useState<{ open: boolean; initialQuery?: string }>({
    open: false,
  });
  const [search, setSearch] = useState('');
  const [testingId, setTestingId] = useState<string | null>(null);
  const [healthMap, setHealthMap] = useState<Record<string, McpHealthResultDto>>({});

  // 新增 / 编辑弹窗状态
  const [modalMode, setModalMode] = useState<'create' | 'edit' | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [slug, setSlug] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [description, setDescription] = useState('');
  const [sourceType, setSourceType] = useState<'npm' | 'pypi' | 'github' | 'git' | 'local'>('npm');
  const [sourceUrl, setSourceUrl] = useState('');
  const [transport, setTransport] = useState<McpTransport>('stdio');
  const [command, setCommand] = useState('npx');
  const [argsText, setArgsText] = useState('');
  const [remoteUrl, setRemoteUrl] = useState('');
  const [envRows, setEnvRows] = useState<Array<{ key: string; value: string; secret: boolean }>>([]);
  const [bindIds, setBindIds] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [installLink, setInstallLink] = useState('');

  const editingMcp = mcps.find((mcp) => mcp.id === editingId);
  const managedRuntime = editingMcp?.mcpConfig.runtime === 'managed_node' || editingMcp?.mcpConfig.runtime === 'managed_python';
  const packageRuntime = sourceType === 'npm' || sourceType === 'pypi';

  const managedMcpAgents = useMemo(
    () => agents.filter((a) => a.manageMcp && a.supportsMcp),
    [agents]
  );

  const filtered = useMemo(() => {
    if (!search.trim()) return mcps;
    const q = search.toLowerCase();
    return mcps.filter(
      (m) =>
        m.slug.toLowerCase().includes(q) ||
        m.displayName.toLowerCase().includes(q) ||
        m.description.toLowerCase().includes(q)
    );
  }, [mcps, search]);

  const { items, resetPage, ...pagination } = usePagination(filtered);
  const availableUpdates = useMemo(() => new Map(mcps.flatMap((mcp) => (
    mcp.updateAvailable && mcp.latestRemoteVer &&
      (mcp.externalUpdate?.updateAvailable || mcp.mcpConfig.runtime.startsWith('managed_'))
      ? [[mcp.id, mcp.latestRemoteVer] as const]
      : []
  ))), [mcps]);
  const updateTargets = Array.from(availableUpdates, ([assetId, version]) => ({ assetId, version }));

  function selectMcps(ids: string[], select = true) {
    setSelectedMcps((previous) => {
      const next = new Set(previous);
      for (const id of ids) {
        if (select) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }

  const handleBatchDeleteMcps = async (removeFromAgents: boolean) => {
    const validIds = new Set(mcps.map((m) => m.id));
    const ids = [...selectedMcps].filter((id) => validIds.has(id));
    if (!ids.length || batchDeleting) return;
    setBatchDeleting({ done: 0, total: ids.length });
    const removedIds: string[] = [];
    const failed: string[] = [];
    try {
      for (let i = 0; i < ids.length; i++) {
        const id = ids[i];
        try {
          await api.uninstallMcp(id, removeFromAgents);
          removedIds.push(id);
        } catch (err) {
          const item = mcps.find((m) => m.id === id);
          failed.push(`${item?.slug ?? id}: ${(err as Error).message}`);
        }
        setBatchDeleting({ done: i + 1, total: ids.length });
      }
      if (removedIds.length > 0) {
        selectMcps(removedIds, false);
        await Promise.all([refreshMcps(), refreshAgents()]);
      }
      setShowBatchUninstallModal(false);
      if (failed.length === 0) {
        pushToast(
          'success',
          removeFromAgents
            ? `已批量卸载 ${removedIds.length} 个 MCP 服务并从已绑定 Agent 移除`
            : `已批量移除 ${removedIds.length} 个 MCP 托管记录（Agent 侧原配置已保留）`
        );
        setSelectingMcps(false);
      } else {
        pushToast(
          'error',
          `成功 ${removedIds.length} 个，失败 ${failed.length} 个：${failed.slice(0, 2).join('；')}`
        );
      }
    } finally {
      setBatchDeleting(null);
    }
  };

  const openCreateModal = () => {
    setModalMode('create');
    setInstallLink('');
    setEditingId(null);
    setSlug('');
    setDisplayName('');
    setDescription('');
    setSourceType('npm');
    setSourceUrl('');
    setTransport('stdio');
    setCommand('npx');
    setArgsText('');
    setRemoteUrl('');
    setEnvRows([]);
    setBindIds(managedMcpAgents.map((a) => a.id));
  };

  const openEditModal = (mcp: McpItemDto) => {
    setModalMode('edit');
    setEditingId(mcp.id);
    setSlug(mcp.slug);
    setDisplayName(mcp.displayName);
    setDescription(mcp.description);
    setSourceType(mcp.sourceType === 'imported' ? 'local' : mcp.sourceType);
    setSourceUrl(mcp.sourceUrl ?? '');
    setTransport(mcp.mcpConfig.transport);
    setCommand(mcp.mcpConfig.command ?? '');
    setArgsText((mcp.mcpConfig.args ?? []).map((arg) => JSON.stringify(arg)).join(' '));
    setRemoteUrl(mcp.mcpConfig.url ?? '');
    const rows: Array<{ key: string; value: string; secret: boolean }> = [];
    const seen = new Set<string>();
    for (const s of mcp.mcpConfig.envSchema) {
      seen.add(s.key);
      rows.push({
        key: s.key,
        value: s.secret ? '' : mcp.mcpConfig.plainEnv?.[s.key] ?? '',
        secret: s.secret,
      });
    }
    for (const [k, v] of Object.entries(mcp.mcpConfig.plainEnv ?? {})) {
      if (seen.has(k)) continue;
      rows.push({ key: k, value: v, secret: false });
    }
    setEnvRows(rows);
  };

  const applyPreset = (p: (typeof MCP_PRESETS)[number]) => {
    setSlug(p.slug);
    setDisplayName(p.displayName);
    setDescription(p.description);
    setSourceType(p.sourceType);
    setSourceUrl(p.sourceUrl);
    setTransport(p.transport);
    setCommand(p.command);
    setArgsText(p.args);
    setEnvRows(p.envKeys.map((k) => ({ key: k, value: '', secret: true })));
  };

  const applyInstallLink = () => {
    try {
      const link = new URL(installLink.trim());
      if (link.protocol !== 'https:' && link.protocol !== 'http:') throw new Error('请输入 HTTP 或 HTTPS 链接');
      const pathname = decodeURIComponent(link.pathname).replace(/\/+$/, '');
      const npm = ['npmjs.com', 'www.npmjs.com'].includes(link.hostname) && pathname.startsWith('/package/');
      const pypi = link.hostname === 'pypi.org' && pathname.startsWith('/project/');
      const packageName = npm ? pathname.slice('/package/'.length) : pypi ? pathname.split('/')[2] : '';
      if (npm || pypi) {
        if (!packageName) throw new Error('链接未包含包名');
        setSourceType(npm ? 'npm' : 'pypi');
        setSourceUrl(packageName);
        setCommand(npm ? 'npx' : 'uvx');
        setArgsText('');
        setTransport('stdio');
      } else {
        if (link.hostname === 'github.com') {
          setModalMode(null);
          setGithubSearch({ open: true, initialQuery: installLink.trim() });
          return;
        }
        if (link.hostname === 'gitlab.com') {
          throw new Error('请输入 MCP 的可连接端点，或使用它的 npm/PyPI 安装链接');
        }
        setSourceType('local');
        setSourceUrl('');
        setTransport('streamable_http');
        setRemoteUrl(link.toString());
      }
      const name = packageName || `${link.hostname}${pathname}`;
      setSlug(name.replace(/[^a-z0-9._-]+/gi, '-').replace(/^-+|-+$/g, ''));
      setDisplayName(packageName || link.hostname);
    } catch (error) {
      pushToast('error', (error as Error).message);
    }
  };

  const handleSave = async () => {
    if (!slug.trim()) {
      pushToast('error', '请填写 MCP 标识名称 (slug)');
      return;
    }
    setSaving(true);
    try {
      const envSchema: EnvVarSchema[] = [];
      const plainEnv: Record<string, string> = {};
      const secrets: Record<string, string> = {};

      for (const row of envRows) {
        const k = row.key.trim();
        if (!k) continue;
        envSchema.push({ key: k, required: row.secret, secret: row.secret });
        if (row.secret) {
          if (row.value.trim()) secrets[k] = row.value.trim();
        } else {
          plainEnv[k] = row.value;
        }
      }

      const spec: CanonicalMcpSpec = {
        slug: slug.trim(),
        transport,
        runtime: transport === 'stdio' ? 'system_cmd' : 'remote_url',
        command: transport === 'stdio' ? command.trim() : undefined,
        args: transport === 'stdio'
          ? (modalMode === 'create' && packageRuntime && !argsText.trim()
              ? [sourceUrl.trim()]
              : splitArgs(argsText))
          : undefined,
        url: transport !== 'stdio' ? remoteUrl.trim() : undefined,
        envSchema,
        plainEnv,
      };

      if (modalMode === 'create') {
        await api.installMcp({
          slug: slug.trim(),
          displayName: displayName.trim() || slug.trim(),
          description: description.trim(),
          sourceType,
          sourceUrl: sourceUrl.trim() || undefined,
          mcpConfig: spec,
          secrets,
          bindAgentIds: bindIds,
        });
        pushToast('success', `MCP「${slug.trim()}」已安装并同步至所选 Agent 配置`);
      } else if (modalMode === 'edit' && editingId) {
        await api.updateMcpConfig({
          assetId: editingId,
          displayName: displayName.trim(),
          description: description.trim(),
          mcpConfig: spec,
          secrets,
        });
        pushToast('success', `MCP「${slug}」配置与密钥已更新并同步全部已绑定 Agent`);
      }
      await Promise.all([refreshMcps(), refreshAgents()]);
      setModalMode(null);
    } catch (err) {
      pushToast('error', (err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const handleToggleBind = async (mcp: McpItemDto, agentId: string, currentlyBound: boolean) => {
    try {
      await api.toggleMcpBinding({ assetId: mcp.id, agentId, enabled: !currentlyBound });
      await Promise.all([refreshMcps(), refreshAgents()]);
      pushToast(
        'success',
        !currentlyBound
          ? `已将 ${mcp.slug} 无损写入 ${agentId} 配置文件`
          : `已从 ${agentId} 配置文件移除 ${mcp.slug}`
      );
    } catch (err) {
      const msg = (err as Error).message;
      if (msg.includes('已在 Agent 侧修改') || msg.includes('已存在或已在 Agent 侧修改')) {
        setConflictDialog({
          mcp,
          mode: currentlyBound ? 'unbind' : 'bind',
          agentId,
          message: msg,
        });
        return;
      }
      pushToast('error', msg);
    }
  };

  const handleTest = async (mcp: McpItemDto) => {
    setTestingId(mcp.id);
    try {
      const res = await api.testMcpConnection(mcp.id);
      setHealthMap((prev) => ({ ...prev, [mcp.id]: res }));
      if (res.ok) {
        pushToast(
          'success',
          `${mcp.slug} 探活成功 (${res.latencyMs}ms${res.toolsCount !== undefined ? `, ${res.toolsCount} 个工具` : ''})`
        );
      } else {
        pushToast('error', `${mcp.slug} 探活失败: ${res.error}`);
      }
    } catch (err) {
      pushToast('error', (err as Error).message);
    } finally {
      setTestingId(null);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-xl font-semibold">MCP 服务托管中心</h1>
          <p className="text-xs text-slate-400 mt-1">
            统一配置命令与加密密钥，自动按 JSON / JSONC / TOML / YAML 规范无损合并到各 Agent 配置中
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            disabled={checkingUpdates || !mcps.length}
            onClick={() => checkAllUpdates(mcps.map((m) => m.id))}
            className="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-xs text-slate-200 flex items-center gap-1.5"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${checkingUpdates ? 'animate-spin' : ''}`} />
            检查 MCP 版本
          </button>
          <BatchUpgradeAction kind="mcp" targets={updateTargets} disabled={checkingUpdates || changingVersion}
            onComplete={() => Promise.all([refreshMcps(), refreshAgents()])} />
          <button
            disabled={mcps.length === 0 || Boolean(batchDeleting)}
            onClick={() => {
              if (selectingMcps) setSelectedMcps(new Set());
              setSelectingMcps(!selectingMcps);
            }}
            className="rounded-xl bg-slate-800 px-3.5 py-2 text-xs text-slate-200 hover:bg-slate-700 disabled:opacity-50"
          >
            {selectingMcps ? '退出多选' : '批量操作'}
          </button>
          <button
            onClick={() => setGithubSearch({ open: true, initialQuery: '' })}
            className="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 border border-emerald-500/35 text-xs font-medium text-emerald-200 flex items-center gap-1.5"
          >
            <Globe className="w-3.5 h-3.5 text-emerald-400" />
            搜索 GitHub
          </button>
          <button
            onClick={openCreateModal}
            className="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-xs font-medium text-white flex items-center gap-1.5"
          >
            <Plus className="w-3.5 h-3.5" />
            添加 MCP 服务
          </button>
        </div>
      </div>

      <label className="flex flex-wrap items-center gap-2 text-xs text-slate-300">
        <input type="checkbox" checked={settings?.checkMcpDaily === true} disabled={savingSchedule}
          onChange={async (event) => {
            setSavingSchedule(true);
            try {
              await api.updateSettings({ checkMcpDaily: event.target.checked });
              await refreshSettings();
            } catch (error) {
              pushToast('error', (error as Error).message);
            } finally {
              setSavingSchedule(false);
            }
          }} />
        每天检查一次
        <span className="text-slate-500">AgentHub 运行时检查，升级由你确认</span>
      </label>

      {managedMcpAgents.length === 0 && (
        <div className="p-4 rounded-xl bg-amber-500/10 border border-amber-500/30 flex items-center justify-between">
          <div className="text-xs text-amber-200">
            你尚未开启任何软件的 MCP 控制权。请前往 Agents 页面勾选需要自动同步配置的软件。
          </div>
          <button
            onClick={() => setActiveTab('agents')}
            className="px-3 py-1.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 text-xs text-amber-200 font-medium"
          >
            前往选择软件
          </button>
        </div>
      )}

      <div className="relative max-w-sm">
        <Search className="w-3.5 h-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
        <input
          value={search}
          onChange={(e) => { setSearch(e.target.value); resetPage(); }}
          placeholder="搜索已托管 MCP..."
          className="w-full pl-8 pr-3 py-2 rounded-xl bg-slate-900 border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-emerald-500"
        />
      </div>

      {selectingMcps && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-slate-800 bg-slate-900 p-2.5 text-xs">
          <span className="px-1 font-medium text-slate-200">已选 {selectedMcps.size} 项</span>
          <button
            disabled={!items.some((item) => !selectedMcps.has(item.id)) || Boolean(batchDeleting)}
            onClick={() => selectMcps(items.map((item) => item.id))}
            className="rounded-lg bg-slate-800 px-2.5 py-1.5 disabled:opacity-40"
          >
            全选本页
          </button>
          <button
            disabled={!filtered.some((item) => !selectedMcps.has(item.id)) || Boolean(batchDeleting)}
            onClick={() => selectMcps(filtered.map((item) => item.id))}
            className="rounded-lg bg-slate-800 px-2.5 py-1.5 disabled:opacity-40"
          >
            {search.trim() ? '全选筛选结果' : '全选已托管 MCP'} ({filtered.length})
          </button>
          <button
            disabled={!selectedMcps.size || Boolean(batchDeleting)}
            onClick={() => setSelectedMcps(new Set())}
            className="rounded-lg bg-slate-800 px-2.5 py-1.5 disabled:opacity-40"
          >
            清空选择
          </button>
          <button
            disabled={!selectedMcps.size || !managedMcpAgents.length || Boolean(batchDeleting)}
            onClick={() => setShowDistribution(true)}
            className="rounded-lg bg-emerald-600 hover:bg-emerald-500 px-3 py-1.5 text-white flex items-center gap-1 disabled:opacity-40"
          >
            <Link2 className="w-3.5 h-3.5" />
            分发到 Agent
          </button>
          <button
            disabled={!selectedMcps.size || Boolean(batchDeleting)}
            onClick={() => setShowBatchUninstallModal(true)}
            className="rounded-lg bg-rose-600 hover:bg-rose-500 px-3 py-1.5 text-white flex items-center gap-1 disabled:opacity-40"
          >
            <Trash2 className="w-3.5 h-3.5" />
            {batchDeleting
              ? `正在删除 ${batchDeleting.done} / ${batchDeleting.total}...`
              : `批量删除 (${selectedMcps.size})`}
          </button>
        </div>
      )}

      {filtered.length === 0 ? (
        <div className="p-12 rounded-2xl bg-slate-900/50 border border-slate-800/80 text-center space-y-3">
          <Cpu className="w-8 h-8 text-emerald-400/60 mx-auto" />
          <div className="text-sm text-slate-300">暂无已托管的 MCP 服务</div>
          <p className="text-xs text-slate-500 max-w-md mx-auto">
            点击「添加 MCP 服务」选择内置模板或自定义 stdio / SSE / HTTP 服务，勾选下方 Agent 图标即可一键无损写入对应软件配置。
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {items.map((mcp) => {
            const bindingByAgent = new Map(mcp.bindings.map((b) => [b.agentId, b]));
            const dirtyBindings = mcp.bindings.filter((b) => b.status === 'dirty');
            const health = healthMap[mcp.id];
            return (
              <div
                key={mcp.id}
                className="p-4 rounded-2xl bg-slate-900/70 border border-slate-800 hover:border-slate-700 transition space-y-3"
              >
                <div className="flex items-start justify-between gap-4">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      {selectingMcps && (
                        <input
                          type="checkbox"
                          aria-label={`选择 MCP ${mcp.displayName}`}
                          checked={selectedMcps.has(mcp.id)}
                          className="size-4 shrink-0 accent-emerald-500"
                          onChange={(event) => selectMcps([mcp.id], event.target.checked)}
                        />
                      )}
                      <span className="text-sm font-semibold text-slate-100">{mcp.displayName}</span>
                      <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-slate-800 text-slate-400">
                        {mcp.slug}
                      </span>
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 uppercase">
                        {mcp.mcpConfig.transport}
                      </span>
                      {mcp.secretKeysSet.length > 0 && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-indigo-500/15 text-indigo-300 flex items-center gap-1">
                          <KeyRound className="w-3 h-3" /> {mcp.secretKeysSet.length} 项加密密钥
                        </span>
                      )}
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-300">
                      {mcp.mcpConfig.runtime.startsWith('managed_') ? mcp.currentVersion?.versionLabel : '外部运行'}
                    </span>
                    {mcp.latestRemoteVer && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-400">
                          远端最新: {mcp.latestRemoteVer}
                        </span>
                      )}
                      {dirtyBindings.length > 0 && (
                        <button
                          onClick={() =>
                            setConflictDialog({
                              mcp,
                              mode: 'inspect',
                              agentId: dirtyBindings[0].agentId,
                              message: `配置文件 ${dirtyBindings[0].targetPath} 中的 MCP「${mcp.slug}」与上次同步不一致，请选择处理方式。`,
                            })
                          }
                          className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-300 flex items-center gap-1"
                          title="点击选择重新接管或备份覆盖"
                        >
                          <AlertTriangle className="w-3 h-3" /> Agent 侧有修改（点击处理）
                        </button>
                      )}
                    </div>
                    {mcp.externalUpdate && (
                      <p className="mt-1 text-xs text-slate-400">
                        {mcp.externalUpdate.method} · {mcp.externalUpdate.packageName} ·
                        {mcp.externalUpdate.currentVersion ? ` 版本 ${mcp.externalUpdate.currentVersion}` : ' 由原运行器决定版本'}
                      </p>
                    )}
                    {!mcp.externalUpdate && mcp.lastCheckedAt && mcp.latestRemoteMsg && (
                      <p className="mt-1 text-xs text-slate-400">{mcp.latestRemoteMsg}</p>
                    )}
                    {mcp.description && (
                      <p className="text-xs text-slate-400 mt-1">{mcp.description}</p>
                    )}
                    <div className="text-[11px] font-mono text-slate-500 mt-1 truncate">
                      {mcp.mcpConfig.transport === 'stdio'
                        ? `$ ${mcp.mcpConfig.command ?? ''} ${(mcp.mcpConfig.args ?? []).join(' ')}`
                        : mcp.mcpConfig.url}
                    </div>

                    {health && (
                      <div
                        className={`mt-2 text-[11px] px-2.5 py-1 rounded-lg inline-flex items-center gap-1.5 ${
                          health.ok
                            ? 'bg-emerald-500/15 text-emerald-300'
                            : 'bg-rose-500/15 text-rose-300'
                        }`}
                      >
                        <Activity className="w-3 h-3" />
                        {health.ok
                          ? `在线 · ${health.latencyMs}ms${health.toolsCount !== undefined ? ` · 发现 ${health.toolsCount} 个工具` : ''}`
                          : `连接失败: ${health.error}`}
                      </div>
                    )}
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    {availableUpdates.has(mcp.id) && (
                      <button disabled={changingVersion} className="rounded-lg bg-indigo-600 px-2.5 py-1.5 text-xs text-white"
                        onClick={async () => {
                          setChangingVersion(true);
                          try {
                            const result = await api.upgradeAsset(mcp.id);
                            if (!result.ok && result.dirtyConflict) {
                              setConflictDialog({
                                mcp,
                                mode: 'upgrade',
                                agentId: dirtyBindings[0]?.agentId ?? mcp.bindings[0]?.agentId,
                                message: result.message ?? `MCP「${mcp.slug}」已在 Agent 侧修改`,
                              });
                              return;
                            }
                            pushToast(result.ok ? 'success' : 'error', result.message ?? 'MCP 版本处理完成');
                            await Promise.all([refreshMcps(), refreshAgents()]);
                          } catch (error) {
                            const msg = (error as Error).message;
                            if (msg.includes('已在 Agent 侧修改')) {
                              setConflictDialog({
                                mcp,
                                mode: 'upgrade',
                                agentId: dirtyBindings[0]?.agentId ?? mcp.bindings[0]?.agentId,
                                message: msg,
                              });
                            } else {
                              pushToast('error', msg);
                            }
                          } finally {
                            setChangingVersion(false);
                          }
                        }}>
                        {mcp.externalUpdate ? '按原方式升级' : '安装更新'}
                      </button>
                    )}
                    {mcp.mcpConfig.runtime.startsWith('managed_') && (
                      <button className="rounded-lg bg-slate-800 px-2.5 py-1.5 text-xs"
                        onClick={async () => {
                          try {
                            setRuntimeHistory({ mcp, versions: await api.listAssetVersions(mcp.id) });
                          } catch (error) {
                            pushToast('error', (error as Error).message);
                          }
                        }}>版本历史</button>
                    )}
                    <button
                      disabled={testingId === mcp.id}
                      onClick={() => handleTest(mcp)}
                      className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-200 flex items-center gap-1"
                    >
                      <Activity className={`w-3.5 h-3.5 ${testingId === mcp.id ? 'animate-pulse text-emerald-400' : ''}`} />
                      {testingId === mcp.id ? '探活中...' : '测试连接'}
                    </button>
                    <button
                      onClick={() =>
                        setGithubSearch({
                          open: true,
                          initialQuery: mcp.externalUpdate?.packageName || mcp.slug,
                        })
                      }
                      className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300"
                      title="在 GitHub 搜索该 MCP 仓库与文档"
                    >
                      <Globe className="w-3.5 h-3.5" />
                    </button>
                    <button
                      onClick={() => openEditModal(mcp)}
                      className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300"
                      title="编辑配置与密钥"
                    >
                      <Edit3 className="w-3.5 h-3.5" />
                    </button>
                    <button
                      onClick={() => setUninstallTarget(mcp)}
                      className="p-1.5 rounded-lg bg-slate-800 hover:bg-rose-500/20 text-slate-400 hover:text-rose-400"
                      title="卸载"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>

                {/* Agent 同步开关矩阵 */}
                {managedMcpAgents.length > 0 && (
                  <div className="pt-2.5 border-t border-slate-800/80 flex items-center gap-2 flex-wrap">
                    <span className="text-[11px] text-slate-500 flex items-center gap-1 mr-1">
                      <Link2 className="w-3 h-3" /> 配置同步:
                    </span>
                    {managedMcpAgents.map((agent) => {
                      const binding = bindingByAgent.get(agent.id);
                      const isBound = Boolean(binding);
                      const isBroken = binding?.status === 'broken';
                      const isDirty = binding?.status === 'dirty';
                      return (
                        <button
                          key={agent.id}
                          title={
                            isDirty
                              ? `Agent 侧已修改（${binding?.targetPath}），点击解除绑定或处理冲突`
                              : binding?.targetPath
                          }
                          onClick={() => handleToggleBind(mcp, agent.id, isBound)}
                          className={`px-2.5 py-1 rounded-lg text-[11px] border flex items-center gap-1.5 transition ${
                            isBroken
                              ? 'bg-rose-500/15 border-rose-500/40 text-rose-300'
                              : isDirty
                                ? 'bg-amber-500/15 border-amber-500/45 text-amber-300 font-medium'
                                : isBound
                                  ? 'bg-emerald-500/20 border-emerald-500/50 text-emerald-200 font-medium'
                                  : 'bg-slate-950 border-slate-800 text-slate-500 hover:text-slate-300 hover:border-slate-700'
                          }`}
                        >
                          <span
                            className={`w-1.5 h-1.5 rounded-full ${
                              isBroken
                                ? 'bg-rose-400'
                                : isDirty
                                  ? 'bg-amber-400'
                                  : isBound
                                    ? 'bg-emerald-400'
                                    : 'bg-slate-600'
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

      <Pagination label="MCP 分页" {...pagination} />

      {/* 添加 / 编辑 MCP 弹窗 */}
      {modalMode && (
        <div className="fixed inset-0 bg-black/75 flex items-center justify-center z-50 p-4">
          <div className="bg-slate-900 border border-slate-700 rounded-2xl max-w-xl w-full max-h-[88vh] flex flex-col">
            <div className="p-5 border-b border-slate-800 flex items-center justify-between">
              <h3 className="text-base font-semibold">
                {modalMode === 'create' ? '添加新 MCP 服务' : `编辑 MCP：${slug}`}
              </h3>
              <button onClick={() => setModalMode(null)} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-5 space-y-4">
              {modalMode === 'create' && (
                <div>
                  <div className="text-xs text-slate-400 mb-1.5">常用 MCP 快捷模板：</div>
                  <div className="flex flex-wrap gap-2">
                    {MCP_PRESETS.map((p) => (
                      <button
                        key={p.slug}
                        type="button"
                        onClick={() => applyPreset(p)}
                        className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-emerald-600/20 border border-slate-700 hover:border-emerald-500/40 text-xs text-slate-200"
                      >
                        + {p.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-xs text-slate-400">标识名称 Slug *</label>
                  <input
                    disabled={modalMode === 'edit'}
                    value={slug}
                    onChange={(e) => setSlug(e.target.value)}
                    placeholder="如 github / filesystem"
                    className="w-full mt-1 px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono disabled:opacity-50"
                  />
                </div>
                <div>
                  <label className="text-xs text-slate-400">显示名称</label>
                  <input
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    placeholder="如 GitHub MCP"
                    className="w-full mt-1 px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs"
                  />
                </div>
              </div>

              <div>
                <label className="text-xs text-slate-400">简介</label>
                <input
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="描述该 MCP 的用途"
                  className="w-full mt-1 px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs"
                />
              </div>

              {modalMode === 'create' && (
                <div className="flex items-end gap-2">
                  <label className="min-w-0 flex-1 text-xs text-slate-400">MCP 端点或安装链接
                    <input value={installLink} onChange={(event) => setInstallLink(event.target.value)}
                      placeholder="MCP HTTP 端点、npm 包页或 PyPI 项目页"
                      className="mt-1 w-full rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 text-xs" />
                  </label>
                  <button type="button" disabled={!installLink.trim()} onClick={applyInstallLink}
                    className="rounded-lg bg-slate-800 px-3 py-2 text-xs disabled:opacity-50">填写配置</button>
                </div>
              )}

              <div className="grid grid-cols-3 gap-2">
                <div>
                  <label className="text-xs text-slate-400">传输协议</label>
                  <select
                    value={transport}
                    disabled={managedRuntime || (modalMode === 'create' && packageRuntime)}
                    onChange={(e) => setTransport(e.target.value as McpTransport)}
                    className="w-full mt-1 px-2.5 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs"
                  >
                    <option value="stdio">Stdio 本地命令</option>
                    <option value="streamable_http">Streamable HTTP</option>
                    <option value="sse">SSE 远程</option>
                  </select>
                </div>
                <div>
                  <label className="text-xs text-slate-400">包源类型（用于版本检查）</label>
                  <select
                    value={sourceType}
                    disabled={modalMode === 'edit'}
                    onChange={(e) => {
                      const next = e.target.value as typeof sourceType;
                      setSourceType(next);
                      if (next === 'npm' || next === 'pypi') {
                        setTransport('stdio');
                        setCommand(next === 'npm' ? 'npx' : 'uvx');
                        setArgsText('');
                      }
                    }}
                    className="w-full mt-1 px-2.5 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs"
                  >
                    <option value="npm">npm</option>
                    <option value="pypi">PyPI</option>
                    {(sourceType === 'github' || sourceType === 'git') && (
                      <option value={sourceType}>{sourceType}（外部）</option>
                    )}
                    <option value="local">本地 / 远程自定义</option>
                  </select>
                </div>
                <div>
                  <label className="text-xs text-slate-400">包名 / 源地址</label>
                  <input
                    value={sourceUrl}
                    disabled={modalMode === 'edit'}
                    onChange={(e) => setSourceUrl(e.target.value)}
                    placeholder="@modelcontextprotocol/..."
                    className="w-full mt-1 px-2.5 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono"
                  />
                </div>
              </div>

              {transport === 'stdio' ? (
                <div className="grid grid-cols-3 gap-2">
                  <div>
                    <label className="text-xs text-slate-400">启动命令 *</label>
                    <input
                      value={command}
                      disabled={managedRuntime || (modalMode === 'create' && packageRuntime)}
                      onChange={(e) => setCommand(e.target.value)}
                      placeholder="npx / uvx / node"
                      className="w-full mt-1 px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono"
                    />
                  </div>
                  <div className="col-span-2">
                    <label className="text-xs text-slate-400">启动参数（空格分隔，支持引号）</label>
                    <input
                      value={argsText}
                      disabled={managedRuntime}
                      onChange={(e) => setArgsText(e.target.value)}
                      placeholder="-y @modelcontextprotocol/server-github"
                      className="w-full mt-1 px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono"
                    />
                  </div>
                </div>
              ) : (
                <div>
                  <label className="text-xs text-slate-400">远程端点 URL *</label>
                  <input
                    value={remoteUrl}
                    onChange={(e) => setRemoteUrl(e.target.value)}
                    placeholder="https://example.com/mcp"
                    className="w-full mt-1 px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono"
                  />
                </div>
              )}

              {/* 环境变量与加密密钥 */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <label className="text-xs text-slate-400">环境变量与加密密钥（勾选密钥将存入 OS 钥匙串）</label>
                  <button
                    type="button"
                    onClick={() => setEnvRows((prev) => [...prev, { key: '', value: '', secret: true }])}
                    className="text-xs text-indigo-400 hover:text-indigo-300"
                  >
                    + 添加环境变量
                  </button>
                </div>
                {envRows.map((row, idx) => (
                  <div key={idx} className="flex items-center gap-2">
                    <input
                      value={row.key}
                      onChange={(e) =>
                        setEnvRows((prev) => prev.map((r, i) => (i === idx ? { ...r, key: e.target.value } : r)))
                      }
                      placeholder="ENV_KEY"
                      className="w-40 px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono"
                    />
                    <input
                      type={row.secret ? 'password' : 'text'}
                      value={row.value}
                      onChange={(e) =>
                        setEnvRows((prev) => prev.map((r, i) => (i === idx ? { ...r, value: e.target.value } : r)))
                      }
                      placeholder={modalMode === 'edit' && row.secret ? '留空保持原密钥不变' : '值'}
                      className="flex-1 px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono"
                    />
                    <label className="text-[11px] text-slate-400 flex items-center gap-1">
                      <input
                        type="checkbox"
                        checked={row.secret}
                        onChange={(e) =>
                          setEnvRows((prev) =>
                            prev.map((r, i) => (i === idx ? { ...r, secret: e.target.checked } : r))
                          )
                        }
                        className="accent-indigo-500"
                      />
                      密钥
                    </label>
                    <button
                      type="button"
                      onClick={() => setEnvRows((prev) => prev.filter((_, i) => i !== idx))}
                      className="text-slate-500 hover:text-rose-400"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
              </div>

              {modalMode === 'create' && managedMcpAgents.length > 0 && (
                <div>
                  <label className="text-xs text-slate-400">添加后自动同步至已纳管软件：</label>
                  <div className="flex flex-wrap gap-2 mt-1.5">
                    {managedMcpAgents.map((a) => {
                      const active = bindIds.includes(a.id);
                      return (
                        <button
                          key={a.id}
                          type="button"
                          onClick={() =>
                            setBindIds((prev) =>
                              active ? prev.filter((id) => id !== a.id) : [...prev, a.id]
                            )
                          }
                          className={`px-2.5 py-1 rounded-lg text-xs border ${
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
                </div>
              )}
            </div>

            <div className="p-4 border-t border-slate-800 flex justify-end gap-2">
              <button
                onClick={() => setModalMode(null)}
                className="px-4 py-2 rounded-lg bg-slate-800 text-xs text-slate-300"
              >
                取消
              </button>
              <button
                disabled={saving}
                onClick={handleSave}
                className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-xs font-medium text-white"
              >
                {saving ? '保存并同步中...' : '保存并同步配置'}
              </button>
            </div>
          </div>
        </div>
      )}
      {runtimeHistory && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60">
          <div role="dialog" aria-label="MCP 版本历史" className="w-full max-w-md space-y-3 rounded-xl bg-slate-900 p-5">
            <div className="flex items-center justify-between">
              <h3 className="font-medium">{runtimeHistory.mcp.displayName} · 版本历史</h3>
              <button aria-label="关闭" disabled={changingVersion} onClick={() => setRuntimeHistory(null)}><X size={16} /></button>
            </div>
            {runtimeHistory.versions.filter((version) => /^\d/.test(version.versionLabel)
              && !version.storeRelPath.endsWith('/1.0.0')).map((version) => (
              <div key={version.id} className="flex items-center justify-between rounded bg-slate-800 p-2 text-xs">
                <span>{version.versionLabel}</span>
                {version.isCurrent ? <span>当前版本</span> : (
                  <button disabled={changingVersion} className="text-indigo-300"
                    onClick={async () => {
                      setChangingVersion(true);
                      try {
                        await api.rollbackAsset(runtimeHistory.mcp.id, version.id);
                        await refreshMcps();
                        setRuntimeHistory(null);
                        pushToast('success', `已切换到 MCP ${version.versionLabel}`);
                      } catch (error) {
                        pushToast('error', (error as Error).message);
                      } finally {
                        setChangingVersion(false);
                      }
                    }}>回滚</button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* MCP 外部修改冲突解决弹窗 */}
      {conflictDialog && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div className="w-full max-w-md rounded-2xl bg-slate-900 border border-amber-500/40 p-5 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2 text-amber-300 font-semibold text-sm">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                MCP「{conflictDialog.mcp.displayName}」在 Agent 侧已被修改
              </div>
              <button
                disabled={resolvingConflict}
                onClick={() => setConflictDialog(null)}
                className="text-slate-400 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-slate-300 leading-relaxed break-all">{conflictDialog.message}</p>

            <div className="space-y-2">
              {conflictDialog.agentId && conflictDialog.mode !== 'bind' && (
                <button
                  disabled={resolvingConflict}
                  onClick={async () => {
                    setResolvingConflict(true);
                    try {
                      await api.readoptMcpFromAgent(conflictDialog.mcp.id, conflictDialog.agentId!);
                      await Promise.all([refreshMcps(), refreshAgents()]);
                      setConflictDialog(null);
                      pushToast('success', `已以 Agent 侧配置重新接管「${conflictDialog.mcp.slug}」，原有修改已保留`);
                    } catch (err) {
                      pushToast('error', (err as Error).message);
                    } finally {
                      setResolvingConflict(false);
                    }
                  }}
                  className="w-full text-left p-3 rounded-xl bg-slate-800 hover:bg-slate-700 border border-indigo-500/40 disabled:opacity-50"
                >
                  <div className="text-xs font-semibold text-indigo-300">
                    以 Agent 侧配置重新接管（推荐）
                  </div>
                  <div className="text-[11px] text-slate-400 mt-0.5">
                    读取 Agent 配置文件中的最新参数与环境变量同步回 AgentHub，随后可正常升级或管理
                  </div>
                </button>
              )}

              {(conflictDialog.mode === 'upgrade' || conflictDialog.mode === 'inspect') &&
                availableUpdates.has(conflictDialog.mcp.id) && (
                  <button
                    disabled={resolvingConflict}
                    onClick={async () => {
                      setResolvingConflict(true);
                      try {
                        const res = await api.upgradeAsset(conflictDialog.mcp.id, 'backup_and_overwrite');
                        await Promise.all([refreshMcps(), refreshAgents()]);
                        setConflictDialog(null);
                        pushToast(res.ok ? 'success' : 'error', res.message ?? '已备份并完成升级');
                      } catch (err) {
                        pushToast('error', (err as Error).message);
                      } finally {
                        setResolvingConflict(false);
                      }
                    }}
                    className="w-full text-left p-3 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/40 disabled:opacity-50"
                  >
                    <div className="text-xs font-semibold text-amber-300">
                      备份原配置文件并继续升级
                    </div>
                    <div className="text-[11px] text-slate-400 mt-0.5">
                      先将原文件自动备份到 ~/.agenthub/backups/，保留外部环境变量并升级到最新版
                    </div>
                  </button>
                )}

              {conflictDialog.mode === 'bind' && conflictDialog.agentId && (
                <button
                  disabled={resolvingConflict}
                  onClick={async () => {
                    setResolvingConflict(true);
                    try {
                      await api.toggleMcpBinding({
                        assetId: conflictDialog.mcp.id,
                        agentId: conflictDialog.agentId!,
                        enabled: true,
                        conflictStrategy: 'backup_replace',
                      });
                      await Promise.all([refreshMcps(), refreshAgents()]);
                      setConflictDialog(null);
                      pushToast('success', `已备份原配置并覆盖同步「${conflictDialog.mcp.slug}」`);
                    } catch (err) {
                      pushToast('error', (err as Error).message);
                    } finally {
                      setResolvingConflict(false);
                    }
                  }}
                  className="w-full text-left p-3 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/40 disabled:opacity-50"
                >
                  <div className="text-xs font-semibold text-amber-300">备份原配置并覆盖同步</div>
                  <div className="text-[11px] text-slate-400 mt-0.5">
                    将 Agent 原文件备份到 ~/.agenthub/backups/ 后写入 AgentHub 中的配置
                  </div>
                </button>
              )}

              {conflictDialog.mode === 'unbind' && conflictDialog.agentId && (
                <button
                  disabled={resolvingConflict}
                  onClick={async () => {
                    setResolvingConflict(true);
                    try {
                      await api.toggleMcpBinding({
                        assetId: conflictDialog.mcp.id,
                        agentId: conflictDialog.agentId!,
                        enabled: false,
                        conflictStrategy: 'detach_only',
                      });
                      await Promise.all([refreshMcps(), refreshAgents()]);
                      setConflictDialog(null);
                      pushToast('success', '已解除绑定并保留 Agent 侧原配置文件');
                    } catch (err) {
                      pushToast('error', (err as Error).message);
                    } finally {
                      setResolvingConflict(false);
                    }
                  }}
                  className="w-full text-left p-3 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 disabled:opacity-50"
                >
                  <div className="text-xs font-semibold text-slate-200">
                    仅解除绑定（保留 Agent 侧原配置）
                  </div>
                  <div className="text-[11px] text-slate-400 mt-0.5">
                    不修改 Agent 配置文件，仅取消 AgentHub 对该 Agent 的同步记录
                  </div>
                </button>
              )}
            </div>

            <div className="flex justify-end">
              <button
                disabled={resolvingConflict}
                onClick={() => setConflictDialog(null)}
                className="px-3.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-300"
              >
                取消
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MCP 卸载确认弹窗（支持保留 Agent 原配置） */}
      {uninstallTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div className="w-full max-w-md rounded-2xl bg-slate-900 border border-slate-700 p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold">卸载 MCP「{uninstallTarget.displayName}」</h3>
              <button
                disabled={resolvingConflict}
                onClick={() => setUninstallTarget(null)}
                className="text-slate-400 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-slate-400 leading-relaxed">
              请选择卸载方式。如果该 MCP 在 Agent 侧被手动修改过，可选择仅移除托管记录并保留原配置。
            </p>
            <div className="space-y-2">
              <button
                disabled={resolvingConflict}
                onClick={async () => {
                  setResolvingConflict(true);
                  try {
                    await api.uninstallMcp(uninstallTarget.id, false);
                    await Promise.all([refreshMcps(), refreshAgents()]);
                    pushToast('success', `已移除 MCP「${uninstallTarget.slug}」托管记录，Agent 侧原配置已保留`);
                    setUninstallTarget(null);
                  } catch (err) {
                    pushToast('error', (err as Error).message);
                  } finally {
                    setResolvingConflict(false);
                  }
                }}
                className="w-full text-left p-3 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 disabled:opacity-50"
              >
                <div className="text-xs font-semibold text-slate-100">
                  仅从 AgentHub 移除记录（保留 Agent 原配置）
                </div>
                <div className="text-[11px] text-slate-400 mt-0.5">
                  不修改 Claude Code / Codex 等配置文件中的已有条目
                </div>
              </button>
              <button
                disabled={resolvingConflict}
                onClick={async () => {
                  setResolvingConflict(true);
                  try {
                    await api.uninstallMcp(uninstallTarget.id, true);
                    await Promise.all([refreshMcps(), refreshAgents()]);
                    pushToast('success', `已卸载 MCP「${uninstallTarget.slug}」并从已绑定 Agent 移除`);
                    setUninstallTarget(null);
                  } catch (err) {
                    pushToast('error', (err as Error).message);
                  } finally {
                    setResolvingConflict(false);
                  }
                }}
                className="w-full text-left p-3 rounded-xl bg-rose-950/40 hover:bg-rose-950/70 border border-rose-500/35 disabled:opacity-50"
              >
                <div className="text-xs font-semibold text-rose-300">
                  彻底卸载并从所有 Agent 配置文件移除
                </div>
                <div className="text-[11px] text-slate-400 mt-0.5">
                  从 AgentHub 和已绑定的 Agent 配置文件中一并删除（若 Agent 侧改过会被安全拦截）
                </div>
              </button>
            </div>
            <div className="flex justify-end">
              <button
                disabled={resolvingConflict}
                onClick={() => setUninstallTarget(null)}
                className="px-3.5 py-1.5 rounded-lg bg-slate-800 text-xs text-slate-300"
              >
                取消
              </button>
            </div>
          </div>
        </div>
      )}

      {showDistribution && (
        <McpDistributionDialog
          agents={managedMcpAgents}
          mcps={mcps.filter((m) => selectedMcps.has(m.id))}
          onClose={() => setShowDistribution(false)}
          onComplete={() => Promise.all([refreshMcps(), refreshAgents()])}
        />
      )}

      {showBatchUninstallModal && selectedMcps.size > 0 && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-2xl bg-slate-900 border border-slate-800 p-5 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-slate-100">
                批量卸载 {selectedMcps.size} 个 MCP 服务
              </h2>
              <button
                disabled={Boolean(batchDeleting)}
                onClick={() => setShowBatchUninstallModal(false)}
                className="text-slate-400 hover:text-slate-200 disabled:opacity-40"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-slate-400 leading-relaxed">
              请选择批量卸载方式。如果部分 MCP 在 Agent 侧被手动修改过，可选择仅移除托管记录并保留原配置。
            </p>
            {batchDeleting && (
              <div className="text-xs text-indigo-300 font-medium">
                正在处理 {batchDeleting.done} / {batchDeleting.total}...
              </div>
            )}
            <div className="space-y-2">
              <button
                disabled={Boolean(batchDeleting)}
                onClick={() => handleBatchDeleteMcps(false)}
                className="w-full text-left p-3 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 disabled:opacity-50"
              >
                <div className="text-xs font-semibold text-slate-100">
                  仅从 AgentHub 移除记录（保留 Agent 原配置）
                </div>
                <div className="text-[11px] text-slate-400 mt-0.5">
                  不修改 Claude Code / Codex 等配置文件中的已有条目
                </div>
              </button>
              <button
                disabled={Boolean(batchDeleting)}
                onClick={() => handleBatchDeleteMcps(true)}
                className="w-full text-left p-3 rounded-xl bg-rose-950/40 hover:bg-rose-950/70 border border-rose-500/35 disabled:opacity-50"
              >
                <div className="text-xs font-semibold text-rose-300">
                  彻底卸载并从已绑定 Agent 移除配置
                </div>
                <div className="text-[11px] text-slate-400 mt-0.5">
                  自动备份各 Agent 配置文件后移除这 {selectedMcps.size} 个 MCP 条目及托管运行目录
                </div>
              </button>
            </div>
          </div>
        </div>
      )}

      <GitHubMcpSearchModal
        open={githubSearch.open}
        onClose={() => setGithubSearch({ open: false })}
        managedMcpAgents={managedMcpAgents}
        initialQuery={githubSearch.initialQuery}
        onInstalled={async () => {
          await Promise.all([refreshMcps(), refreshAgents()]);
        }}
        onFillCreateForm={(cand: GitHubMcpCandidateDto, _repoUrl: string, targetBindIds: string[]) => {
          setModalMode('create');
          setEditingId(null);
          setSlug(cand.slug);
          setDisplayName(cand.displayName || cand.slug);
          setDescription(cand.description || '');
          setSourceType(cand.canManagedInstall && (cand.sourceType === 'npm' || cand.sourceType === 'pypi') ? cand.sourceType : 'local');
          setSourceUrl(cand.packageName || '');
          setTransport(cand.transport);
          setCommand(cand.command || (cand.sourceType === 'pypi' ? 'uvx' : 'npx'));
          setArgsText((cand.args ?? []).join(' '));
          setRemoteUrl(cand.url || '');
          setEnvRows(
            cand.envSchema.map((e) => ({
              key: e.key,
              value: cand.defaultEnv?.[e.key] ?? '',
              secret: e.secret,
            }))
          );
          setBindIds(targetBindIds);
          setInstallLink('');
        }}
      />
    </div>
  );
};

function splitArgs(raw: string): string[] {
  return (raw.match(/"(?:[^"\\]|\\.)*"|'[^']*'|[^\s]+/g) ?? []).map((arg) => {
    if (arg.startsWith('"') && arg.endsWith('"')) {
      try {
        return JSON.parse(arg) as string;
      } catch {
        return arg.slice(1, -1);
      }
    }
    return arg.startsWith("'") && arg.endsWith("'") ? arg.slice(1, -1) : arg;
  });
}
