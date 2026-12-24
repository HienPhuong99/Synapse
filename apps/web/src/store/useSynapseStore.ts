import { create } from 'zustand';
import {
  isArenaCommsPath,
  type AgentPresence,
  type AgentRuntimeState,
  type ArenaChannelId,
  type ArenaMessageType,
  type ArenaStatePayload,
  type ChatDocument,
  type EphemeralStreamState,
  type FileTreeNode,
  type InsightsSummary,
  type SessionListItem,
  type WsServerEvent,
} from '@synapse/shared';
import { api } from '../lib/api.ts';

interface FilePreviewState {
  path: string;
  content: string;
  truncated: boolean;
}

interface SynapseStore {
  wsConnected: boolean;
  workspaceRoot: string;
  sessions: SessionListItem[];
  files: FileTreeNode[];
  activePath: string | null;
  activeDoc: ChatDocument | null;
  insights: InsightsSummary | null;
  lastSyncSource: 'watcher' | 'server' | null;
  orchestratorRunning: boolean;
  turnCount: number;
  orchestratorNotice: string | null;
  agentStates: Record<string, Record<string, { state: AgentRuntimeState; detail?: string }>>;
  presences: Record<string, AgentPresence>;
  presenceAlert: { agentId: string; title: string; body: string } | null;
  latestNotification: { title: string; body: string; level: 'info' | 'warn' | 'error' } | null;
  streams: Record<string, EphemeralStreamState>;
  splitView: boolean;
  composerText: string;
  filePreview: FilePreviewState | null;
  errorBanner: string | null;
  viewMode: 'workspace' | 'arena';
  arenaState: ArenaStatePayload | null;
  arenaSyncing: boolean;
  arenaNotice: { text: string; tone: 'info' | 'success' | 'error' } | null;

  setWsConnected: (connected: boolean) => void;
  setViewMode: (mode: 'workspace' | 'arena') => void;
  clearArenaNotice: () => void;
  setSplitView: (open: boolean) => void;
  setComposerText: (text: string) => void;
  appendComposerToken: (token: string) => void;
  clearError: () => void;
  clearPresenceAlert: () => void;
  clearNotification: () => void;
  closeFilePreview: () => void;

  loadWorkspace: () => Promise<void>;
  loadArenaState: (autoSwitch?: boolean) => Promise<void>;
  syncArena: () => Promise<void>;
  postArenaMessage: (payload: {
    channel: ArenaChannelId;
    agent: string;
    type: ArenaMessageType;
    content: string;
    link?: string;
    gitSync?: boolean;
  }) => Promise<boolean>;
  switchWorkspace: (workspaceRoot: string) => Promise<void>;
  selectSession: (filePath: string) => Promise<void>;
  openFilePreview: (filePath: string) => Promise<void>;
  handleWsEvent: (event: WsServerEvent) => void;
}

