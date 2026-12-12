import React, { useEffect, useState } from 'react';
import {
  Boxes,
  Cpu,
  FileText,
  FolderTree,
  Settings,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import { api } from './api';
import appIcon from './assets/app-icon.png';
import { ConfirmDialog } from './components/ConfirmDialog';
import { AgentsPage } from './pages/AgentsPage';
import { DoctorPage } from './pages/DoctorPage';
import { McpPage } from './pages/McpPage';
import { ProjectsPage } from './pages/ProjectsPage';
import { ProfileBackup } from './pages/ProfileBackup';
import { OnboardingPage } from './pages/OnboardingPage';
import { RulesPage } from './pages/RulesPage';
import { SettingsPage } from './pages/SettingsPage';
import { SkillsPage } from './pages/SkillsPage';
import { useHubStore, type NavTab } from './store';

export default function App() {
  const [firstRunRestore, setFirstRunRestore] = useState(false);
  const {
    initialized,
    activeTab,
    setActiveTab,
    settings,
    agents,
    skills,
    mcps,
    rules,
    toasts,
    removeToast,
    bootstrap,
    refreshSkills,
    refreshMcps,
    pushToast,
  } = useHubStore();

  useEffect(() => {
    bootstrap();
    const unsub = api.onUpdatesChecked(({ count }) => {
      refreshSkills();
      refreshMcps();
      if (count > 0) {
        pushToast('info', `后台检查发现 ${count} 项可用更新`);
      }
    });
    return unsub;
  }, []);

  if (!initialized) {
    return (
      <div className="h-screen w-screen bg-slate-950 text-slate-300 flex items-center justify-center text-sm">
        正在初始化 AgentHub 本地仓库...
      </div>
    );
  }

  // 首次启动强制进入显式纳管选择向导
  if (settings && !settings.onboardingCompleted) {
    return (
      <>
        {firstRunRestore ? (
          <main className="h-screen overflow-y-auto px-8 pb-8 pt-14">
            <div className="fixed top-0 left-0 right-0 h-11 titlebar-drag" />
            <div className="mx-auto max-w-2xl space-y-3">
              <button className="text-sm text-indigo-300" onClick={() => setFirstRunRestore(false)}>返回首次配置</button>
              <ProfileBackup firstRun />
            </div>
          </main>
        ) : (
          <>
            <OnboardingPage />
            <button className="fixed bottom-4 left-4 z-40 rounded bg-slate-800 px-3 py-2 text-xs text-indigo-200"
              onClick={() => setFirstRunRestore(true)}>从 Git 或备份文件恢复</button>
          </>
        )}
        <ToastOverlay toasts={toasts} onClose={removeToast} />
      </>
    );
  }

  const skillUpdatesCount = skills.filter((s) => s.updateAvailable).length;
  const managedAgentsCount = agents.filter((a) => a.manageSkills || a.manageMcp || a.manageRules).length;

  const navItems: Array<{
    id: NavTab;
    label: string;
    icon: React.FC<{ className?: string }>;
    badge?: string | number;
    badgeTone?: 'amber' | 'neutral';
  }> = [
    {
      id: 'skills',
      label: 'Skills 中心',
      icon: Sparkles,
      badge: skillUpdatesCount > 0 ? `${skillUpdatesCount} 更新` : skills.length,
      badgeTone: skillUpdatesCount > 0 ? 'amber' : 'neutral',
    },
    {
      id: 'mcps',
      label: 'MCP 服务',
      icon: Cpu,
      badge: mcps.length,
      badgeTone: 'neutral',
    },
    {
      id: 'rules',
      label: '全局指令',
      icon: FileText,
      badge: rules.length,
      badgeTone: 'neutral',
    },
    {
      id: 'projects',
      label: '项目工作区',
      icon: FolderTree,
    },
    {
      id: 'agents',
      label: 'Agents 纳管',
      icon: Boxes,
      badge: `${managedAgentsCount}/${agents.length}`,
      badgeTone: 'neutral',
    },
    {
      id: 'doctor',
      label: '健康体检',
      icon: ShieldCheck,
    },
    {
      id: 'settings',
      label: '系统设置',
      icon: Settings,
    },
  ];

  return (
    <div className="h-screen w-screen bg-slate-950 text-slate-100 flex overflow-hidden">
      {/* 左侧导航栏 */}
      <aside className="w-56 bg-slate-900/80 border-r border-slate-800/80 flex flex-col shrink-0">
        {/* macOS 交通灯专属安全拖拽区，避免与品牌区重叠 */}
        <div className="h-10 titlebar-drag shrink-0" />

        {/* 品牌标题区（与下方导航图标左对齐） */}
        <div className="px-4 pt-1 pb-3 titlebar-drag shrink-0">
          <div className="flex items-center gap-2.5 titlebar-no-drag">
            <img src={appIcon} alt="" className="h-8 w-8 shrink-0" />
            <div className="min-w-0">
              <div className="text-sm font-semibold tracking-tight leading-tight">AgentHub</div>
              <div className="text-[10px] text-slate-500 leading-tight mt-0.5">MCP &amp; Skills</div>
            </div>
          </div>
        </div>

        <nav className="flex-1 px-3 pb-3 space-y-1">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                onClick={() => setActiveTab(item.id)}
                className={`w-full px-3 py-2.5 rounded-xl text-xs flex items-center justify-between transition ${
                  active
                    ? 'bg-indigo-600/20 text-indigo-200 font-medium border border-indigo-500/30'
                    : 'text-slate-400 hover:bg-slate-800/70 hover:text-slate-200 border border-transparent'
                }`}
              >
                <span className="flex items-center gap-2.5">
                  <Icon className={`w-4 h-4 ${active ? 'text-indigo-400' : 'text-slate-500'}`} />
                  {item.label}
                </span>
                {item.badge !== undefined && (
                  <span
                    className={`text-[10px] px-1.5 py-0.5 rounded-md ${
                      item.badgeTone === 'amber'
                        ? 'bg-amber-500/20 text-amber-300 font-medium'
                        : 'bg-slate-800 text-slate-400'
                    }`}
                  >
                    {item.badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="p-3 border-t border-slate-800/80 text-[11px] text-slate-500 space-y-1">
          <div className="truncate font-mono">{settings?.hubRoot}</div>
          <div>AgentHub {import.meta.env.VITE_APP_VERSION}</div>
        </div>
      </aside>

      {/* 右侧主内容区 */}
      <div className="flex-1 flex flex-col min-w-0">
        <div className="h-10 titlebar-drag shrink-0" />
        <main className="flex-1 overflow-y-auto px-6 pb-6 pt-1">
          {activeTab === 'skills' && <SkillsPage />}
          {activeTab === 'mcps' && <McpPage />}
          {activeTab === 'rules' && <RulesPage />}
          {activeTab === 'projects' && <ProjectsPage />}
          {activeTab === 'agents' && <AgentsPage />}
          {activeTab === 'doctor' && <DoctorPage />}
          {activeTab === 'settings' && <SettingsPage />}
        </main>
      </div>

      <ToastOverlay toasts={toasts} onClose={removeToast} />
      <ConfirmDialog />
    </div>
  );
}

const ToastOverlay: React.FC<{
  toasts: Array<{ id: string; type: 'success' | 'error' | 'info'; message: string }>;
  onClose: (id: string) => void;
}> = ({ toasts, onClose }) => {
  if (toasts.length === 0) return null;
  return (
    <div className="fixed bottom-4 right-4 z-[60] space-y-2 max-w-sm">
      {toasts.map((t) => (
        <div
          key={t.id}
          className={`px-3.5 py-2.5 rounded-xl border shadow-xl text-xs flex items-center justify-between gap-3 ${
            t.type === 'success'
              ? 'bg-emerald-950/95 border-emerald-500/40 text-emerald-200'
              : t.type === 'error'
                ? 'bg-rose-950/95 border-rose-500/40 text-rose-200'
                : 'bg-slate-900/95 border-indigo-500/40 text-indigo-200'
          }`}
        >
          <span>{t.message}</span>
          <button onClick={() => onClose(t.id)} className="opacity-70 hover:opacity-100">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      ))}
    </div>
  );
};
