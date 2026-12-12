import React, { useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  Download,
  FileText,
  FolderOpen,
  History,
  Link2,
  Plus,
  RotateCcw,
  Save,
  Trash2,
  X,
} from 'lucide-react';
import type { AssetVersionDto, RuleItemDto } from '../../shared/types';
import { api } from '../api';
import { useHubStore } from '../store';

export const RulesPage: React.FC = () => {
  const { agents, rules, refreshRules, refreshAgents, pushToast, setActiveTab, askConfirm } = useHubStore();

  const [selectedId, setSelectedId] = useState<string | null>(() => rules[0]?.id ?? null);
  const [draftContent, setDraftContent] = useState('');
  const [versionNote, setVersionNote] = useState('');
  const [saving, setSaving] = useState(false);

  // 新建弹窗
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [newSlug, setNewSlug] = useState('');
  const [newDisplayName, setNewDisplayName] = useState('');
  const [newFileName, setNewFileName] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [newContent, setNewContent] = useState('');

  // 从本机 Agent 导入弹窗
  const [showImportModal, setShowImportModal] = useState(false);

  // 历史版本抽屉
  const [showHistory, setShowHistory] = useState(false);
  const [versions, setVersions] = useState<AssetVersionDto[]>([]);
  const [previewVersionContent, setPreviewVersionContent] = useState<string | null>(null);

  // 冲突确认弹窗
  const [conflictModal, setConflictModal] = useState<{
    assetId: string;
    agentId: string;
    targetPath: string;
    reason: string;
  } | null>(null);

  const selectedRule: RuleItemDto | null = useMemo(() => {
    if (rules.length === 0) return null;
    return rules.find((r) => r.id === selectedId) ?? rules[0];
  }, [rules, selectedId]);

  const managedRuleAgents = useMemo(
    () => agents.filter((a) => a.manageRules && a.supportsRules),
    [agents]
  );

  const agentsWithRulePath = useMemo(
    () => agents.filter((a) => a.supportsRules && a.effectiveRulesPath),
    [agents]
  );

  useEffect(() => {
    if (selectedRule) {
      setSelectedId(selectedRule.id);
      setDraftContent(selectedRule.content);
      setVersionNote('');
    }
  }, [selectedRule?.id, selectedRule?.currentVersion?.id]);

  const hasUnsavedChanges = selectedRule ? draftContent !== selectedRule.content : false;

  const handleSave = async () => {
    if (!selectedRule) return;
    setSaving(true);
    try {
      await api.saveRuleContent({
        assetId: selectedRule.id,
        content: draftContent,
        versionNote: versionNote.trim() || undefined,
      });
      await Promise.all([refreshRules(), refreshAgents()]);
      setVersionNote('');
      pushToast('success', `已保存「${selectedRule.displayName}」并同步所有已绑定的 Agent`);
    } catch (err) {
      pushToast('error', (err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  // Cmd+S / Ctrl+S 快捷保存
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        if (selectedRule && hasUnsavedChanges) {
          e.preventDefault();
          handleSave();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedRule, draftContent, versionNote, hasUnsavedChanges]);

  const handleToggleBind = async (
    rule: RuleItemDto,
    agentId: string,
    currentlyBound: boolean,
    conflictStrategy: 'abort' | 'backup_replace' = 'abort'
  ) => {
    try {
      const res = await api.toggleRuleBinding({
        assetId: rule.id,
        agentId,
        enabled: !currentlyBound,
        conflictStrategy,
      });
      if (!res.ok && res.conflict) {
        setConflictModal({
          assetId: rule.id,
          agentId,
          targetPath: res.conflict.targetPath,
          reason: res.conflict.reason,
        });
        return;
      }
      await Promise.all([refreshRules(), refreshAgents()]);
      pushToast(
        'success',
        !currentlyBound
          ? `已软链「${rule.displayName}」到 ${agentId}`
          : `已从 ${agentId} 移除全局指令软链`
      );
    } catch (err) {
      pushToast('error', (err as Error).message);
    }
  };

  const handleCreateRule = async () => {
    if (!newSlug.trim()) {
      pushToast('error', '请填写标识名称 (slug)');
      return;
    }
    try {
      const created = await api.createRule({
        slug: newSlug.trim(),
        displayName: newDisplayName.trim() || newFileName.trim() || newSlug.trim(),
        fileName: newFileName.trim() || `${newSlug.trim()}.md`,
        description: newDesc.trim(),
        content: newContent || `# ${newDisplayName.trim() || newSlug.trim()}\n\n`,
      });
      await refreshRules();
      setSelectedId(created.id);
      setShowCreateModal(false);
      setNewSlug('');
      setNewDisplayName('');
      setNewFileName('');
      setNewDesc('');
      setNewContent('');
      pushToast('success', `已创建全局指令「${created.displayName}」`);
    } catch (err) {
      pushToast('error', (err as Error).message);
    }
  };

  const openHistoryDrawer = async () => {
    if (!selectedRule) return;
    setShowHistory(true);
    setPreviewVersionContent(null);
    const list = await api.listAssetVersions(selectedRule.id);
    setVersions(list);
  };

  const lineCount = draftContent ? draftContent.split('\n').length : 0;
  const charCount = draftContent.length;

  return (
    <div className="h-full flex flex-col gap-4">
      {/* 顶栏 */}
      <div className="flex items-center justify-between flex-wrap gap-3 shrink-0">
        <div>
          <h1 className="text-xl font-semibold">全局指令中心（CLAUDE.md / AGENTS.md / GEMINI.md）</h1>
          <p className="text-xs text-slate-400 mt-1">
            集中维护全局 CLAUDE.md、AGENTS.md、GEMINI.md 及自定义系统指令，通过两级文件软链接实时同步到各 Agent（支持多 Agent 共享同一份指令与历史回滚）
          </p>
        </div>
        <button
          onClick={() => setShowCreateModal(true)}
          className="px-3.5 py-2 rounded-xl bg-sky-600 hover:bg-sky-500 text-xs font-medium text-white flex items-center gap-1.5"
        >
          <Plus className="w-3.5 h-3.5" />
          新建全局指令
        </button>
      </div>

      {managedRuleAgents.length === 0 && (
        <div className="p-3.5 rounded-xl bg-amber-500/10 border border-amber-500/30 flex items-center justify-between shrink-0">
          <div className="text-xs text-amber-200">
            你尚未开启任何软件的「全局指令 (CLAUDE.md / AGENTS.md / GEMINI.md)」控制权。请前往 Agents 页面勾选需要同步软链接的软件。
          </div>
          <button
            onClick={() => setActiveTab('agents')}
            className="px-3 py-1.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 text-xs text-amber-200 font-medium"
          >
            前往选择软件
          </button>
        </div>
      )}

      {/* 主体左右分栏 */}
      <div className="flex-1 min-h-0 grid grid-cols-12 gap-4">
        {/* 左侧指令列表 */}
        <div className="col-span-4 lg:col-span-3 bg-slate-900/60 border border-slate-800 rounded-2xl p-3 flex flex-col gap-2 overflow-y-auto">
          <div className="text-[11px] font-medium text-slate-400 px-1.5 pt-1">
            已托管全局配置文件 ({rules.length})
          </div>
          {rules.map((rule) => {
            const active = selectedRule?.id === rule.id;
            return (
              <button
                key={rule.id}
                onClick={async () => {
                  if (hasUnsavedChanges) {
                    const confirmed = await askConfirm({
                      title: '放弃未保存的修改',
                      message: '当前内容尚未保存，切换将丢失未保存修改，确定切换？',
                      confirmLabel: '放弃并切换',
                      tone: 'danger',
                    });
                    if (!confirmed) return;
                  }
                  setSelectedId(rule.id);
                }}
                className={`w-full text-left p-3 rounded-xl border transition space-y-1.5 ${
                  active
                    ? 'bg-sky-500/15 border-sky-500/45 text-slate-100'
                    : 'bg-slate-950/60 border-slate-800/80 text-slate-300 hover:border-slate-700'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold flex items-center gap-1.5 truncate">
                    <FileText className={`w-3.5 h-3.5 shrink-0 ${active ? 'text-sky-400' : 'text-slate-500'}`} />
                    {rule.displayName}
                  </span>
                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-400 shrink-0">
                    {rule.currentVersion?.versionLabel.split(' ')[0] ?? 'v1'}
                  </span>
                </div>
                <div className="text-[11px] text-slate-500 line-clamp-2">{rule.description || rule.fileName}</div>
                <div className="flex items-center justify-between text-[10px] text-slate-500 pt-0.5">
                  <span className="font-mono">{rule.fileName}</span>
                  <span className={rule.bindings.length > 0 ? 'text-emerald-400' : 'text-slate-600'}>
                    已软链 {rule.bindings.length} 个软件
                  </span>
                </div>
              </button>
            );
          })}
        </div>

        {/* 右侧编辑与分发工作区 */}
        {selectedRule ? (
          <div className="col-span-8 lg:col-span-9 bg-slate-900/60 border border-slate-800 rounded-2xl flex flex-col min-h-0 overflow-hidden">
            {/* 头部信息与快捷动作 */}
            <div className="p-4 border-b border-slate-800 space-y-3 shrink-0">
              <div className="flex items-start justify-between gap-3 flex-wrap">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <h2 className="text-sm font-semibold text-slate-100">{selectedRule.displayName}</h2>
                    <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-slate-800 text-sky-300">
                      {selectedRule.currentVersion?.versionLabel ?? 'v1'}
                    </span>
                    {hasUnsavedChanges && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300">
                        未保存
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] font-mono text-slate-500 mt-1 truncate">
                    托管软链源：{selectedRule.activePath}
                  </div>
                </div>

                <div className="flex items-center gap-1.5 flex-wrap">
                  <button
                    onClick={() => setShowImportModal(true)}
                    className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-200 flex items-center gap-1"
                    title="从电脑现有的 CLAUDE.md / AGENTS.md 文件导入内容"
                  >
                    <Download className="w-3.5 h-3.5" />
                    从本机导入
                  </button>
                  <button
                    onClick={openHistoryDrawer}
                    className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-200 flex items-center gap-1"
                  >
                    <History className="w-3.5 h-3.5" />
                    历史版本 ({selectedRule.versionsCount})
                  </button>
                  <button
                    onClick={() => api.openPath(selectedRule.activePath)}
                    className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300"
                    title="在 Finder 中打开托管文件"
                  >
                    <FolderOpen className="w-3.5 h-3.5" />
                  </button>
                  <button
                    onClick={async () => {
                      const confirmed = await askConfirm({
                        title: '删除全局指令',
                        message: `确定删除全局指令「${selectedRule.displayName}」并移除所有受管软链？`,
                        confirmLabel: '确认删除',
                        tone: 'danger',
                      });
                      if (!confirmed) return;
                      await api.deleteRule(selectedRule.id, true);
                      await Promise.all([refreshRules(), refreshAgents()]);
                      setSelectedId(null);
                      pushToast('success', `已删除全局指令 ${selectedRule.displayName}`);
                    }}
                    className="p-1.5 rounded-lg bg-slate-800 hover:bg-rose-500/20 text-slate-400 hover:text-rose-400"
                    title="删除此全局指令"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              {/* Agent 全局指令软链分发矩阵 */}
              {managedRuleAgents.length > 0 && (
                <div className="pt-2.5 border-t border-slate-800/80 flex items-center gap-2 flex-wrap">
                  <span className="text-[11px] text-slate-500 flex items-center gap-1 mr-1">
                    <Link2 className="w-3 h-3" /> 软链分发至:
                  </span>
                  {managedRuleAgents.map((agent) => {
                    const binding = selectedRule.bindings.find((b) => b.agentId === agent.id);
                    const isBound = Boolean(binding);
                    const isBroken = binding && (binding.status === 'broken' || binding.status === 'conflict');
                    const targetFileName = agent.effectiveRulesPath
                      ? agent.effectiveRulesPath.split(/[/\\]/).pop()
                      : '';
                    return (
                      <button
                        key={agent.id}
                        title={agent.effectiveRulesPath ?? ''}
                        onClick={() => handleToggleBind(selectedRule, agent.id, isBound)}
                        className={`px-2.5 py-1 rounded-lg text-[11px] border flex items-center gap-1.5 transition ${
                          isBroken
                            ? 'bg-rose-500/15 border-rose-500/40 text-rose-300'
                            : isBound
                              ? 'bg-sky-500/20 border-sky-500/50 text-sky-200 font-medium'
                              : 'bg-slate-950 border-slate-800 text-slate-500 hover:text-slate-300 hover:border-slate-700'
                        }`}
                      >
                        <span
                          className={`w-1.5 h-1.5 rounded-full ${
                            isBroken ? 'bg-rose-400' : isBound ? 'bg-emerald-400' : 'bg-slate-600'
                          }`}
                        />
                        <span>{agent.name}</span>
                        {targetFileName && (
                          <span className="text-[10px] opacity-60 font-mono">({targetFileName})</span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Markdown 编辑器 */}
            <textarea
              value={draftContent}
              onChange={(e) => setDraftContent(e.target.value)}
              spellCheck={false}
              placeholder="在此编写全局 CLAUDE.md / AGENTS.md 规则，保存后所有已绑定的 Agent 立即通过软链接生效..."
              className="flex-1 w-full bg-slate-950/90 text-slate-200 font-mono text-xs leading-relaxed p-4 resize-none focus:outline-none"
            />

            {/* 底部状态与保存栏 */}
            <div className="p-3 border-t border-slate-800 bg-slate-900/90 flex items-center justify-between gap-3 shrink-0">
              <div className="text-[11px] text-slate-500 flex items-center gap-3">
                <span>{lineCount} 行</span>
                <span>{charCount} 字符</span>
                <span>约 {Math.ceil(charCount / 3.5)} tokens</span>
              </div>
              <div className="flex items-center gap-2">
                <input
                  value={versionNote}
                  onChange={(e) => setVersionNote(e.target.value)}
                  placeholder="本次修改备注（可选，用于历史版本）"
                  className="w-56 px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-sky-500"
                />
                <button
                  disabled={saving || !hasUnsavedChanges}
                  onClick={handleSave}
                  className="px-4 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 disabled:opacity-40 text-xs font-medium text-white flex items-center gap-1.5"
                >
                  <Save className="w-3.5 h-3.5" />
                  {saving ? '保存中...' : '保存并同步 (⌘S)'}
                </button>
              </div>
            </div>
          </div>
        ) : (
          <div className="col-span-8 lg:col-span-9 bg-slate-900/50 border border-slate-800 rounded-2xl flex items-center justify-center text-sm text-slate-500">
            请先点击右上角新建一份全局指令（如 CLAUDE.md 或 AGENTS.md）
          </div>
        )}
      </div>

      {/* 新建全局指令弹窗 */}
      {showCreateModal && (
        <div className="fixed inset-0 bg-black/75 flex items-center justify-center z-50 p-4">
          <div className="bg-slate-900 border border-slate-700 rounded-2xl max-w-lg w-full p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold">新建全局指令文件</h3>
              <button onClick={() => setShowCreateModal(false)} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="flex flex-wrap gap-2">
              {[
                { label: 'CLAUDE.md', slug: 'claude-md', name: 'CLAUDE.md（全局）', file: 'CLAUDE.md' },
                { label: 'AGENTS.md', slug: 'agents-md', name: 'AGENTS.md（全局）', file: 'AGENTS.md' },
                { label: 'GEMINI.md', slug: 'gemini-md', name: 'GEMINI.md（全局）', file: 'GEMINI.md' },
              ].map((t) => (
                <button
                  key={t.slug}
                  type="button"
                  onClick={() => {
                    setNewSlug(t.slug);
                    setNewDisplayName(t.name);
                    setNewFileName(t.file);
                  }}
                  className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-sky-600/25 border border-slate-700 text-xs text-slate-200"
                >
                  快捷填充 {t.label}
                </button>
              ))}
            </div>
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="text-xs text-slate-400">标识 Slug *</label>
                  <input
                    value={newSlug}
                    onChange={(e) => setNewSlug(e.target.value)}
                    placeholder="如 gemini-md / work-agents"
                    className="w-full mt-1 px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono"
                  />
                </div>
                <div>
                  <label className="text-xs text-slate-400">文件名</label>
                  <input
                    value={newFileName}
                    onChange={(e) => setNewFileName(e.target.value)}
                    placeholder="如 AGENTS.md"
                    className="w-full mt-1 px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono"
                  />
                </div>
              </div>
              <div>
                <label className="text-xs text-slate-400">显示名称</label>
                <input
                  value={newDisplayName}
                  onChange={(e) => setNewDisplayName(e.target.value)}
                  placeholder="例如：工作项目通用 AGENTS.md"
                  className="w-full mt-1 px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs"
                />
              </div>
              <div>
                <label className="text-xs text-slate-400">用途说明</label>
                <input
                  value={newDesc}
                  onChange={(e) => setNewDesc(e.target.value)}
                  placeholder="简短描述这份全局指令的适用范围"
                  className="w-full mt-1 px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs"
                />
              </div>
              <div>
                <label className="text-xs text-slate-400">初始内容（可选）</label>
                <textarea
                  rows={5}
                  value={newContent}
                  onChange={(e) => setNewContent(e.target.value)}
                  placeholder="# Global Instructions"
                  className="w-full mt-1 px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                onClick={() => setShowCreateModal(false)}
                className="px-4 py-2 rounded-lg bg-slate-800 text-xs text-slate-300"
              >
                取消
              </button>
              <button
                onClick={handleCreateRule}
                className="px-4 py-2 rounded-lg bg-sky-600 hover:bg-sky-500 text-xs font-medium text-white"
              >
                创建
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 从本机 Agent 导入现有全局指令弹窗 */}
      {showImportModal && selectedRule && (
        <div className="fixed inset-0 bg-black/75 flex items-center justify-center z-50 p-4">
          <div className="bg-slate-900 border border-slate-700 rounded-2xl max-w-lg w-full p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold">
                导入本机现有文件到「{selectedRule.displayName}」
              </h3>
              <button onClick={() => setShowImportModal(false)} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-slate-400">
              选择要读取的本机 Agent 路径，导入后会自动保存为新的历史版本，原文件不会被修改（后续可点击软链分发替换）。
            </p>
            <div className="space-y-1.5 max-h-72 overflow-y-auto">
              {agentsWithRulePath.map((a) => (
                <button
                  key={a.id}
                  onClick={async () => {
                    try {
                      await api.importRuleFromExistingAgent(selectedRule.id, a.id);
                      await refreshRules();
                      setShowImportModal(false);
                      pushToast('success', `已从 ${a.name} (${a.effectiveRulesPath}) 导入内容`);
                    } catch (err) {
                      pushToast('error', (err as Error).message);
                    }
                  }}
                  className="w-full text-left p-3 rounded-xl bg-slate-950 hover:bg-slate-800 border border-slate-800 flex items-center justify-between gap-2"
                >
                  <div className="min-w-0">
                    <div className="text-xs font-medium text-slate-200">{a.name}</div>
                    <div className="text-[11px] font-mono text-slate-500 truncate">{a.effectiveRulesPath}</div>
                  </div>
                  <span className="text-[11px] text-sky-400 shrink-0">导入</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* 冲突确认弹窗 */}
      {conflictModal && (
        <div className="fixed inset-0 bg-black/75 flex items-center justify-center z-50 p-4">
          <div className="bg-slate-900 border border-amber-500/40 rounded-2xl max-w-md w-full p-5 space-y-4">
            <h3 className="text-base font-semibold text-amber-300">目标位置已存在全局指令文件</h3>
            <p className="text-xs text-slate-300 leading-relaxed">
              {conflictModal.reason}：
              <br />
              <code className="text-[11px] text-slate-400 break-all">{conflictModal.targetPath}</code>
              <br />
              <span className="text-slate-400 mt-1 block">
                提示：如果你想保留原文件内容，可以先取消并点击「从本机导入」将其内容导入托管，再执行软链替换。
              </span>
            </p>
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setConflictModal(null)}
                className="px-3.5 py-2 rounded-lg bg-slate-800 text-xs text-slate-300"
              >
                取消
              </button>
              <button
                onClick={async () => {
                  const targetRule = rules.find((r) => r.id === conflictModal.assetId);
                  setConflictModal(null);
                  if (targetRule) {
                    await handleToggleBind(targetRule, conflictModal.agentId, false, 'backup_replace');
                  }
                }}
                className="px-3.5 py-2 rounded-lg bg-amber-600 hover:bg-amber-500 text-xs font-medium text-white"
              >
                备份原文件并替换为软链
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 历史版本与一键回滚抽屉 */}
      {showHistory && selectedRule && (
        <div className="fixed inset-0 bg-black/60 flex justify-end z-50">
          <div className="w-full max-w-xl bg-slate-900 border-l border-slate-800 h-full flex flex-col">
            <div className="p-5 border-b border-slate-800 flex items-center justify-between">
              <div>
                <h3 className="text-base font-semibold">历史版本：{selectedRule.displayName}</h3>
                <div className="text-xs text-slate-400 mt-0.5">每次保存自动创建不可变快照，点击可一键原子回滚</div>
              </div>
              <button onClick={() => setShowHistory(false)} className="text-slate-400 hover:text-white">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-5 space-y-4">
              <div className="space-y-2">
                {versions.map((v) => (
                  <div
                    key={v.id}
                    className="p-3 rounded-xl bg-slate-950 border border-slate-800 flex items-center justify-between gap-2 text-xs"
                  >
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="font-medium text-slate-200">{v.versionLabel}</span>
                        {v.isCurrent && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-400 flex items-center gap-1">
                            <CheckCircle2 className="w-3 h-3" /> 当前激活
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-slate-500 mt-0.5">
                        {new Date(v.installedAt).toLocaleString()}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        onClick={async () => {
                          const text = await api.readRuleVersionContent(selectedRule.id, v.id);
                          setPreviewVersionContent(text);
                        }}
                        className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-300"
                      >
                        预览
                      </button>
                      {!v.isCurrent && (
                        <button
                          onClick={async () => {
                            await api.rollbackAsset(selectedRule.id, v.id);
                            await refreshRules();
                            const updated = await api.listAssetVersions(selectedRule.id);
                            setVersions(updated);
                            pushToast('success', `已回滚至 ${v.versionLabel}，所有已绑定 Agent 已实时生效`);
                          }}
                          className="px-2.5 py-1 rounded-lg bg-sky-600/20 hover:bg-sky-600 text-[11px] text-sky-200 flex items-center gap-1"
                        >
                          <RotateCcw className="w-3 h-3" /> 回滚
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
              {previewVersionContent !== null && (
                <div className="space-y-1.5">
                  <div className="text-xs font-medium text-slate-300">历史版本内容预览</div>
                  <pre className="p-3.5 rounded-xl bg-slate-950 border border-slate-800 text-xs font-mono text-slate-300 whitespace-pre-wrap max-h-72 overflow-y-auto">
                    {previewVersionContent}
                  </pre>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