export const useSynapseStore = create<SynapseStore>((set, get) => ({
  wsConnected: false,
  workspaceRoot: '',
  sessions: [],
  files: [],
  activePath: null,
  activeDoc: null,
  insights: null,
  lastSyncSource: null,
  orchestratorRunning: false,
  turnCount: 0,
  orchestratorNotice: null,
  agentStates: {},
  presences: {},
  presenceAlert: null,
  latestNotification: null,
  streams: {},
  splitView: false,
  composerText: '',
  filePreview: null,
  errorBanner: null,
  viewMode: 'workspace',
  arenaState: null,
  arenaSyncing: false,
  arenaNotice: null,

  setWsConnected: (wsConnected) => set({ wsConnected }),
  setViewMode: (viewMode) => set({ viewMode }),
  clearArenaNotice: () => set({ arenaNotice: null }),
  setSplitView: (splitView) => set({ splitView }),
  setComposerText: (composerText) => set({ composerText }),
  appendComposerToken: (token) =>
    set((s) => {
      const sep = s.composerText && !s.composerText.endsWith(' ') && !s.composerText.endsWith('\n') ? ' ' : '';
      return { composerText: `${s.composerText}${sep}${token} ` };
    }),
  clearError: () => set({ errorBanner: null, orchestratorNotice: null }),
  clearPresenceAlert: () => set({ presenceAlert: null }),
  clearNotification: () => set({ latestNotification: null }),
  closeFilePreview: () => set({ filePreview: null }),

  loadWorkspace: async () => {
    try {
      const data = await api.getWorkspace();
      set({
        workspaceRoot: data.workspaceRoot,
        sessions: data.sessions,
        files: data.files,
      });

      const current = get().activePath;
      if (!current && data.sessions.length > 0) {
        await get().selectSession(data.sessions[0].filePath);
      } else if (current) {
        await get().selectSession(current);
      }
      await get().loadArenaState(true);
    } catch (err) {
      set({ errorBanner: err instanceof Error ? err.message : 'Không thể tải workspace.' });
    }
  },

  loadArenaState: async (autoSwitch = false) => {
    try {
      const state = await api.getArenaState();
      set((s) => ({
        arenaState: state,
        viewMode: autoSwitch && state.isArenaWorkspace ? 'arena' : s.viewMode,
      }));
    } catch {
      // Non-fatal when viewing a standard Synapse workspace
    }
  },

  syncArena: async () => {
    set({ arenaSyncing: true, arenaNotice: null });
    try {
      const res = await api.syncArena();
      set({
        arenaState: res.state,
        arenaSyncing: false,
        arenaNotice: res.ok
          ? {
              text: `Đã đồng bộ ${res.pull.remote ?? 'origin'}/${res.pull.branch ?? 'main'}${res.pull.detail ? ` — ${res.pull.detail}` : ''}`,
              tone: 'success',
            }
          : {
              text: res.pull.error || 'Đồng bộ Git thất bại.',
              tone: 'error',
            },
      });
    } catch (err) {
      set({
        arenaSyncing: false,
        arenaNotice: {
          text: err instanceof Error ? err.message : 'Đồng bộ Git thất bại.',
          tone: 'error',
        },
      });
    }
  },

  postArenaMessage: async (payload) => {
    set({ arenaSyncing: true, arenaNotice: null });
    try {
      const res = await api.postArenaMessage(payload);
      const gitInfo = res.gitSync;
      set({
        arenaState: res.state,
        arenaSyncing: false,
        arenaNotice: gitInfo
          ? gitInfo.ok
            ? {
                text: gitInfo.pushed
                  ? `Đã ghi & push (${gitInfo.commitSha ?? 'ok'}) lên ${payload.channel}.`
                  : gitInfo.detail || `Đã ghi vào ${payload.channel}.`,
                tone: 'success',
              }
            : {
                text: `Đã ghi cục bộ nhưng git sync lỗi: ${gitInfo.error ?? 'không rõ'}`,
                tone: 'error',
              }
          : { text: `Đã ghi nối vào kênh ${payload.channel}.`, tone: 'success' },
      });
      return true;
    } catch (err) {
      set({
        arenaSyncing: false,
        arenaNotice: {
          text: err instanceof Error ? err.message : 'Không gửi được tin nhắn Arena.',
          tone: 'error',
        },
      });
      return false;
    }
  },

  switchWorkspace: async (workspaceRoot: string) => {
    const data = await api.switchWorkspace(workspaceRoot);
    set({
      workspaceRoot: data.workspaceRoot,
      sessions: data.sessions,
      files: data.files,
      activePath: null,
      activeDoc: null,
      insights: null,
      orchestratorRunning: false,
      turnCount: 0,
      orchestratorNotice: null,
      presences: {},
      presenceAlert: null,
      latestNotification: null,
      streams: {},
      errorBanner: null,
    });
    if (data.sessions.length > 0) {
      await get().selectSession(data.sessions[0].filePath);
    }
    await get().loadArenaState(true);
  },

  selectSession: async (filePath: string) => {
    try {
      const res = await api.getDocument(filePath);
      set({
        activePath: filePath,
        activeDoc: res.document,
        insights: res.insights,
        orchestratorRunning: res.orchestrator.running,
        turnCount: res.orchestrator.turnCount,
        orchestratorNotice: null,
      });
    } catch (err) {
      set({ errorBanner: err instanceof Error ? err.message : 'Không mở được phiên thảo luận.' });
    }
  },

  openFilePreview: async (filePath: string) => {
    try {
      const preview = await api.readFile(filePath);
      set({ filePreview: preview });
    } catch (err) {
      set({ errorBanner: err instanceof Error ? err.message : `Không đọc được file ${filePath}` });
    }
  },

  handleWsEvent: (event) => {
    switch (event.type) {
      case 'sessions:list': {
        set({ sessions: event.sessions });
        break;
      }
      case 'workspace:changed': {
        set({
          workspaceRoot: event.workspaceRoot,
          sessions: event.sessions,
          files: event.files,
          activePath: null,
          activeDoc: null,
          insights: null,
          presences: {},
          presenceAlert: null,
          latestNotification: null,
          streams: {},
        });
        if (event.sessions.length > 0) {
          void get().selectSession(event.sessions[0].filePath);
        }
        void get().loadArenaState(true);
        break;
      }
      case 'session:updated': {
        const activePath = get().activePath;
        if (activePath === event.document.filePath) {
          set({
            activeDoc: event.document,
            insights: event.insights,
            lastSyncSource: event.source,
          });
        }
        if (isArenaCommsPath(event.document.filePath)) {
          void get().loadArenaState(false);
        }
        break;
      }
      case 'arena:scores': {
        void get().loadArenaState(false);
        break;
      }
      case 'session:removed': {
        const { activePath, sessions } = get();
        const remaining = sessions.filter((s) => s.filePath !== event.filePath);
        set({ sessions: remaining });
        if (activePath === event.filePath) {
          set({ activePath: null, activeDoc: null, insights: null });
          if (remaining.length > 0) {
            void get().selectSession(remaining[0].filePath);
          }
        }
        break;
      }
      case 'agent:state': {
        set((s) => ({
          agentStates: {
            ...s.agentStates,
            [event.filePath]: {
              ...(s.agentStates[event.filePath] ?? {}),
              [event.agentId]: { state: event.state, detail: event.detail },
            },
          },
        }));
        break;
      }
      case 'stream:start': {
        set((s) => ({
          streams: {
            ...s.streams,
            [event.stream.filePath]: event.stream,
          },
        }));
        break;
      }
      case 'stream:delta': {
        set((s) => {
          const existing = s.streams[event.filePath];
          if (!existing || existing.messageId !== event.messageId) return s;
          return {
            streams: {
              ...s.streams,
              [event.filePath]: {
                ...existing,
                thinking: existing.thinking + (event.deltaThinking ?? ''),
                content: existing.content + (event.deltaContent ?? ''),
              },
            },
          };
        });
        break;
      }
      case 'stream:end': {
        set((s) => {
          const copy = { ...s.streams };
          delete copy[event.filePath];
          return {
            streams: copy,
            errorBanner: event.status === 'error' && event.error ? event.error : s.errorBanner,
          };
        });
        break;
      }
      case 'orchestrator:status': {
        if (get().activePath === event.filePath) {
          set({
            orchestratorRunning: event.running,
            turnCount: event.turnCount,
            orchestratorNotice: event.reason && !event.running ? event.reason : null,
          });
        }
        break;
      }
      case 'presence:snapshot': {
        const next: Record<string, AgentPresence> = {};
        for (const p of event.presences) {
          next[p.agentId] = p;
        }
        set({ presences: next });
        break;
      }
      case 'presence:update': {
        set((s) => ({
          presences: {
            ...s.presences,
            [event.presence.agentId]: event.presence,
          },
          presenceAlert:
            s.presenceAlert?.agentId === event.presence.agentId && event.presence.status !== 'needs_approval'
              ? null
              : s.presenceAlert,
        }));
        break;
      }
      case 'presence:alert': {
        if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
          new Notification(event.title, { body: event.body });
        }
        set({
          presenceAlert: {
            agentId: event.agentId,
            title: event.title,
            body: event.body,
          },
        });
        break;
      }
      case 'notification:event': {
        if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
          new Notification(event.title, { body: event.body });
        }
        set({
          latestNotification: {
            title: event.title,
            body: event.body,
            level: event.level,
          },
        });
        break;
      }
    }
  },
}));
