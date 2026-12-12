import { create } from 'zustand';
import type {
  AgentStatusDto,
  AppSettingsDto,
  DoctorReportDto,
  McpItemDto,
  RuleItemDto,
  SkillItemDto,
} from '../shared/types';
import { api } from './api';

export type NavTab = 'projects' | 'skills' | 'mcps' | 'rules' | 'agents' | 'doctor' | 'settings';

export interface ToastItem {
  id: string;
  type: 'success' | 'error' | 'info';
  message: string;
}

export interface ConfirmDialogOptions {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: 'danger' | 'default';
}

interface ActiveConfirmDialog extends ConfirmDialogOptions {
  resolve: (confirmed: boolean) => void;
}

interface HubStoreState {
  initialized: boolean;
  activeTab: NavTab;
  settings: AppSettingsDto | null;
  agents: AgentStatusDto[];
  skills: SkillItemDto[];
  mcps: McpItemDto[];
  rules: RuleItemDto[];
  doctor: DoctorReportDto | null;
  checkingUpdates: boolean;
  toasts: ToastItem[];
  confirmDialog: ActiveConfirmDialog | null;

  setActiveTab: (tab: NavTab) => void;
  pushToast: (type: ToastItem['type'], message: string) => void;
  removeToast: (id: string) => void;
  askConfirm: (options: ConfirmDialogOptions) => Promise<boolean>;
  resolveConfirm: (confirmed: boolean) => void;

  bootstrap: () => Promise<void>;
  refreshAgents: () => Promise<void>;
  detectAgents: () => Promise<AgentStatusDto[]>;
  refreshSkills: () => Promise<void>;
  refreshMcps: () => Promise<void>;
  refreshRules: () => Promise<void>;
  refreshSettings: () => Promise<void>;
  runDoctor: () => Promise<DoctorReportDto>;
  checkAllUpdates: (assetIds?: string[]) => Promise<void>;
}

export const useHubStore = create<HubStoreState>((set, get) => ({
  initialized: false,
  activeTab: 'skills',
  settings: null,
  agents: [],
  skills: [],
  mcps: [],
  rules: [],
  doctor: null,
  checkingUpdates: false,
  toasts: [],
  confirmDialog: null,

  setActiveTab: (tab) => set({ activeTab: tab }),

  pushToast: (type, message) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    set((s) => ({ toasts: [...s.toasts, { id, type, message }] }));
    setTimeout(() => {
      set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
    }, 4000);
  },

  removeToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),

  askConfirm: (options) =>
    new Promise<boolean>((resolve) => {
      const prev = get().confirmDialog;
      if (prev) prev.resolve(false);
      set({ confirmDialog: { ...options, resolve } });
    }),

  resolveConfirm: (confirmed) => {
    const current = get().confirmDialog;
    if (!current) return;
    set({ confirmDialog: null });
    current.resolve(confirmed);
  },

  bootstrap: async () => {
    const [settings, agents, skills, mcps, rules] = await Promise.all([
      api.getSettings(),
      api.detectLocalAgents(),
      api.listSkills(),
      api.listMcps(),
      api.ensureDefaultGlobalRules(),
    ]);
    set({ initialized: true, settings, agents, skills, mcps, rules });
  },

  refreshAgents: async () => {
    const agents = await api.listAgents();
    set({ agents });
  },

  detectAgents: async () => {
    const agents = await api.detectLocalAgents();
    set({ agents });
    return agents;
  },

  refreshSkills: async () => {
    const skills = await api.listSkills();
    set({ skills });
  },

  refreshMcps: async () => {
    const mcps = await api.listMcps();
    set({ mcps });
  },

  refreshRules: async () => {
    const rules = await api.listRules();
    set({ rules });
  },

  refreshSettings: async () => {
    const settings = await api.getSettings();
    set({ settings });
  },

  runDoctor: async () => {
    const report = await api.runDoctor();
    set({ doctor: report });
    return report;
  },

  checkAllUpdates: async (assetIds) => {
    set({ checkingUpdates: true });
    try {
      const results = await api.checkUpdates(assetIds);
      await Promise.all([get().refreshSkills(), get().refreshMcps()]);
      const updatesCount = results.filter((r) => r.updateAvailable).length;
      const errCount = results.filter((r) => r.error).length;
      if (updatesCount > 0) {
        get().pushToast('info', errCount
          ? `发现 ${updatesCount} 项可用更新，${errCount} 项检查失败，可一键更新已发现的项目`
          : `发现 ${updatesCount} 项可用更新，可一键更新全部`);
      } else if (errCount > 0) {
        get().pushToast('error', `检查完成，${errCount} 项源连接失败`);
      } else {
        get().pushToast('success', '检查完成，已识别的来源暂无可用更新');
      }
    } catch (err) {
      get().pushToast('error', (err as Error).message);
    } finally {
      set({ checkingUpdates: false });
    }
  },
}));
