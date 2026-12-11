import React, { useState } from 'react';
import { ArrowUpCircle } from 'lucide-react';
import type { BatchUpgradeItemResult, BatchUpgradeProgress, BatchUpgradeRequest, BatchUpgradeTarget } from '../../shared/types';
import { api } from '../api';
import { Pagination, usePagination } from './Pagination';

const statusLabel = { updated: '已更新', skipped: '已跳过', failed: '更新失败' } as const;

interface Props {
  kind: BatchUpgradeRequest['kind'];
  targets: BatchUpgradeTarget[];
  disabled?: boolean;
  onComplete: () => Promise<unknown>;
}

export function BatchUpgradeAction({ kind, targets, disabled, onComplete }: Props) {
  const [open, setOpen] = useState(false);
  const [progress, setProgress] = useState<BatchUpgradeProgress | null>(null);
  const [results, setResults] = useState<BatchUpgradeItemResult[]>([]);
  const [error, setError] = useState('');
  const { items, resetPage, ...pagination } = usePagination(results);
  const title = kind === 'skill' ? 'Skills 批量更新' : 'MCP 批量更新';

  async function start() {
    if (progress || disabled || !targets.length) return;
    const operationId = crypto.randomUUID();
    const request = { operationId, kind, targets };
    setOpen(true);
    setResults([]);
    setError('');
    resetPage();
    setProgress({ operationId, processed: 0, total: targets.length, name: '' });
    const unsubscribe = api.onBatchUpgradeProgress((next) => {
      if (next.operationId === operationId) setProgress(next);
    });
    try {
      setResults(await api.upgradeBatch(request));
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      unsubscribe();
      setProgress(null);
    }
    try {
      await onComplete();
    } catch {
      setError((message) => message || '更新结果已保留，当前列表刷新失败');
    }
  }

  return (
    <>
      <button type="button" disabled={disabled || !targets.length || !!progress} onClick={() => void start()}
        title={targets.length ? '更新检查发现的全部可用项' : '检测到可用更新后启用'}
        className="flex items-center gap-1.5 rounded-xl border border-amber-500/35 bg-amber-500/15 px-3.5 py-2 text-xs font-medium text-amber-300 hover:bg-amber-500/25 disabled:opacity-50">
        <ArrowUpCircle aria-hidden="true" className="size-3.5" />
        一键更新全部{targets.length > 0 ? ` (${targets.length})` : ''}
      </button>

      {open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <section role="dialog" aria-modal="true" aria-label={title}
            className="max-h-[90vh] w-full max-w-xl space-y-4 overflow-auto rounded-2xl border border-slate-700 bg-slate-900 p-5">
            <h2 className="text-base font-semibold">{title}</h2>
            {progress && (
              <div role="status" className="space-y-2 text-sm text-slate-300">
                <p>已处理 {progress.processed} / {progress.total} 项</p>
                {progress.name && <p className="truncate text-xs text-slate-400">正在更新 {progress.name}</p>}
                <progress aria-label="批量更新进度" className="w-full accent-indigo-500" value={progress.processed} max={progress.total} />
              </div>
            )}
            {!progress && results.length > 0 && (
              <>
                <p role="status" className="text-sm text-slate-300">
                  已更新 {results.filter((item) => item.status === 'updated').length} 项 ·
                  {' '}已跳过 {results.filter((item) => item.status === 'skipped').length} 项 ·
                  {' '}失败 {results.filter((item) => item.status === 'failed').length} 项
                </p>
                <ul className="max-h-64 space-y-2 overflow-auto">
                  {items.map((item) => <li key={item.assetId} className="break-words rounded-lg bg-slate-800 p-2.5 text-xs">
                    <strong className="block text-slate-200">{item.name} · {statusLabel[item.status]}{item.version ? ` · ${item.version}` : ''}</strong>
                    {item.message && <span className="text-slate-400">{item.message}</span>}
                  </li>)}
                </ul>
                <Pagination label="更新结果分页" {...pagination} />
              </>
            )}
            {error && <p role="alert" className="text-sm text-rose-400">{error}</p>}
            <div className="flex justify-end">
              <button type="button" disabled={!!progress} onClick={() => setOpen(false)}
                className="rounded-lg bg-slate-800 px-3 py-2 text-xs disabled:opacity-40">关闭</button>
            </div>
          </section>
        </div>
      )}
    </>
  );
}
