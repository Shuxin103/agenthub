import React, { useMemo, useState } from 'react';
import {
  Cpu,
  FileText,
  FolderOpen,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type {
  AgentCategory,
  AgentStatusDto,
  DiscoveredAssetDto,
  RestoreAgentResult,
  LinkMode,
  McpConfigFormat,
  McpSchemaAdapter,
} from '../../shared/types';
import { api } from '../api';
import { AgentIcon } from '../components/AgentIcon';
import { Pagination, usePagination } from '../components/Pagination';
import { useHubStore } from '../store';

const CATEGORY_LABELS: Record<AgentCategory | 'all', string> = {
  all: '全部软件',
  ide: 'AI IDE',
  extension: 'IDE 插件',
  cli: 'CLI Agent',
  desktop: '桌面客户端',
  universal: '开放标准',
  custom: '自定义',
};

export const AgentsPage: React.FC = () => {
  const { agents, detectAgents, refreshAgents, refreshSkills, refreshMcps, refreshRules, pushToast, askConfirm } =
    useHubStore();
  const [category, setCategory] = useState<AgentCategory | 'all'>('all');
  const [search, setSearch] = useState('');
  const [onlyDetected, setOnlyDetected] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [discovery, setDiscovery] = useState<DiscoveredAssetDto[] | null>(null);
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  const { items: visibleDiscovery, resetPage: resetDiscoveryPage, ...discoveryPagination } = usePagination(discovery ?? []);
  const [adopting, setAdopting] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [restoreReport, setRestoreReport] = useState<RestoreAgentResult | null>(null);

  const [editingAgent, setEditingAgent] = useState<AgentStatusDto | null>(null);
  const [editSkillsPath, setEditSkillsPath] = useState('');
  const [editMcpPath, setEditMcpPath] = useState('');
  const [editRulesPath, setEditRulesPath] = useState('');
  const [editLinkMode, setEditLinkMode] = useState<LinkMode>('symlink');

  const [disableModal, setDisableModal] = useState<{
    agent: AgentStatusDto;
    field: 'manageSkills' | 'manageMcp' | 'manageRules';
  } | null>(null);

  const [showCustomModal, setShowCustomModal] = useState(false);
  const [customName, setCustomName] = useState('');
  const [customSkillsPath, setCustomSkillsPath] = useState('');
  const [customMcpPath, setCustomMcpPath] = useState('');
  const [customRulesPath, setCustomRulesPath] = useState('');
  const [customFormat, setCustomFormat] = useState<McpConfigFormat>('json');
  const [customRootKey, setCustomRootKey] = useState('mcpServers');
  const [customAdapter, setCustomAdapter] = useState<McpSchemaAdapter>('standard');

  const filtered = useMemo(() => {
    return agents.filter((a) => {
      if (category !== 'all' && a.category !== category) return false;
      if (onlyDetected && !a.isDetected) return false;
      if (search.trim()) {
        const q = search.toLowerCase();
        return a.name.toLowerCase().includes(q) || a.id.toLowerCase().includes(q) || a.description.toLowerCase().includes(q);
      }
      return true;
    });
  }, [agents, category, onlyDetected, search]);

  const handleToggle = async (
    agent: AgentStatusDto,
    field: 'manageSkills' | 'manageMcp' | 'manageRules'
  ) => {
    const nextVal = !agent[field];
    // 如果是关闭且已有挂载资产，弹窗让用户选择清理策略
    const hasBound =
      (field === 'manageSkills' && agent.boundSkillsCount > 0) ||
      (field === 'manageMcp' && agent.boundMcpsCount > 0) ||
      (field === 'manageRules' && agent.boundRulesCount > 0);
    if (!nextVal && hasBound) {
      setDisableModal({ agent, field });
      return;
    }

    try {
      await api.updateAgentControl({
        agentId: agent.id,
        manageSkills: field === 'manageSkills' ? nextVal : agent.manageSkills,
        manageMcp: field === 'manageMcp' ? nextVal : agent.manageMcp,
        manageRules: field === 'manageRules' ? nextVal : agent.manageRules,
      });
      await refreshAgents();
      const label =
        field === 'manageSkills' ? 'Skills' : field === 'manageMcp' ? 'MCP' : '全局指令';
      pushToast('success', `${nextVal ? '已开启' : '已关闭'} ${agent.name} 的 ${label} 纳管控制`);
    } catch (err) {
      pushToast('error', (err as Error).message);
    }
  };

  const confirmDisable = async (cleanupOnDisable: 'keep' | 'materialize' | 'remove') => {
    if (!disableModal) return;
    const { agent, field } = disableModal;
    try {
      await api.updateAgentControl({
        agentId: agent.id,
        manageSkills: field === 'manageSkills' ? false : agent.manageSkills,
        manageMcp: field === 'manageMcp' ? false : agent.manageMcp,
        manageRules: field === 'manageRules' ? false : agent.manageRules,
        cleanupOnDisable,
      });
      await Promise.all([refreshAgents(), refreshSkills(), refreshMcps(), refreshRules()]);
      pushToast('success', `已关闭 ${agent.name} 的控制权限`);
    } catch (err) {
      pushToast('error', (err as Error).message);
    } finally {
      setDisableModal(null);
    }
  };

  const openPathEditor = (agent: AgentStatusDto) => {
    setEditingAgent(agent);
    setEditSkillsPath(agent.skillsPathOverride ?? agent.effectiveSkillsPath ?? '');
    setEditMcpPath(agent.mcpPathOverride ?? agent.effectiveMcpPath ?? '');
    setEditRulesPath(agent.rulesPathOverride ?? agent.effectiveRulesPath ?? '');
    setEditLinkMode(agent.linkMode);
  };

  const savePathEditor = async () => {
    if (!editingAgent) return;
    try {
      await api.updateAgentControl({
        agentId: editingAgent.id,
        manageSkills: editingAgent.manageSkills,
        manageMcp: editingAgent.manageMcp,
        manageRules: editingAgent.manageRules,
        skillsPathOverride: editSkillsPath.trim() || null,
        mcpPathOverride: editMcpPath.trim() || null,
        rulesPathOverride: editRulesPath.trim() || null,
        linkMode: editLinkMode,
      });
      await refreshAgents();
      pushToast('success', `已保存 ${editingAgent.name} 路径与链接模式`);
      setEditingAgent(null);
    } catch (err) {
      pushToast('error', (err as Error).message);
    }
  };

  const handleAddCustom = async () => {
    if (!customName.trim()) return;
    try {
      await api.addCustomAgent({
        name: customName.trim(),
        skillsPath: customSkillsPath.trim() || undefined,
        mcpPath: customMcpPath.trim() || undefined,
        rulesPath: customRulesPath.trim() || undefined,
        mcpFormat: customFormat,
        mcpRootKey: customRootKey.trim() || 'mcpServers',
        mcpSchemaAdapter: customAdapter,
      });
      await refreshAgents();
      pushToast('success', `已添加自定义 Agent「${customName.trim()}」`);
      setShowCustomModal(false);
      setCustomName('');
      setCustomSkillsPath('');
      setCustomMcpPath('');
      setCustomRulesPath('');
    } catch (err) {
      pushToast('error', (err as Error).message);
    }
  };

  const handleScanAdoptNow = async () => {
    const managedIds = agents
      .filter((a) => a.manageSkills || a.manageMcp || a.manageRules)
      .map((a) => a.id);
    if (managedIds.length === 0) {
      pushToast('info', '请先至少开启一个 Agent 的控制权限');
      return;
    }
    setScanning(true);
    try {
      const found = await api.scanUnmanagedAssets(managedIds);
      if (!found.length) {
        pushToast('success', '已授权的 Agent 目录中没有未托管资产');
        return;
      }
      setExcluded(new Set(found.filter((item) => item.kind === 'mcp' && item.foundInAgents.some((f) => f.isSymlink))
        .map((item) => item.id)));
      resetDiscoveryPage();
      setDiscovery(found);
    } catch (error) {
      pushToast('error', (error as Error).message);
    } finally {
      setScanning(false);
    }
  };

  async function adoptPreview() {
    if (!discovery) return;
    setAdopting(true);
    try {
      const res = await api.adoptDiscoveredAssets(discovery.map((item) => ({
        discoveredId: item.id,
        kind: item.kind,
        slug: item.slug,
        action: excluded.has(item.id) ? 'skip' : 'adopt',
        primaryAgentId: item.foundInAgents[0].agentId,
        sourcePath: item.foundInAgents[0].sourcePath,
        bindAgentIds: item.foundInAgents.map((f) => f.agentId),
        mcpConfig: item.mcpConfig,
        entries: item.foundInAgents,
      })));
      setDiscovery(null);
      await Promise.all([refreshAgents(), refreshSkills(), refreshMcps(), refreshRules()]);
      if (res.adoptedCount) pushToast('success', `已接管 ${res.adoptedCount} 项存量资产`);
      if (res.errors.length) pushToast('error', res.errors.join('；'));
    } catch (error) {
      pushToast('error', (error as Error).message);
    } finally {
      setAdopting(false);
    }
  }

  async function restoreAndDisable() {
    if (!disableModal) return;
    setRestoring(true);
    const { agent, field } = disableModal;
    try {
      const kind = field === 'manageSkills' ? 'skill' : field === 'manageMcp' ? 'mcp' : 'rule';
      const report = await api.restoreAgentControl(agent.id, kind);
      setRestoreReport(report);
      setDisableModal(null);
      await Promise.all([refreshAgents(), refreshSkills(), refreshMcps(), refreshRules()]);
    } catch (error) {
      pushToast('error', (error as Error).message);
    } finally {
      setRestoring(false);
    }
  }

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-xl font-semibold">Agents 纳管控制中心</h1>
          <p className="text-xs text-slate-400 mt-1">
            内置市面 {agents.filter((a) => a.isBuiltin).length} 款主流 AI Agent · 仅已勾选开启的软件会被执行添加/删除/软链同步
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            disabled={scanning}
            onClick={handleScanAdoptNow}
            className="px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs text-slate-200"
          >
            扫描并接管存量资产
          </button>
          <button
            onClick={async () => {
              setScanning(true);
              try {
                await detectAgents();
                pushToast('success', '本机软件探测已刷新');
              } finally {
                setScanning(false);
              }
            }}
            className="px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs text-slate-200 flex items-center gap-1.5"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${scanning ? 'animate-spin' : ''}`} />
            重新探测
          </button>
          <button
            onClick={() => setShowCustomModal(true)}
            className="px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-xs font-medium text-white flex items-center gap-1.5"
          >
            <Plus className="w-3.5 h-3.5" />
            添加自定义 Agent
          </button>
        </div>
      </div>

      {/* 筛选栏 */}
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div className="flex items-center gap-1.5 flex-wrap">
          {(Object.keys(CATEGORY_LABELS) as Array<AgentCategory | 'all'>).map((cat) => (
            <button
              key={cat}
              onClick={() => setCategory(cat)}
              className={`px-3 py-1.5 rounded-lg text-xs transition ${
                category === cat
                  ? 'bg-indigo-600 text-white font-medium'
                  : 'bg-slate-900 border border-slate-800 text-slate-400 hover:text-slate-200'
              }`}
            >
              {CATEGORY_LABELS[cat]}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-3">
          <label className="flex items-center gap-1.5 text-xs text-slate-400 cursor-pointer">
            <input
              type="checkbox"
              checked={onlyDetected}
              onChange={(e) => setOnlyDetected(e.target.checked)}
              className="accent-indigo-500"
            />
            只看本机已安装
          </label>
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索 Agent..."
              className="pl-8 pr-3 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-slate-200 w-48 focus:outline-none focus:border-indigo-500"
            />
          </div>
        </div>
      </div>

      {/* Agent 网格 */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        {filtered.map((agent) => {
          const isManaged = agent.manageSkills || agent.manageMcp || agent.manageRules;
          return (
            <div
              key={agent.id}
              className={`p-4 rounded-2xl border transition ${
                isManaged
                  ? 'bg-slate-900/90 border-indigo-500/35'
                  : 'bg-slate-900/40 border-slate-800/80'
              }`}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="inline-flex min-w-0 items-center gap-2 text-sm font-semibold text-slate-100">
                      <AgentIcon agentId={agent.id} />
                      <span className="min-w-0 break-words">{agent.name}</span>
                    </span>
                    {agent.isDetected ? (
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-400 border border-emerald-500/20">
                        已安装
                      </span>
                    ) : (
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-500">
                        未检测
                      </span>
                    )}
                    {agent.mcpFormat && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-400 uppercase">
                        {agent.mcpFormat}
                      </span>
                    )}
                    {agent.linkMode === 'copy_sync' && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300">
                        Copy-Sync
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-slate-400 mt-1">{agent.description}</p>
                </div>

                <div className="flex items-center gap-1">
                  <button
                    title="自定义路径与链接模式"
                    onClick={() => openPathEditor(agent)}
                    className="p-1.5 rounded-lg hover:bg-slate-800 text-slate-400 hover:text-slate-200"
                  >
                    <Settings2 className="w-4 h-4" />
                  </button>
                  {!agent.isBuiltin && (
                    <button
                      title="删除自定义 Agent"
                      onClick={async () => {
                        const confirmed = await askConfirm({
                          title: '删除自定义 Agent',
                          message: `确定删除自定义 Agent「${agent.name}」并移除对应软链？`,
                          confirmLabel: '确认删除',
                          tone: 'danger',
                        });
                        if (!confirmed) return;
                        await api.deleteCustomAgent(agent.id, true);
                        await refreshAgents();
                        pushToast('success', '已删除自定义 Agent');
                      }}
                      className="p-1.5 rounded-lg hover:bg-rose-500/15 text-slate-400 hover:text-rose-400"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  )}
                </div>
              </div>

              {/* 路径预览 */}
              <div className="mt-3 space-y-1 text-[11px] text-slate-500 font-mono">
                {agent.effectiveSkillsPath && (
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate">Skills: {agent.effectiveSkillsPath}</span>
                    <button
                      onClick={() => api.openPath(agent.effectiveSkillsPath!)}
                      className="text-slate-400 hover:text-indigo-400 shrink-0"
                      title="打开目录"
                    >
                      <FolderOpen className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}
                {agent.effectiveMcpPath && (
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate">MCP: {agent.effectiveMcpPath}</span>
                    <button
                      onClick={() => api.openPath(agent.effectiveMcpPath!)}
                      className="text-slate-400 hover:text-emerald-400 shrink-0"
                      title="打开配置文件位置"
                    >
                      <FolderOpen className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}
                {agent.effectiveRulesPath && (
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate">全局指令: {agent.effectiveRulesPath}</span>
                    <button
                      onClick={() => api.openPath(agent.effectiveRulesPath!)}
                      className="text-slate-400 hover:text-sky-400 shrink-0"
                      title="打开全局指令位置"
                    >
                      <FolderOpen className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}
              </div>

              {/* 控制开关 */}
              <div className="mt-3 pt-3 border-t border-slate-800/80 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 flex-wrap">
                  <button
                    disabled={!agent.supportsSkills}
                    onClick={() => handleToggle(agent, 'manageSkills')}
                    className={`px-2.5 py-1.5 rounded-lg text-xs border flex items-center gap-1.5 transition ${
                      !agent.supportsSkills
                        ? 'opacity-30 cursor-not-allowed border-slate-800 bg-slate-950'
                        : agent.manageSkills
                          ? 'bg-indigo-500/20 border-indigo-500/50 text-indigo-200 font-medium'
                          : 'bg-slate-950 border-slate-800 text-slate-400 hover:border-slate-700'
                    }`}
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    Skills {agent.manageSkills ? `(${agent.boundSkillsCount})` : ''}
                  </button>

                  <button
                    disabled={!agent.supportsMcp}
                    onClick={() => handleToggle(agent, 'manageMcp')}
                    className={`px-2.5 py-1.5 rounded-lg text-xs border flex items-center gap-1.5 transition ${
                      !agent.supportsMcp
                        ? 'opacity-30 cursor-not-allowed border-slate-800 bg-slate-950'
                        : agent.manageMcp
                          ? 'bg-emerald-500/20 border-emerald-500/50 text-emerald-200 font-medium'
                          : 'bg-slate-950 border-slate-800 text-slate-400 hover:border-slate-700'
                    }`}
                  >
                    <Cpu className="w-3.5 h-3.5" />
                    MCP {agent.manageMcp ? `(${agent.boundMcpsCount})` : ''}
                  </button>

                  <button
                    disabled={!agent.supportsRules}
                    onClick={() => handleToggle(agent, 'manageRules')}
                    className={`px-2.5 py-1.5 rounded-lg text-xs border flex items-center gap-1.5 transition ${
                      !agent.supportsRules
                        ? 'opacity-30 cursor-not-allowed border-slate-800 bg-slate-950'
                        : agent.manageRules
                          ? 'bg-sky-500/20 border-sky-500/50 text-sky-200 font-medium'
                          : 'bg-slate-950 border-slate-800 text-slate-400 hover:border-slate-700'
                    }`}
                  >
                    <FileText className="w-3.5 h-3.5" />
                    全局指令 {agent.manageRules ? `(${agent.boundRulesCount})` : ''}
                  </button>
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {discovery && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div role="dialog" aria-label="接管预览" className="w-full max-w-3xl rounded-2xl border border-slate-700 bg-slate-900 p-5">
            <h3 className="font-semibold">接管预览</h3>
            <p className="mt-2 text-xs text-slate-400">
              已选 {discovery.length - excluded.size} / {discovery.length} 项。多个 Agent 指向同一 Skill 目录时会共用一份。
            </p>
            <div className="my-4 max-h-[52vh] space-y-2 overflow-auto">
              {visibleDiscovery.map((item) => (
                <label key={item.id} className="flex gap-3 rounded-lg border border-slate-800 p-3 text-xs">
                  <input type="checkbox" disabled={adopting} checked={!excluded.has(item.id)}
                    onChange={(event) => setExcluded((before) => {
                      const next = new Set(before);
                      if (event.target.checked) next.delete(item.id);
                      else next.add(item.id);
                      return next;
                    })} />
                  <div className="min-w-0 space-y-1">
                    <span className="font-medium">{item.displayName}</span>
                    {item.foundInAgents.map((entry) => (
                      <div key={entry.agentId + entry.sourcePath} className="break-all text-slate-400">
                        {entry.agentName} · {entry.sourcePath}
                        {entry.isSymlink && entry.resolvedPath ? ` → ${entry.resolvedPath}` : ''}
                        {entry.isSymlink && item.kind === 'mcp' ? '（编辑此条目会写入共享配置）' : ''}
                      </div>
                    ))}
                  </div>
                </label>
              ))}
            </div>
            <Pagination label="接管预览分页" disabled={adopting} {...discoveryPagination} />
            <div className="mt-3 flex flex-wrap items-center justify-end gap-2 text-xs">
              <div className="flex gap-3">
                <button disabled={adopting} onClick={() => setDiscovery(null)}>取消</button>
                <button disabled={adopting || excluded.size === discovery.length} onClick={adoptPreview}
                  className="rounded-lg bg-indigo-600 px-3 py-2 text-white disabled:opacity-50">
                  {adopting ? '正在接管…' : '确认接管'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {restoreReport && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div role="dialog" aria-label="恢复结果" className="w-full max-w-xl space-y-3 rounded-2xl border border-slate-700 bg-slate-900 p-5">
            <h3 className="font-semibold">恢复结果</h3>
            <p className="text-sm">已还原 {restoreReport.restored} 项 · 待处理 {restoreReport.issues.length} 项</p>
            <p className="text-xs text-slate-400">{restoreReport.disabled ? '纳管已关闭。' : '待处理项继续保留在管理列表，可以处理后重试。'}</p>
            {!!restoreReport.issues.length && (
              <ul className="max-h-[48vh] space-y-2 overflow-auto text-xs">
                {restoreReport.issues.map((item) => (
                  <li key={item.asset + item.targetPath} className="break-all rounded-lg border border-slate-800 p-2">
                    <div>{item.asset} · {item.reason}</div>
                    <div className="mt-1 text-slate-400">{item.targetPath}</div>
                  </li>
                ))}
              </ul>
            )}
            <button className="rounded-lg bg-slate-800 px-3 py-2 text-xs" onClick={() => setRestoreReport(null)}>完成</button>
          </div>
        </div>
      )}

      {/* 关闭控制权清理策略弹窗 */}
      {disableModal && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-50 p-4">
          <div className="bg-slate-900 border border-slate-700 rounded-2xl max-w-md w-full p-5 space-y-4">
            <h3 className="text-base font-semibold">
              关闭 {disableModal.agent.name} 的{' '}
              {disableModal.field === 'manageSkills'
                ? 'Skills'
                : disableModal.field === 'manageMcp'
                  ? 'MCP'
                  : '全局指令'}{' '}
              纳管？
            </h3>
            <p className="text-xs text-slate-400 leading-relaxed">
              该软件当前已有通过 AgentHub 挂载的资产。请选择关闭控制权后如何处理这些已挂载项：
            </p>
            <fieldset disabled={restoring} className="space-y-2 disabled:opacity-60">
              <button onClick={restoreAndDisable}
                className="w-full rounded-xl border border-indigo-500/50 bg-indigo-500/15 p-3 text-left">
                <div className="text-sm font-medium">{restoring ? '正在验证并还原…' : '恢复接管前状态'}</div>
                <div className="mt-1 text-xs text-slate-400">恢复原始配置和链接，然后显示恢复结果。</div>
              </button>
              <button
                onClick={() => confirmDisable('keep')}
                className="w-full text-left p-3 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700"
              >
                <div className="text-sm font-medium text-slate-100">保留现场（仅停止后续管理）</div>
                <div className="text-xs text-slate-400 mt-0.5">断开软链并保留当前内容，已有副本及 MCP 配置留在原位</div>
              </button>
              {(disableModal.field === 'manageSkills' || disableModal.field === 'manageRules') && (
                <button
                  onClick={() => confirmDisable('materialize')}
                  className="w-full text-left p-3 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700"
                >
                  <div className="text-sm font-medium text-indigo-300">解绑为独立实体副本</div>
                  <div className="text-xs text-slate-400 mt-0.5">把软链替换成真实文件/文件夹，之后即使卸载 AgentHub 仍可用</div>
                </button>
              )}
              <button
                onClick={() => confirmDisable('remove')}
                className="w-full text-left p-3 rounded-xl bg-rose-950/40 hover:bg-rose-950/70 border border-rose-500/30"
              >
                <div className="text-sm font-medium text-rose-300">彻底清理受管挂载</div>
                <div className="text-xs text-slate-400 mt-0.5">仅移除由 AgentHub 挂载的软链/配置条目（不动用户手动项）</div>
              </button>
            </fieldset>
            <div className="flex justify-end">
              <button
                disabled={restoring}
                onClick={() => setDisableModal(null)}
                className="px-3 py-1.5 text-xs text-slate-400 hover:text-slate-200"
              >
                取消
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 路径与模式编辑弹窗 */}
      {editingAgent && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-50 p-4">
          <div className="bg-slate-900 border border-slate-700 rounded-2xl max-w-lg w-full p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold">{editingAgent.name} 高级路径设置</h3>
              <button onClick={() => setEditingAgent(null)} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>

            {editingAgent.supportsSkills && (
              <div className="space-y-1.5">
                <label className="text-xs text-slate-400">Skills 目录路径</label>
                <div className="flex gap-2">
                  <input
                    value={editSkillsPath}
                    onChange={(e) => setEditSkillsPath(e.target.value)}
                    className="flex-1 px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono"
                  />
                  <button
                    onClick={async () => {
                      const picked = await api.pickDirectory();
                      if (picked) setEditSkillsPath(picked);
                    }}
                    className="px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs"
                  >
                    选择
                  </button>
                </div>
              </div>
            )}

            {editingAgent.supportsMcp && (
              <div className="space-y-1.5">
                <label className="text-xs text-slate-400">MCP 配置文件路径</label>
                <input
                  value={editMcpPath}
                  onChange={(e) => setEditMcpPath(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono"
                />
              </div>
            )}

            {editingAgent.supportsRules && (
              <div className="space-y-1.5">
                <label className="text-xs text-slate-400">全局指令文件路径（如 CLAUDE.md / AGENTS.md）</label>
                <input
                  value={editRulesPath}
                  onChange={(e) => setEditRulesPath(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono"
                />
              </div>
            )}

            {(editingAgent.supportsSkills || editingAgent.supportsRules) && (
              <div className="space-y-1.5">
                <label className="text-xs text-slate-400">Skills & 全局指令挂载方式</label>
                <select
                  value={editLinkMode}
                  onChange={(e) => setEditLinkMode(e.target.value as LinkMode)}
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs"
                >
                  <option value="symlink">软链接 Symlink / Junction（推荐，原子升级）</option>
                  <option value="copy_sync">受管副本同步 Copy-Sync（严格沙箱兜底）</option>
                </select>
              </div>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <button
                onClick={() => setEditingAgent(null)}
                className="px-4 py-2 rounded-lg bg-slate-800 text-xs text-slate-300"
              >
                取消
              </button>
              <button
                onClick={savePathEditor}
                className="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-xs font-medium text-white"
              >
                保存设置
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 新增自定义 Agent 弹窗 */}
      {showCustomModal && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-50 p-4">
          <div className="bg-slate-900 border border-slate-700 rounded-2xl max-w-lg w-full p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold">添加自定义 AI Agent</h3>
              <button onClick={() => setShowCustomModal(false)} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="space-y-3">
              <div>
                <label className="text-xs text-slate-400">软件名称 *</label>
                <input
                  value={customName}
                  onChange={(e) => setCustomName(e.target.value)}
                  placeholder="例如：My Custom IDE"
                  className="w-full mt-1 px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs"
                />
              </div>
              <div>
                <label className="text-xs text-slate-400">Skills 目录路径（可选）</label>
                <div className="flex gap-2 mt-1">
                  <input
                    value={customSkillsPath}
                    onChange={(e) => setCustomSkillsPath(e.target.value)}
                    placeholder="/Users/you/.myagent/skills"
                    className="flex-1 px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono"
                  />
                  <button
                    onClick={async () => {
                      const picked = await api.pickDirectory();
                      if (picked) setCustomSkillsPath(picked);
                    }}
                    className="px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs"
                  >
                    浏览
                  </button>
                </div>
              </div>
              <div>
                <label className="text-xs text-slate-400">MCP 配置文件路径（可选）</label>
                <input
                  value={customMcpPath}
                  onChange={(e) => setCustomMcpPath(e.target.value)}
                  placeholder="/Users/you/.myagent/mcp.json"
                  className="w-full mt-1 px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono"
                />
              </div>
              <div>
                <label className="text-xs text-slate-400">全局指令文件路径（可选，如 AGENTS.md / CLAUDE.md）</label>
                <input
                  value={customRulesPath}
                  onChange={(e) => setCustomRulesPath(e.target.value)}
                  placeholder="/Users/you/.myagent/AGENTS.md"
                  className="w-full mt-1 px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono"
                />
              </div>
              <div className="grid grid-cols-3 gap-2">
                <div>
                  <label className="text-xs text-slate-400">配置格式</label>
                  <select
                    value={customFormat}
                    onChange={(e) => setCustomFormat(e.target.value as McpConfigFormat)}
                    className="w-full mt-1 px-2.5 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs"
                  >
                    <option value="json">JSON</option>
                    <option value="jsonc">JSONC</option>
                    <option value="toml">TOML</option>
                    <option value="yaml">YAML</option>
                  </select>
                </div>
                <div>
                  <label className="text-xs text-slate-400">Root Key</label>
                  <input
                    value={customRootKey}
                    onChange={(e) => setCustomRootKey(e.target.value)}
                    className="w-full mt-1 px-2.5 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono"
                  />
                </div>
                <div>
                  <label className="text-xs text-slate-400">Schema 模板</label>
                  <select
                    value={customAdapter}
                    onChange={(e) => setCustomAdapter(e.target.value as McpSchemaAdapter)}
                    className="w-full mt-1 px-2.5 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs"
                  >
                    <option value="standard">标准 mcpServers</option>
                    <option value="vscode">VS Code servers</option>
                    <option value="codex">Codex TOML</option>
                    <option value="opencode">OpenCode</option>
                    <option value="zed">Zed</option>
                    <option value="goose">Goose YAML</option>
                  </select>
                </div>
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                onClick={() => setShowCustomModal(false)}
                className="px-4 py-2 rounded-lg bg-slate-800 text-xs text-slate-300"
              >
                取消
              </button>
              <button
                onClick={handleAddCustom}
                className="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-xs font-medium text-white"
              >
                确认添加
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
