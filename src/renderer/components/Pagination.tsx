import React, { useState } from 'react';
import { FIRST_PAGE, PAGE_SIZES, pageRange, type PageRequest } from '../../shared/pagination';

export function usePagination<T>(entries: readonly T[]) {
  const [request, setRequest] = useState(FIRST_PAGE);
  const { page, pageSize, start, end } = pageRange(entries.length, request);
  return {
    items: entries.slice(start, end),
    total: entries.length,
    value: { page, pageSize },
    onChange: setRequest,
    resetPage: () => setRequest((current) => current.page === 0 ? current : { ...current, page: 0 }),
  };
}

interface PaginationProps {
  label: string;
  total: number;
  value: PageRequest;
  onChange: (request: PageRequest) => void;
  disabled?: boolean;
}

export function Pagination({ label, total, value, onChange, disabled }: PaginationProps) {
  if (total === 0) return null;
  const { page, pageSize, pages } = pageRange(total, value);
  const button = 'rounded bg-slate-800 px-2.5 py-1.5 disabled:opacity-40';
  return (
    <nav aria-label={label} className="flex w-full flex-wrap items-center justify-center gap-2 pt-2 text-xs text-slate-400">
      <button type="button" className={button} disabled={disabled || page === 0}
        onClick={() => onChange({ page: page - 1, pageSize })}>上一页</button>
      <span aria-live="polite">第 {page + 1} / {pages} 页 · 共 {total} 项</span>
      <button type="button" className={button} disabled={disabled || page + 1 >= pages}
        onClick={() => onChange({ page: page + 1, pageSize })}>下一页</button>
      <label className="flex items-center gap-1.5">
        每页
        <select aria-label="每页条数" className="rounded bg-slate-800 px-2 py-1.5 text-slate-200 disabled:opacity-40"
          disabled={disabled} value={pageSize} onChange={(event) => {
            const size = PAGE_SIZES.find((entry) => entry === Number(event.target.value));
            if (size !== undefined) onChange({ page: 0, pageSize: size });
          }}>
          {PAGE_SIZES.map((size) => <option key={size} value={size}>{size} 条</option>)}
        </select>
      </label>
    </nav>
  );
}
