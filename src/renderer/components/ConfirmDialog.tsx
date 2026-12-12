import React, { useEffect } from 'react';
import { AlertTriangle, HelpCircle, X } from 'lucide-react';
import { useHubStore } from '../store';

export const ConfirmDialog: React.FC = () => {
  const { confirmDialog, resolveConfirm } = useHubStore();

  useEffect(() => {
    if (!confirmDialog) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        resolveConfirm(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [confirmDialog, resolveConfirm]);

  if (!confirmDialog) return null;

  const isDanger = confirmDialog.tone === 'danger';

  return (
    <div
      className="fixed inset-0 z-[70] bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
      onClick={() => resolveConfirm(false)}
    >
      <section
        role="alertdialog"
        aria-modal="true"
        aria-label={confirmDialog.title}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md rounded-2xl bg-slate-900 border border-slate-700/80 shadow-2xl p-5 space-y-4"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <div
              className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 ${
                isDanger
                  ? 'bg-rose-500/15 text-rose-400 border border-rose-500/30'
                  : 'bg-indigo-500/15 text-indigo-400 border border-indigo-500/30'
              }`}
            >
              {isDanger ? <AlertTriangle className="w-4 h-4" /> : <HelpCircle className="w-4 h-4" />}
            </div>
            <div>
              <h2 className="text-sm font-semibold text-slate-100">{confirmDialog.title}</h2>
              <p className="text-xs text-slate-300 mt-1.5 leading-relaxed whitespace-pre-wrap">
                {confirmDialog.message}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => resolveConfirm(false)}
            className="text-slate-400 hover:text-slate-200 p-1 rounded-lg hover:bg-slate-800"
            aria-label="关闭"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={() => resolveConfirm(false)}
            className="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs text-slate-200"
          >
            {confirmDialog.cancelLabel ?? '取消'}
          </button>
          <button
            type="button"
            autoFocus
            onClick={() => resolveConfirm(true)}
            className={`px-4 py-2 rounded-xl text-xs font-medium text-white ${
              isDanger
                ? 'bg-rose-600 hover:bg-rose-500'
                : 'bg-indigo-600 hover:bg-indigo-500'
            }`}
          >
            {confirmDialog.confirmLabel ?? (isDanger ? '确认删除' : '确定')}
          </button>
        </div>
      </section>
    </div>
  );
};
