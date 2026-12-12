import React, { useEffect, useState } from 'react';
import { FileText, Folder, FolderOpen, GitBranch } from 'lucide-react';
import type {
  ProjectApplyChoice, ProjectChangeDto, ProjectEditorDto, ProjectFileDto,
  ProjectLinkDto, ProjectPreviewDto, ProjectSource, ProjectWorkspaceDto,
} from '../../shared/types';
import { api } from '../api';
import { useHubStore } from '../store';

const button = 'rounded-lg bg-slate-800 px-3 py-2 text-xs hover:bg-slate-700 disabled:opacity-40';
const primary = 'rounded-lg bg-indigo-600 px-3 py-2 text-xs text-white hover:bg-indigo-500 disabled:opacity-40';
const input = 'w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-2 text-xs';
const statusLabel: Record<ProjectChangeDto['status'], string> = {
  added: '新增', updated: '有更新', removed: '上游已删除', conflict: '本地有修改',
};

type SourceFields = { type: ProjectSource['type']; url: string; ref: string; subpath: string };
const emptySource: SourceFields = { type: 'git', url: '', ref: '', subpath: '' };

export function ProjectsPage() {
  const { pushToast, askConfirm } = useHubStore();
  const [projects, setProjects] = useState<ProjectWorkspaceDto[]>([]);
  const [workspace, setWorkspace] = useState<ProjectWorkspaceDto | null>(null);
  const [files, setFiles] = useState<ProjectFileDto[]>([]);
  const [directory, setDirectory] = useState<string | null>(null);
  const [contents, setContents] = useState<ProjectFileDto[]>([]);
  const [selection, setSelection] = useState<ProjectFileDto | null>(null);
  const [moveTarget, setMoveTarget] = useState<{ id: string; path: string } | null>(null);
  const [links, setLinks] = useState<ProjectLinkDto[]>([]);
  const [source, setSource] = useState<SourceFields>(emptySource);
  const [location, setLocation] = useState('');
  const [filter, setFilter] = useState('');
  const [editor, setEditor] = useState<(ProjectEditorDto & { path: string; draft: string }) | null>(null);
  const [preview, setPreview] = useState<ProjectPreviewDto | null>(null);
  const [review, setReview] = useState<ProjectChangeDto | null>(null);
  const [choices, setChoices] = useState<Record<string, ProjectApplyChoice>>({});
  const [busy, setBusy] = useState('');
  const [issues, setIssues] = useState<Array<{ path: string; reason: string }>>([]);

  async function run(label: string, operation: () => Promise<void>) {
    setBusy(label);
    try {
      await operation();
    } catch (error) {
      pushToast('error', (error as Error).message);
    } finally {
      setBusy('');
    }
  }

  async function browse(id: string, name: string | null) {
    setContents(name === null ? [] : await api.projectsBrowse(id, name));
    setDirectory(name);
    setLocation(name ? name + '/' : '');
    setSelection(name ? { path: name, kind: 'directory' } : null);
    setEditor(null);
    setMoveTarget(null);
    setFilter('');
  }

  async function refresh(id: string, folder: string | null = null) {
    const [nextFiles, nextLinks] = await Promise.all([api.projectsFiles(id), api.projectsLinks(id)]);
    setFiles(nextFiles);
    setLinks(nextLinks);
    if (folder !== null) setContents(await api.projectsBrowse(id, folder));
  }

  async function openWorkspace(next: ProjectWorkspaceDto) {
    await refresh(next.id);
    setWorkspace(next);
    await browse(next.id, null);
    setSource({ type: next.source?.type ?? 'git', url: next.source?.url ?? '',
      ref: next.source?.ref ?? '', subpath: next.source?.subpath ?? '' });
    setPreview(null);
    setIssues([]);
  }

  useEffect(() => {
    void run('正在读取项目…', async () => {
      const saved = await api.projectsList();
      setProjects(saved);
      if (saved[0]) await openWorkspace(saved[0]);
    });
  }, []);

  async function leaveEditor() {
    if (!editor || editor.draft === editor.content) return true;
    return askConfirm({
      title: '放弃未保存的编辑',
      message: '当前文件有尚未保存的修改，继续将丢失这些修改，确定放弃？',
      confirmLabel: '放弃修改',
      tone: 'danger',
    });
  }

  async function openEntry(id: string, entry: ProjectFileDto) {
    if (!(await leaveEditor())) return;
    if (entry.kind === 'directory') {
      void run('正在读取目录…', () => browse(id, entry.path));
      return;
    }
    setSelection(entry);
    setMoveTarget(null);
    setEditor(null);
    if (entry.kind === 'symlink') return;
    void run('正在打开文件…', async () => {
      const loaded = await api.projectsOpen(id, entry.path);
      setEditor({ ...loaded, path: entry.path, draft: loaded.content });
    });
  }

  async function deleteSelected() {
    if (!workspace || !selection || !(await leaveEditor())) return;
    const confirmed = await askConfirm({
      title: '删除项目文件',
      message: `删除「${selection.path}」？AgentHub 会先保存可恢复的快照。`,
      confirmLabel: '确认删除',
      tone: 'danger',
    });
    if (!confirmed) return;
    void run('正在备份并删除…', async () => {
      await api.projectsRemove(workspace.id, selection.path);
      const parent = directory === selection.path ? directory.split('/').slice(0, -1).join('/') : directory;
      await browse(workspace.id, parent);
      await refresh(workspace.id);
      pushToast('success', '已删除。原文件可在自动备份快照中找到');
    });
  }

  const skillUpdates = new Map<string, ProjectChangeDto[]>();
  for (const change of preview?.changes ?? []) {
    const group = /^((?:(?:[.]agents|[.]claude|[.]codex)\/)?skills\/[^/]+)\//.exec(change.path)?.[1];
    if (!group || change.status === 'conflict' || change.status === 'removed') continue;
    const items = skillUpdates.get(group) ?? [];
    items.push(change);
    skillUpdates.set(group, items);
  }

  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-semibold">项目工作区</h1>
        <button className={primary} disabled={!!busy} onClick={async () => {
          if (await leaveEditor()) void run('正在导入项目…', async () => {
            const selected = await api.projectsAdd();
            if (!selected) return;
            setProjects(await api.projectsList());
            await openWorkspace(selected);
          });
        }}><FolderOpen className="mr-1 inline h-4 w-4" />导入项目目录</button>
      </header>
      {busy && <p role="status" className="text-xs text-indigo-300">{busy}</p>}
      {!workspace ? (
        <p className="rounded-xl border border-slate-800 p-6 text-sm text-slate-400">
          选择一个项目目录，编辑其中的 Skills、AGENTS.md、CLAUDE.md 和文档。
        </p>
      ) : (
        <fieldset disabled={!!busy} className="space-y-4">
          <div className="flex flex-wrap gap-3">
            <select aria-label="项目" className={input + ' max-w-sm'} value={workspace.id} onChange={async (event) => {
              const selected = projects.find((project) => project.id === event.target.value);
              if (selected && (await leaveEditor())) void run('正在切换项目…', () => openWorkspace(selected));
            }}>
              {projects.map((project) => <option key={project.id} value={project.id}>{project.name} · {project.root}</option>)}
            </select>
            <button className={button} onClick={() => run('正在扫描项目…', () => refresh(workspace.id))}>刷新文件</button>
            <button className={button} onClick={() => api.openPath(workspace.root)}>打开目录</button>
            <button className={button} disabled={!workspace.source} onClick={() => run('正在检查 Git 上游…', async () => {
              const next = await api.projectsPreview(workspace.id);
              setIssues([]);
              setPreview(next);
              setChoices({});
              setReview(null);
            })}><GitBranch className="mr-1 inline h-4 w-4" />检查项目更新</button>
          </div>

          <details className="rounded-lg border border-slate-800 bg-slate-900/70 p-3 text-xs">
            <summary className="cursor-pointer">项目 Git 上游</summary>
            <form className="mt-3 grid grid-cols-[100px_1fr] gap-2" onSubmit={(event) => {
              event.preventDefault();
              void run('正在保存上游…', async () => {
                const next = await api.projectsSetSource(workspace.id, source.url.trim() ? source : undefined);
                setWorkspace(next);
    await browse(next.id, null);
                setProjects(await api.projectsList());
                pushToast('success', next.source ? '项目上游已保存' : '项目上游已清除');
              });
            }}>
              <select aria-label="项目上游类型" className={input} value={source.type}
                onChange={(e) => setSource({ ...source, type: e.target.value as ProjectSource['type'] })}>
                <option value="git">Git</option><option value="github">GitHub</option>
              </select>
              <input aria-label="项目 Git 仓库" className={input} placeholder="仓库地址，留空清除关联" value={source.url}
                onChange={(e) => setSource({ ...source, url: e.target.value })} />
              <input aria-label="项目分支" className={input} placeholder="分支（可选）" value={source.ref}
                onChange={(e) => setSource({ ...source, ref: e.target.value })} />
              <input aria-label="项目仓库子目录" className={input} placeholder="仓库子目录（可选）" value={source.subpath}
                onChange={(e) => setSource({ ...source, subpath: e.target.value })} />
              <button className={button}>保存上游</button>
            </form>
          </details>

          <div className="flex flex-wrap gap-2">
            <input aria-label="项目相对路径" className={input + ' max-w-xs'} value={location} placeholder="如 docs/设计/接口.md"
              onChange={(e) => setLocation(e.target.value)} />
            {(['加入已有路径', '新建目录', '新建文件'] as const).map((action) => (
              <button key={action} className={button} disabled={!location.trim()} onClick={() => run('正在处理项目路径…', async () => {
                if (action === '加入已有路径') await api.projectsTrack(workspace.id, location);
                else await api.projectsCreate(workspace.id, location, action === '新建目录');
                await refresh(workspace.id, directory);
                setLocation(directory ? directory + '/' : '');
              })}>{action}</button>
            ))}
          </div>

          <div className="grid gap-4 lg:grid-cols-[minmax(240px,1fr)_minmax(380px,2fr)]">
            <section className="space-y-2 rounded-xl border border-slate-800 p-3">
              <div className="flex flex-wrap gap-2">
                <button className={button} onClick={async () => {
                  if (await leaveEditor()) void run('正在读取项目…', () => browse(workspace.id, null));
                }}>托管文件</button>
                <button className={button} onClick={async () => {
                  if (await leaveEditor()) void run('正在读取目录…', () => browse(workspace.id, ''));
                }}>浏览项目目录</button>
                {!!directory && (
                  <button className={button} onClick={async () => {
                    if (await leaveEditor()) void run('正在读取目录…', () => browse(workspace.id, directory.split('/').slice(0, -1).join('/')));
                  }}>上一级</button>
                )}
              </div>
              {directory !== null && <div className="break-all font-mono text-xs text-slate-400">/{directory}</div>}
              <input aria-label="搜索项目文件" placeholder="搜索项目文件" className={input} value={filter}
                onChange={(e) => setFilter(e.target.value)} />
              <div className="max-h-[46vh] space-y-1 overflow-auto">
                {(directory === null ? files : contents).filter((file) => file.path.toLowerCase().includes(filter.trim().toLowerCase())).map((file) => (
                  <button key={file.path} className={`flex w-full items-center gap-1.5 rounded px-2 py-1 text-left text-xs
                    ${selection?.path === file.path ? 'bg-indigo-500/20 text-indigo-300' : 'text-slate-300 hover:bg-slate-800'}`}
                    title={file.path} onClick={() => void openEntry(workspace.id, file)}>
                    {file.kind === 'directory' ? <Folder size={13} /> : <FileText size={13} />}
                    <span className="min-w-0 truncate">{directory === null ? file.path : file.path.split('/').at(-1)}</span>
                    {file.kind === 'symlink' && <span className="shrink-0 text-slate-400">软链接</span>}
                  </button>
                ))}
              </div>
              {!(directory === null ? files : contents).length && <p className="text-xs text-slate-400">目录为空。</p>}
            </section>

            <section className="space-y-3 rounded-xl border border-slate-800 p-3">
              {selection && (
                <div className="space-y-2">
                  <div className="break-all text-sm font-medium">{selection.path}</div>
                  <div className="flex flex-wrap gap-2">
                    <button className={button} onClick={() => run('正在定位…', () => api.projectsReveal(workspace.id, selection.path))}>
                      在文件管理器中定位
                    </button>
                    {selection.kind === 'directory' && projects.some((project) => project.id !== workspace.id) && (
                      <button className={button} onClick={() => setMoveTarget({
                        id: projects.find((project) => project.id !== workspace.id)!.id, path: selection.path,
                      })}>移动到其他项目</button>
                    )}
                    {selection.kind !== 'symlink' && (
                      <button className={button + ' text-rose-400'} onClick={() => void deleteSelected()}>删除</button>
                    )}
                  </div>
                  {moveTarget && (
                    <div className="space-y-2 rounded-lg border border-slate-700 p-3">
                      <select aria-label="目标项目" className={input} value={moveTarget.id}
                        onChange={(event) => setMoveTarget({ ...moveTarget, id: event.target.value })}>
                        {projects.filter((project) => project.id !== workspace.id).map((project) => (
                          <option key={project.id} value={project.id}>{project.name} · {project.root}</option>
                        ))}
                      </select>
                      <input aria-label="目标项目内路径" className={input} value={moveTarget.path}
                        onChange={(event) => setMoveTarget({ ...moveTarget, path: event.target.value })} />
                      <div className="flex gap-2">
                        <button className={button} onClick={() => setMoveTarget(null)}>取消</button>
                        <button className={primary} disabled={!moveTarget.path.trim()} onClick={() => {
                          void run('正在移动整个目录…', async () => {
                            await api.projectsMove(workspace.id, selection.path, moveTarget.id, moveTarget.path.trim());
                            const target = projects.find((project) => project.id === moveTarget.id)!;
                            await openWorkspace(target);
                            await browse(target.id, moveTarget.path.trim());
                            pushToast('success', '已移动目录及其全部内容');
                          });
                        }}>确认移动目录</button>
                      </div>
                    </div>
                  )}
                </div>
              )}
              {editor ? (
                <>
                  <textarea aria-label={editor.readOnly ? "预览项目文件" : "编辑项目文件"} readOnly={editor.readOnly} spellCheck={false} className={input + ' min-h-[37vh] resize-y font-mono'}
                    value={editor.draft} onChange={(e) => setEditor({ ...editor, draft: e.target.value })} />
                  <div className="flex flex-wrap gap-2">
                    {!editor.readOnly && <button className={primary} disabled={editor.draft === editor.content} onClick={() => run('正在保存…', async () => {
                      const saved = await api.projectsWrite(workspace.id, editor.path, editor.draft, editor.revision);
                      setEditor({ ...saved, path: editor.path, draft: saved.content });
                    })}>保存文件</button>}
                    {/(?:^|\/)(?:SKILL|AGENTS(?:\.override)?|CLAUDE)\.md$/.test(editor.path) && (
                      <>
                        <button className={button} onClick={() => run('正在创建项目挂载…', async () => {
                          await api.projectsLink(workspace.id, editor.path, 'codex');
                          await refresh(workspace.id, directory);
                          pushToast('success', 'Codex 项目路径已配置');
                        })}>共享给 Codex</button>
                        <button className={button} onClick={() => run('正在创建项目挂载…', async () => {
                          await api.projectsLink(workspace.id, editor.path, 'claude-code');
                          await refresh(workspace.id, directory);
                          pushToast('success', 'Claude Code 项目路径已配置');
                        })}>共享给 Claude Code</button>
                      </>
                    )}
                  </div>
                </>
              ) : !selection && <p className="p-6 text-sm text-slate-400">选择文件查看内容，或打开目录管理其中的文件。</p>}
              {!!links.length && <ul className="space-y-2 border-t border-slate-800 pt-2 text-xs">
                {links.map((link) => (
                  <li key={link.target} className="flex items-center justify-between gap-2">
                    <span className="break-all">{link.target} → {link.source}</span>
                    <button className={button} onClick={() => run('正在恢复项目路径…', async () => {
                      await api.projectsUnlink(workspace.id, link.target);
                      await refresh(workspace.id);
                      pushToast('success', '已解除共享并恢复原路径状态');
                    })}>解除共享</button>
                  </li>
                ))}
              </ul>}
            </section>
          </div>

          {!!issues.length && <section className="rounded-xl border border-amber-500/30 p-3 text-xs text-amber-300">
            <h2 className="font-medium">以下文件保留原内容</h2>
            <ul className="mt-2 space-y-1">{issues.map((item) => <li key={item.path}>{item.path} · {item.reason}</li>)}</ul>
          </section>}
          {preview && (
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
              <section role="dialog" aria-label="项目更新预览" className="w-full max-w-4xl space-y-3 rounded-xl border border-slate-700 bg-slate-900 p-5">
                <h2 className="font-semibold">项目更新预览 · {preview.version}</h2>
                {!preview.changes.length ? <p className="text-sm text-slate-400">暂无可应用的更新。</p> : (
                  <div className="grid max-h-[58vh] gap-3 md:grid-cols-2">
                    <ul className="space-y-1 overflow-auto text-xs">
                      {[...skillUpdates].filter(([, items]) => items.length > 1).map(([group, items]) => (
                        <li key={group} className="rounded bg-slate-800 p-2">
                          <label className="flex items-center gap-2">
                            <input type="checkbox" checked={items.every((item) => Object.hasOwn(choices, item.path))}
                              onChange={(event) => {
                                const checked = event.target.checked;
                                setChoices((old) => {
                                  const next = { ...old };
                                  for (const item of items) {
                                    if (checked) next[item.path] ??= { path: item.path, action: 'replace' };
                                    else delete next[item.path];
                                  }
                                  return next;
                                });
                              }} />
                            <span className="min-w-0 break-all">勾选 {group} 的可直接更新文件 ({items.length})</span>
                          </label>
                        </li>
                      ))}
                      {preview.changes.map((change) => (
                        <li key={change.path} className="flex items-center gap-2 rounded p-2 hover:bg-slate-800">
                          <input type="checkbox" aria-label={`更新 ${change.path}`} checked={Object.hasOwn(choices, change.path)}
                            onChange={(event) => {
                              const checked = event.target.checked;
                              if (checked && change.status === 'conflict') {
                                void run('正在读取文件差异…', async () => {
                                  setReview({ ...change, ...await api.projectsReview(workspace.id, preview.id, change.path) });
                                });
                                return;
                              }
                              setChoices((old) => {
                                const next = { ...old };
                                if (checked) next[change.path] = { path: change.path, action: 'replace' };
                                else delete next[change.path];
                                return next;
                              });
                            }} />
                          <button className="min-w-0 flex-1 text-left" onClick={() => run('正在读取文件差异…', async () => {
                            setReview({ ...change, ...await api.projectsReview(workspace.id, preview.id, change.path) });
                          })}>
                            <span className="block truncate">{change.path}</span>
                            <span className={change.status === 'conflict' ? 'text-amber-300' : 'text-slate-400'}>{statusLabel[change.status]}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                    <div className="min-w-0 overflow-auto rounded-lg bg-slate-950 p-3 text-xs">
                      {review ? (
                        <div className="space-y-2">
                          <p className="break-all font-medium">{review.path}</p>
                          {review.diff ? <pre className="max-h-64 overflow-auto whitespace-pre-wrap">{review.diff}</pre>
                            : <p className="text-slate-400">此资源以整份文件更新。</p>}
                          <div className="flex flex-wrap gap-2">
                            <button className={button} onClick={() => setChoices({ ...choices,
                              [review.path]: { path: review.path, action: 'replace' },
                            })}>采用上游</button>
                            {review.localText !== undefined && (
                              <button className={button} onClick={() => setChoices({ ...choices,
                                [review.path]: { path: review.path, action: 'merge', content: review.localText },
                              })}>手动合并</button>
                            )}
                            <button className={button} onClick={() => setChoices((previous) => {
                              const next = { ...previous };
                              delete next[review.path];
                              return next;
                            })}>保留本地</button>
                          </div>
                          {choices[review.path]?.action === 'merge' && (
                            <textarea spellCheck={false} aria-label="合并后的内容" className={input + ' min-h-40 font-mono'}
                              value={choices[review.path].content} onChange={(event) => setChoices({ ...choices,
                                [review.path]: { path: review.path, action: 'merge', content: event.target.value },
                              })} />
                          )}
                        </div>
                      ) : <p className="text-slate-400">点击文件查看差异。勾选项才会应用。</p>}
                    </div>
                  </div>
                )}
                <div className="flex justify-end gap-2">
                  <button className={button} onClick={() => setPreview(null)}>关闭</button>
                  <button className={primary} disabled={!Object.keys(choices).length}
                    onClick={async () => {
                      if (!(await leaveEditor())) return;
                      void run('正在应用选中的文件…', async () => {
                        const result = await api.projectsApply(workspace.id, preview.id, Object.values(choices));
                        setIssues(result.issues);
                        setPreview(null);
                        setEditor(null);
                        await refresh(workspace.id);
                        pushToast(result.applied > 0 ? 'success' : 'info', `已更新 ${result.applied} 个文件`);
                      });
                    }}>应用所选更新 ({Object.keys(choices).length})</button>
                </div>
              </section>
            </div>
          )}
        </fieldset>
      )}
    </div>
  );
}
