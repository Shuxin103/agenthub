import React, { useState } from 'react';
import type { AgentStatusDto, SkillDistributionProgress, SkillDistributionResult } from '../../shared/types';
import { api } from '../api';
import { Pagination, usePagination } from './Pagination';

interface Props {
  agents: AgentStatusDto[];
  skillIds: string[];
  initialMode?: 'bind' | 'unbind';
  onClose: () => void;
  onComplete: () => Promise<unknown>;
}

export function SkillDistributionDialog({ agents, skillIds, initialMode = 'bind', onClose, onComplete }: Props) {
  const [mode, setMode] = useState<'bind' | 'unbind'>(initialMode);
  const [agentId, setAgentId] = useState(initialMode === 'unbind' ? '__all__' : (agents[0]?.id ?? ''));
  const [progress, setProgress] = useState<SkillDistributionProgress | null>(null);
  const [result, setResult] = useState<SkillDistributionResult | null>(null);
  const [error, setError] = useState('');
  const isUnbind = mode === 'unbind';
  const agent = agents.find((item) => item.id === agentId);
  const { items, resetPage: _resetPage, ...pagination } = usePagination(result?.issues ?? []);

  async function runAction() {
    if ((!agent && !(isUnbind && agentId === '__all__')) || progress) return;
    const operationId = crypto.randomUUID();
    setError('');
    setProgress({ operationId, processed: 0, total: skillIds.length });
    const stopListening = api.onSkillDistributionProgress((update) => {
      if (update.operationId === operationId) setProgress(update);
    });
    try {
      setResult(await api.distributeSkills({ operationId, agentId, skillIds, mode }));
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      stopListening();
      setProgress(null);
    }
    try {
      await onComplete();
    } catch {
      setError((message) => message || '操作结果已保留，列表刷新失败，请重新打开 Skills 中心');
    }
  }

  const targetLabel = isUnbind && agentId === '__all__' ? '全部受管 Agent' : (agent?.name ?? '目标 Agent');

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
      <section role="dialog" aria-modal="true" aria-label={isUnbind ? '批量解绑 Skills' : '批量分发 Skills'}
        className="max-h-[90vh] w-full max-w-xl space-y-4 overflow-auto rounded-2xl border border-slate-700 bg-slate-900 p-5">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-base font-semibold">
            {result
              ? (isUnbind ? 'Skills 批量解绑结果' : 'Skills 分发结果')
              : (isUnbind ? '批量从 Agent 解绑 Skills' : '批量分发 Skills')}
          </h2>
          {!result && !progress && (
            <div className="flex items-center gap-1 rounded-lg bg-slate-950 p-1 border border-slate-800 text-[11px]">
              <button
                type="button"
                onClick={() => { setMode('bind'); if (agentId === '__all__') setAgentId(agents[0]?.id ?? ''); }}
                className={`px-2 py-1 rounded-md transition ${!isUnbind ? 'bg-indigo-600 text-white font-medium' : 'text-slate-400 hover:text-slate-200'}`}
              >
                挂载分发
              </button>
              <button
                type="button"
                onClick={() => { setMode('unbind'); }}
                className={`px-2 py-1 rounded-md transition ${isUnbind ? 'bg-amber-600 text-white font-medium' : 'text-slate-400 hover:text-slate-200'}`}
              >
                解绑移除软链
              </button>
            </div>
          )}
        </div>
        {result ? (
          <>
            <p className="text-sm text-slate-300">
              {isUnbind
                ? `${targetLabel} · 已解绑 ${result.linked} 项 · 原本未挂载 ${result.alreadyLinked} 项 · 异常 ${result.issues.length} 项`
                : `${targetLabel} · 新挂载 ${result.linked} 项 · 已挂载 ${result.alreadyLinked} 项 · 需处理 ${result.issues.length} 项`}
            </p>
            {result.stopped && <p role="alert" className="text-sm text-amber-400">
              操作已停止，剩余 {result.total - result.linked - result.alreadyLinked - result.issues.length} 项未完成。{result.stopped}
            </p>}
            {items.length > 0 && (
              <>
                <ul className="max-h-52 space-y-2 overflow-auto">
                  {items.map((item) => <li key={item.assetId} className="break-words rounded-lg bg-slate-800 p-2.5 text-xs">
                    <strong className="block text-slate-200">{item.name}</strong>
                    <span className="text-slate-400">{item.reason}</span>
                  </li>)}
                </ul>
                <Pagination label="操作结果分页" {...pagination} />
              </>
            )}
          </>
        ) : (
          <>
            <p className="text-sm text-slate-300">
              {isUnbind
                ? `已选 ${skillIds.length} 项。仅移除所选 Agent 目录下的受管软链接，中央托管库（~/.agenthub/store/skills/）中的实体文件会完整保留，随时可重新挂载。`
                : `已选 ${skillIds.length} 项。已有同名文件会保留。`}
            </p>
            <label className="block space-y-2 text-xs text-slate-300">
              目标 Agent
              <select value={agentId} onChange={(event) => setAgentId(event.target.value)} disabled={!!progress}
                className="block w-full rounded-lg border border-slate-700 bg-slate-950 p-2.5 text-sm">
                {isUnbind && (
                  <option value="__all__">全部受管 Agent（彻底隔离，不删除托管库）</option>
                )}
                {agents.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            </label>
            {agent && <p className="break-all text-xs text-slate-400">{agent.effectiveSkillsPath}</p>}
            {progress && (
              <div className="space-y-1 text-xs text-slate-300" role="status">
                <div>{isUnbind ? '正在解绑' : '正在分发'} {progress.processed} / {progress.total} 项</div>
                <progress className="w-full accent-indigo-500" value={progress.processed} max={progress.total} />
              </div>
            )}
          </>
        )}
        {error && <p role="alert" className="text-sm text-rose-400">{error}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" disabled={!!progress} onClick={onClose}
            className="rounded-lg bg-slate-800 px-3 py-2 text-xs disabled:opacity-40">{result ? '关闭' : '取消'}</button>
          {!result && (
            <button
              type="button"
              disabled={!!progress || (!agent && !(isUnbind && agentId === '__all__'))}
              onClick={() => void runAction()}
              className={`rounded-lg px-3 py-2 text-xs text-white disabled:opacity-40 ${
                isUnbind ? 'bg-amber-600 hover:bg-amber-500' : 'bg-indigo-600 hover:bg-indigo-500'
              }`}
            >
              {isUnbind ? '确认解绑' : '确认分发'}
            </button>
          )}
        </div>
      </section>
    </div>
  );
}
