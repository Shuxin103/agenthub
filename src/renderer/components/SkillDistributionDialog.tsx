import React, { useState } from 'react';
import type { AgentStatusDto, SkillDistributionProgress, SkillDistributionResult } from '../../shared/types';
import { api } from '../api';
import { Pagination, usePagination } from './Pagination';

interface Props {
  agents: AgentStatusDto[];
  skillIds: string[];
  onClose: () => void;
  onComplete: () => Promise<unknown>;
}

export function SkillDistributionDialog({ agents, skillIds, onClose, onComplete }: Props) {
  const [agentId, setAgentId] = useState(agents[0]?.id ?? '');
  const [progress, setProgress] = useState<SkillDistributionProgress | null>(null);
  const [result, setResult] = useState<SkillDistributionResult | null>(null);
  const [error, setError] = useState('');
  const agent = agents.find((item) => item.id === agentId);
  const { items, resetPage: _resetPage, ...pagination } = usePagination(result?.issues ?? []);

  async function distribute() {
    if (!agent || progress) return;
    const operationId = crypto.randomUUID();
    setError('');
    setProgress({ operationId, processed: 0, total: skillIds.length });
    const stopListening = api.onSkillDistributionProgress((update) => {
      if (update.operationId === operationId) setProgress(update);
    });
    try {
      setResult(await api.distributeSkills({ operationId, agentId, skillIds }));
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      stopListening();
      setProgress(null);
    }
    try {
      await onComplete();
    } catch {
      setError((message) => message || '分发结果已保留，列表刷新失败，请重新打开 Skills 中心');
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
      <section role="dialog" aria-modal="true" aria-label="批量分发 Skills"
        className="max-h-[90vh] w-full max-w-xl space-y-4 overflow-auto rounded-2xl border border-slate-700 bg-slate-900 p-5">
        <h2 className="text-base font-semibold">{result ? 'Skills 分发结果' : '批量分发 Skills'}</h2>
        {result ? (
          <>
            <p className="text-sm text-slate-300">
              {agent?.name ?? '目标 Agent'} · 新挂载 {result.linked} 项 · 已挂载 {result.alreadyLinked} 项 · 需处理 {result.issues.length} 项
            </p>
            {result.stopped && <p role="alert" className="text-sm text-amber-400">
              分发已停止，剩余 {result.total - result.linked - result.alreadyLinked - result.issues.length} 项未完成。{result.stopped}
            </p>}
            {items.length > 0 && (
              <>
                <ul className="max-h-52 space-y-2 overflow-auto">
                  {items.map((item) => <li key={item.assetId} className="break-words rounded-lg bg-slate-800 p-2.5 text-xs">
                    <strong className="block text-slate-200">{item.name}</strong>
                    <span className="text-slate-400">{item.reason}</span>
                  </li>)}
                </ul>
                <Pagination label="分发结果分页" {...pagination} />
              </>
            )}
          </>
        ) : (
          <>
            <p className="text-sm text-slate-300">已选 {skillIds.length} 项。已有同名文件会保留。</p>
            <label className="block space-y-2 text-xs text-slate-300">
              目标 Agent
              <select value={agentId} onChange={(event) => setAgentId(event.target.value)} disabled={!!progress}
                className="block w-full rounded-lg border border-slate-700 bg-slate-950 p-2.5 text-sm">
                {agents.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            </label>
            {agent && <p className="break-all text-xs text-slate-400">{agent.effectiveSkillsPath}</p>}
            {progress && (
              <div className="space-y-1 text-xs text-slate-300" role="status">
                <div>正在分发 {progress.processed} / {progress.total} 项</div>
                <progress className="w-full accent-indigo-500" value={progress.processed} max={progress.total} />
              </div>
            )}
          </>
        )}
        {error && <p role="alert" className="text-sm text-rose-400">{error}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" disabled={!!progress} onClick={onClose}
            className="rounded-lg bg-slate-800 px-3 py-2 text-xs disabled:opacity-40">{result ? '关闭' : '取消'}</button>
          {!result && <button type="button" disabled={!!progress || !agent} onClick={() => void distribute()}
            className="rounded-lg bg-indigo-600 px-3 py-2 text-xs text-white disabled:opacity-40">确认分发</button>}
        </div>
      </section>
    </div>
  );
}
