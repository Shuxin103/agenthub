import React, { useMemo, useState } from 'react';
import { CheckCircle2, Link2, Loader2, X } from 'lucide-react';
import type { AgentStatusDto, McpItemDto } from '../../shared/types';
import { api } from '../api';
import { Pagination, usePagination } from './Pagination';

interface Props {
  agents: AgentStatusDto[];
  mcps: McpItemDto[];
  onClose: () => void;
  onComplete: () => Promise<unknown>;
}

interface DistributionIssue {
  key: string;
  title: string;
  reason: string;
}

interface DistributionSummary {
  linked: number;
  alreadyLinked: number;
  issues: DistributionIssue[];
}

export function McpDistributionDialog({ agents, mcps, onClose, onComplete }: Props) {
  const [selectedAgentIds, setSelectedAgentIds] = useState<Set<string>>(
    () => new Set(agents.map((a) => a.id))
  );
  const [overwriteConflicts, setOverwriteConflicts] = useState(false);
  const [progress, setProgress] = useState<{ processed: number; total: number } | null>(null);
  const [result, setResult] = useState<DistributionSummary | null>(null);
  const [error, setError] = useState('');

  const { items: issueItems, ...pagination } = usePagination(result?.issues ?? []);

  const targetAgents = useMemo(
    () => agents.filter((a) => selectedAgentIds.has(a.id)),
    [agents, selectedAgentIds]
  );

  const toggleAgent = (id: string) => {
    setSelectedAgentIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  async function distribute() {
    if (progress || targetAgents.length === 0 || mcps.length === 0) return;
    setError('');
    const total = mcps.length * targetAgents.length;
    setProgress({ processed: 0, total });

    let processed = 0;
    let linked = 0;
    let alreadyLinked = 0;
    const issues: DistributionIssue[] = [];

    try {
      for (const agent of targetAgents) {
        for (const mcp of mcps) {
          const existing = mcp.bindings.find((b) => b.agentId === agent.id);
          if (existing && existing.status === 'active') {
            alreadyLinked++;
            processed++;
            setProgress({ processed, total });
            continue;
          }
          try {
            const receipt = await api.toggleMcpBinding({
              assetId: mcp.id,
              agentId: agent.id,
              enabled: true,
              conflictStrategy: overwriteConflicts ? 'backup_replace' : 'abort',
            });
            if (receipt.ok) {
              linked++;
            } else {
              issues.push({
                key: `${mcp.id}:${agent.id}`,
                title: `${mcp.displayName} (${mcp.slug}) → ${agent.name}`,
                reason: receipt.conflict?.reason || '目标配置中存在同名条目冲突，已保留原配置',
              });
            }
          } catch (cause) {
            issues.push({
              key: `${mcp.id}:${agent.id}`,
              title: `${mcp.displayName} (${mcp.slug}) → ${agent.name}`,
              reason: (cause as Error).message,
            });
          }
          processed++;
          setProgress({ processed, total });
        }
      }

      setResult({ linked, alreadyLinked, issues });
    } finally {
      setProgress(null);
    }

    try {
      await onComplete();
    } catch {
      setError('分发已完成，但列表刷新失败，请重新打开 MCP 页面查看最新状态');
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4">
      <section
        role="dialog"
        aria-modal="true"
        aria-label="批量分发 MCP 服务"
        className="max-h-[90vh] w-full max-w-xl space-y-4 overflow-auto rounded-2xl border border-slate-700 bg-slate-900 p-5"
      >
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-base font-semibold flex items-center gap-2">
            <Link2 className="w-4 h-4 text-emerald-400" />
            {result ? 'MCP 批量分发结果' : '批量分发 MCP 服务到 Agent'}
          </h2>
          <button
            type="button"
            disabled={!!progress}
            onClick={onClose}
            className="text-slate-400 hover:text-slate-200 disabled:opacity-40"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {result ? (
          <div className="space-y-3">
            <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-xs text-emerald-200 flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
              <span>
                新同步写入 <strong>{result.linked}</strong> 项 · 原本已启用{' '}
                <strong>{result.alreadyLinked}</strong> 项 · 冲突/失败{' '}
                <strong>{result.issues.length}</strong> 项
              </span>
            </div>
            {issueItems.length > 0 && (
              <>
                <ul className="max-h-56 space-y-2 overflow-auto">
                  {issueItems.map((item) => (
                    <li
                      key={item.key}
                      className="break-words rounded-lg bg-slate-950 border border-slate-800 p-2.5 text-xs"
                    >
                      <strong className="block text-slate-200">{item.title}</strong>
                      <span className="text-amber-300/90 mt-0.5 block">{item.reason}</span>
                    </li>
                  ))}
                </ul>
                <Pagination label="分发异常分页" {...pagination} />
              </>
            )}
          </div>
        ) : (
          <div className="space-y-4">
            <p className="text-xs text-slate-300 leading-relaxed">
              已选 <strong>{mcps.length}</strong> 个 MCP 服务。勾选下方目标 Agent 后，AgentHub 会自动按各自配置格式（JSON / JSONC / TOML / YAML）无损写入并自动备份原文件，供它们直接调用。
            </p>

            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs text-slate-400">
                <span>选择目标 Agent（可多选）</span>
                <button
                  type="button"
                  disabled={!!progress}
                  onClick={() =>
                    setSelectedAgentIds(
                      selectedAgentIds.size === agents.length
                        ? new Set()
                        : new Set(agents.map((a) => a.id))
                    )
                  }
                  className="text-emerald-400 hover:text-emerald-300 disabled:opacity-40"
                >
                  {selectedAgentIds.size === agents.length ? '取消全选' : '全选全部 Agent'}
                </button>
              </div>
              <div className="space-y-1.5 max-h-56 overflow-y-auto">
                {agents.map((agent) => {
                  const checked = selectedAgentIds.has(agent.id);
                  return (
                    <label
                      key={agent.id}
                      className={`flex items-start gap-2.5 p-2.5 rounded-xl border text-xs cursor-pointer transition ${
                        checked
                          ? 'bg-emerald-500/10 border-emerald-500/40 text-slate-100'
                          : 'bg-slate-950 border-slate-800 text-slate-400 hover:border-slate-700'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={!!progress}
                        onChange={() => toggleAgent(agent.id)}
                        className="mt-0.5 accent-emerald-500"
                      />
                      <div className="min-w-0">
                        <div className="font-medium text-slate-200">{agent.name}</div>
                        {agent.effectiveMcpPath && (
                          <div className="text-[11px] font-mono text-slate-500 break-all mt-0.5">
                            {agent.effectiveMcpPath}
                          </div>
                        )}
                      </div>
                    </label>
                  );
                })}
              </div>
            </div>

            <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={overwriteConflicts}
                disabled={!!progress}
                onChange={(e) => setOverwriteConflicts(e.target.checked)}
                className="accent-amber-500"
              />
              目标 Agent 已有同名 MCP 条目时自动备份并覆盖（不勾选则跳过并保留原配置）
            </label>

            {progress && (
              <div className="space-y-1.5 text-xs text-slate-300" role="status">
                <div className="flex items-center gap-1.5">
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-400" />
                  正在同步配置 {progress.processed} / {progress.total} 项...
                </div>
                <progress
                  className="w-full accent-emerald-500"
                  value={progress.processed}
                  max={progress.total}
                />
              </div>
            )}
          </div>
        )}

        {error && (
          <p role="alert" className="text-xs text-rose-400">
            {error}
          </p>
        )}

        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            disabled={!!progress}
            onClick={onClose}
            className="rounded-xl bg-slate-800 hover:bg-slate-700 px-3.5 py-2 text-xs text-slate-200 disabled:opacity-40"
          >
            {result ? '关闭' : '取消'}
          </button>
          {!result && (
            <button
              type="button"
              disabled={!!progress || targetAgents.length === 0 || mcps.length === 0}
              onClick={() => void distribute()}
              className="rounded-xl bg-emerald-600 hover:bg-emerald-500 px-4 py-2 text-xs font-medium text-white disabled:opacity-40"
            >
              确认分发（{mcps.length} 个 MCP → {targetAgents.length} 个 Agent）
            </button>
          )}
        </div>
      </section>
    </div>
  );
}
