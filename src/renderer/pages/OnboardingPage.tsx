import React, { useMemo, useState } from 'react';
import {
  CheckCircle2,
  ChevronRight,
  Cpu,
  FileText,
  FolderSync,
  RefreshCw,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import type { AdoptDecision, AgentStatusDto, DiscoveredAssetDto } from '../../shared/types';
import { api } from '../api';
import appIcon from '../assets/app-icon.png';
import { useHubStore } from '../store';

export const OnboardingPage: React.FC = () => {
  const {
    agents,
    detectAgents,
    refreshAgents,
    refreshSkills,
    refreshMcps,
    refreshRules,
    refreshSettings,
    pushToast,
  } = useHubStore();

  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [showAllAgents, setShowAllAgents] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [discovered, setDiscovered] = useState<DiscoveredAssetDto[]>([]);
  const [selectedDiscoverIds, setSelectedDiscoverIds] = useState<Record<string, boolean>>({});
  const [saving, setSaving] = useState(false);

  // Step 2 本地勾选暂存（默认全部未勾选，除非之前已开启，贯彻零侵入原则）
  const [draftControl, setDraftControl] = useState<
    Record<string, { manageSkills: boolean; manageMcp: boolean; manageRules: boolean }>
  >(() => {
    const init: Record<string, { manageSkills: boolean; manageMcp: boolean; manageRules: boolean }> = {};
    for (const a of agents) {
      init[a.id] = {
        manageSkills: a.manageSkills,
        manageMcp: a.manageMcp,
        manageRules: a.manageRules,
      };
    }
    return init;
  });

  const detectedAgents = useMemo(() => agents.filter((a) => a.isDetected), [agents]);
  const visibleAgents = showAllAgents ? agents : detectedAgents.length > 0 ? detectedAgents : agents;

  const selectedCount = useMemo(
    () =>
      Object.values(draftControl).filter((v) => v.manageSkills || v.manageMcp || v.manageRules).length,
    [draftControl]
  );

  const toggleControl = (
    agent: AgentStatusDto,
    field: 'manageSkills' | 'manageMcp' | 'manageRules'
  ) => {
    setDraftControl((prev) => {
      const cur = prev[agent.id] ?? { manageSkills: false, manageMcp: false, manageRules: false };
      return {
        ...prev,
        [agent.id]: {
          ...cur,
          [field]: !cur[field],
        },
      };
    });
  };

  const quickSelectAllDetected = () => {
    setDraftControl((prev) => {
      const next = { ...prev };
      for (const a of detectedAgents) {
        next[a.id] = {
          manageSkills: a.supportsSkills,
          manageMcp: a.supportsMcp,
          manageRules: a.supportsRules,
        };
      }
      return next;
    });
  };

  const handleSaveAgentsAndScan = async () => {
    setSaving(true);
    try {
      const selectedIds: string[] = [];
      for (const a of agents) {
        const cfg = draftControl[a.id] ?? { manageSkills: false, manageMcp: false, manageRules: false };
        if (cfg.manageSkills || cfg.manageMcp || cfg.manageRules) {
          selectedIds.push(a.id);
        }
        await api.updateAgentControl({
          agentId: a.id,
          manageSkills: a.supportsSkills && cfg.manageSkills,
          manageMcp: a.supportsMcp && cfg.manageMcp,
          manageRules: a.supportsRules && cfg.manageRules,
        });
      }
      await refreshAgents();
      const found = selectedIds.length > 0 ? await api.scanUnmanagedAssets(selectedIds) : [];
      setDiscovered(found);
      const initSel: Record<string, boolean> = {};
      for (const item of found) {
        initSel[item.id] = item.kind !== 'mcp' || !item.foundInAgents.some((entry) => entry.isSymlink);
      }
      setSelectedDiscoverIds(initSel);
      setStep(3);
    } catch (err) {
      pushToast('error', (err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const handleFinish = async (adoptSelected: boolean) => {
    setSaving(true);
    try {
      if (adoptSelected && discovered.length > 0) {
        const decisions: AdoptDecision[] = discovered.map((item) => {
          const wantAdopt = Boolean(selectedDiscoverIds[item.id]);
          const primary = item.foundInAgents[0];
          return {
            discoveredId: item.id,
            kind: item.kind,
            slug: item.slug,
            action: wantAdopt ? 'adopt' : 'skip',
            primaryAgentId: primary.agentId,
            sourcePath: primary.sourcePath,
            bindAgentIds: item.foundInAgents.map((f) => f.agentId),
            mcpConfig: item.mcpConfig,
            entries: item.foundInAgents,
          };
        });
        const res = await api.adoptDiscoveredAssets(decisions);
        if (res.adoptedCount > 0) {
          pushToast('success', `已将 ${res.adoptedCount} 项存量资产纳入中央托管并建立软链`);
        }
        if (res.errors.length > 0) {
          pushToast('error', `部分接管失败: ${res.errors[0]}`);
        }
      }
      await api.updateSettings({ onboardingCompleted: true });
      await Promise.all([refreshSettings(), refreshAgents(), refreshSkills(), refreshMcps(), refreshRules()]);
    } catch (err) {
      pushToast('error', (err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="h-screen w-screen bg-slate-950 text-slate-100 flex flex-col">
      {/* macOS 拖拽区 */}
      <div className="h-11 titlebar-drag px-24 flex items-center justify-center border-b border-slate-800/70 shrink-0">
        <span className="text-xs font-medium text-slate-400 tracking-wide">
          AgentHub 首次启动配置向导
        </span>
      </div>

      <div className="flex-1 overflow-y-auto px-8 py-8">
        <div className="max-w-4xl mx-auto">
          {/* 步骤指示器 */}
          <div className="flex items-center justify-between mb-8">
            <div className="flex items-center gap-3">
              <img src={appIcon} alt="" className="h-10 w-10 shrink-0" />
              <div>
                <h1 className="text-xl font-semibold">欢迎使用 AgentHub</h1>
                <p className="text-sm text-slate-400">
                  集中管理本地 MCP 与 Skills，通过两级软链接安全分发到你指定的 AI Agent
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2 text-xs">
              {[
                { n: 1, label: '1. 环境探测' },
                { n: 2, label: '2. 选择控制软件' },
                { n: 3, label: '3. 存量接管' },
              ].map((s) => (
                <span
                  key={s.n}
                  className={`px-3 py-1.5 rounded-full border ${
                    step === s.n
                      ? 'bg-indigo-500/20 border-indigo-500/50 text-indigo-300 font-medium'
                      : step > s.n
                        ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-400'
                        : 'bg-slate-900 border-slate-800 text-slate-500'
                  }`}
                >
                  {s.label}
                </span>
              ))}
            </div>
          </div>

          {/* Step 1: 只读探测总览 */}
          {step === 1 && (
            <div className="bg-slate-900/70 border border-slate-800 rounded-2xl p-6 space-y-6">
              <div className="flex items-start gap-4 p-4 rounded-xl bg-emerald-500/10 border border-emerald-500/25">
                <ShieldCheck className="w-6 h-6 text-emerald-400 shrink-0 mt-0.5" />
                <div className="text-sm space-y-1">
                  <div className="font-medium text-emerald-300">默认零侵入安全承诺</div>
                  <p className="text-slate-300/90 leading-relaxed">
                    当前阶段仅做<strong>只读检测</strong>，绝不修改本机任何软件目录。下一步由你手动勾选要控制哪些软件的
                    Skills 与 MCP；未勾选的软件将受到后端权限守卫保护，不会被任何操作触碰。
                  </p>
                </div>
              </div>

              <div className="flex items-center justify-between">
                <div>
                  <h2 className="text-base font-medium">
                    已在本机检测到 <span className="text-indigo-400">{detectedAgents.length}</span> 个 AI Agent（内置支持 {agents.length} 款主流软件）
                  </h2>
                  <p className="text-xs text-slate-400 mt-1">
                    覆盖 AI IDE、VS Code 插件、CLI Coding Agent、桌面客户端与 Universal 开放标准
                  </p>
                </div>
                <button
                  onClick={async () => {
                    setScanning(true);
                    try {
                      await detectAgents();
                      pushToast('success', '已重新扫描本机环境');
                    } finally {
                      setScanning(false);
                    }
                  }}
                  className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-200 flex items-center gap-1.5"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${scanning ? 'animate-spin' : ''}`} />
                  重新扫描
                </button>
              </div>

              <div className="grid grid-cols-3 gap-3">
                {detectedAgents.map((a) => (
                  <div
                    key={a.id}
                    className="p-3 rounded-xl bg-slate-950/70 border border-slate-800 flex items-center justify-between"
                  >
                    <div>
                      <div className="text-sm font-medium text-slate-100">{a.name}</div>
                      <div className="text-xs text-slate-500 mt-0.5">
                        {a.supportsSkills ? 'Skills' : ''}
                        {a.supportsSkills && a.supportsMcp ? ' · ' : ''}
                        {a.supportsMcp ? `MCP (${a.mcpFormat?.toUpperCase()})` : ''}
                      </div>
                    </div>
                    <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                  </div>
                ))}
                {detectedAgents.length === 0 && (
                  <div className="col-span-3 text-center py-6 text-sm text-slate-400">
                    暂未检测到默认路径下的 Agent，你可以在下一步手动展开全部 {agents.length} 款软件勾选或自定义路径。
                  </div>
                )}
              </div>

              <div className="flex justify-end pt-2">
                <button
                  onClick={() => setStep(2)}
                  className="px-5 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-sm font-medium text-white flex items-center gap-2"
                >
                  下一步：手动选择要控制的软件
                  <ChevronRight className="w-4 h-4" />
                </button>
              </div>
            </div>
          )}

          {/* Step 2: 手动选择控制权限 */}
          {step === 2 && (
            <div className="bg-slate-900/70 border border-slate-800 rounded-2xl p-6 space-y-5">
              <div className="flex items-center justify-between flex-wrap gap-3">
                <div>
                  <h2 className="text-base font-medium">手动勾选要纳管的 Agent 软件</h2>
                  <p className="text-xs text-slate-400 mt-1">
                    可分别为每款软件开启「控制 Skills」「控制 MCP」与「全局指令 (CLAUDE.md / AGENTS.md)」权限
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  {detectedAgents.length > 0 && (
                    <button
                      onClick={quickSelectAllDetected}
                      className="px-3 py-1.5 rounded-lg bg-indigo-500/15 hover:bg-indigo-500/25 border border-indigo-500/30 text-xs text-indigo-300"
                    >
                      全选本机已检测 ({detectedAgents.length})
                    </button>
                  )}
                  <button
                    onClick={() => setShowAllAgents((v) => !v)}
                    className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-300"
                  >
                    {showAllAgents ? '仅看本机已检测' : `展开全部 ${agents.length} 款内置软件`}
                  </button>
                </div>
              </div>

              <div className="space-y-2 max-h-[420px] overflow-y-auto pr-1">
                {visibleAgents.map((agent) => {
                  const cfg = draftControl[agent.id] ?? {
                    manageSkills: false,
                    manageMcp: false,
                    manageRules: false,
                  };
                  const active = cfg.manageSkills || cfg.manageMcp || cfg.manageRules;
                  return (
                    <div
                      key={agent.id}
                      className={`p-3.5 rounded-xl border transition flex items-center justify-between gap-4 ${
                        active
                          ? 'bg-indigo-950/30 border-indigo-500/40'
                          : 'bg-slate-950/60 border-slate-800/80'
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-medium text-slate-100">{agent.name}</span>
                          {agent.isDetected && (
                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-400 border border-emerald-500/20">
                              已安装
                            </span>
                          )}
                          {agent.readsUniversalSkills && (
                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-400">
                              支持 Universal
                            </span>
                          )}
                        </div>
                        <div className="text-xs text-slate-500 truncate mt-0.5">
                          {agent.effectiveSkillsPath && <span>Skills: {agent.effectiveSkillsPath}</span>}
                          {agent.effectiveRulesPath && <span> · 指令: {agent.effectiveRulesPath}</span>}
                        </div>
                      </div>

                      <div className="flex items-center gap-2 shrink-0 flex-wrap justify-end">
                        <label
                          className={`flex items-center gap-1.5 text-xs px-2.5 py-1.5 rounded-lg border cursor-pointer select-none ${
                            !agent.supportsSkills
                              ? 'opacity-35 cursor-not-allowed border-slate-800 bg-slate-900'
                              : cfg.manageSkills
                                ? 'bg-indigo-500/20 border-indigo-500/50 text-indigo-200'
                                : 'bg-slate-900 border-slate-800 text-slate-400 hover:border-slate-700'
                          }`}
                        >
                          <input
                            type="checkbox"
                            disabled={!agent.supportsSkills}
                            checked={cfg.manageSkills}
                            onChange={() => toggleControl(agent, 'manageSkills')}
                            className="accent-indigo-500"
                          />
                          <Sparkles className="w-3.5 h-3.5" />
                          Skills
                        </label>

                        <label
                          className={`flex items-center gap-1.5 text-xs px-2.5 py-1.5 rounded-lg border cursor-pointer select-none ${
                            !agent.supportsMcp
                              ? 'opacity-35 cursor-not-allowed border-slate-800 bg-slate-900'
                              : cfg.manageMcp
                                ? 'bg-emerald-500/20 border-emerald-500/50 text-emerald-200'
                                : 'bg-slate-900 border-slate-800 text-slate-400 hover:border-slate-700'
                          }`}
                        >
                          <input
                            type="checkbox"
                            disabled={!agent.supportsMcp}
                            checked={cfg.manageMcp}
                            onChange={() => toggleControl(agent, 'manageMcp')}
                            className="accent-emerald-500"
                          />
                          <Cpu className="w-3.5 h-3.5" />
                          MCP
                        </label>

                        <label
                          className={`flex items-center gap-1.5 text-xs px-2.5 py-1.5 rounded-lg border cursor-pointer select-none ${
                            !agent.supportsRules
                              ? 'opacity-35 cursor-not-allowed border-slate-800 bg-slate-900'
                              : cfg.manageRules
                                ? 'bg-sky-500/20 border-sky-500/50 text-sky-200'
                                : 'bg-slate-900 border-slate-800 text-slate-400 hover:border-slate-700'
                          }`}
                        >
                          <input
                            type="checkbox"
                            disabled={!agent.supportsRules}
                            checked={cfg.manageRules}
                            onChange={() => toggleControl(agent, 'manageRules')}
                            className="accent-sky-500"
                          />
                          <FileText className="w-3.5 h-3.5" />
                          全局指令
                        </label>
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="flex items-center justify-between pt-2 border-t border-slate-800">
                <button
                  onClick={() => setStep(1)}
                  className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-sm text-slate-300"
                >
                  上一步
                </button>
                <div className="flex items-center gap-3">
                  <span className="text-xs text-slate-400">已选择控制 {selectedCount} 款软件</span>
                  <button
                    disabled={saving}
                    onClick={handleSaveAgentsAndScan}
                    className="px-5 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-sm font-medium text-white flex items-center gap-2"
                  >
                    {saving ? '保存并扫描中...' : '下一步：扫描存量资产'}
                    <ChevronRight className="w-4 h-4" />
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Step 3: 存量资产接管 */}
          {step === 3 && (
            <div className="bg-slate-900/70 border border-slate-800 rounded-2xl p-6 space-y-5">
              <div className="flex items-center gap-3">
                <FolderSync className="w-5 h-5 text-indigo-400" />
                <div>
                  <h2 className="text-base font-medium">
                    存量资产扫描结果（共发现 {discovered.length} 项）
                  </h2>
                  <p className="text-xs text-slate-400 mt-0.5">
                    勾选的资产会被复制到 ~/.agenthub/store/ 统一托管，原目录自动备份至 backups/ 后替换为软链接
                  </p>
                </div>
              </div>

              {discovered.length === 0 ? (
                <div className="p-8 rounded-xl bg-slate-950/60 border border-slate-800 text-center text-sm text-slate-400">
                  在已勾选的 Agent 中未发现需要接管的存量 Skills 或 MCP，直接进入主界面开始安装吧！
                </div>
              ) : (
                <div className="space-y-2 max-h-[380px] overflow-y-auto pr-1">
                  {discovered.map((item) => {
                    const checked = Boolean(selectedDiscoverIds[item.id]);
                    return (
                      <label
                        key={item.id}
                        className={`p-3.5 rounded-xl border flex items-center justify-between gap-4 cursor-pointer ${
                          checked
                            ? 'bg-indigo-950/30 border-indigo-500/40'
                            : 'bg-slate-950/60 border-slate-800'
                        }`}
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() =>
                              setSelectedDiscoverIds((prev) => ({ ...prev, [item.id]: !checked }))
                            }
                            className="accent-indigo-500"
                          />
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span
                                className={`text-[10px] px-1.5 py-0.5 rounded font-medium uppercase ${
                                  item.kind === 'skill'
                                    ? 'bg-indigo-500/20 text-indigo-300'
                                    : item.kind === 'mcp'
                                      ? 'bg-emerald-500/20 text-emerald-300'
                                      : 'bg-sky-500/20 text-sky-300'
                                }`}
                              >
                                {item.kind === 'rule' ? '全局指令' : item.kind}
                              </span>
                              <span className="text-sm font-medium text-slate-100">{item.slug}</span>
                            </div>
                            <div className="text-xs text-slate-400 truncate mt-0.5">
                              发现于：{item.foundInAgents.map((f) => f.agentName).join('、')}
                              {item.description ? ` — ${item.description}` : ''}
                            </div>
                          </div>
                        </div>
                      </label>
                    );
                  })}
                </div>
              )}

              <div className="flex items-center justify-between pt-2 border-t border-slate-800">
                <button
                  onClick={() => setStep(2)}
                  className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-sm text-slate-300"
                >
                  返回修改软件选择
                </button>
                <div className="flex items-center gap-3">
                  {discovered.length > 0 && (
                    <button
                      disabled={saving}
                      onClick={() => handleFinish(false)}
                      className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-sm text-slate-300"
                    >
                      暂不接管，直接进入
                    </button>
                  )}
                  <button
                    disabled={saving}
                    onClick={() => handleFinish(true)}
                    className="px-5 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-sm font-medium text-white"
                  >
                    {saving
                      ? '正在处理...'
                      : discovered.length > 0
                        ? '接管勾选项并进入 AgentHub'
                        : '完成配置，进入 AgentHub'}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
