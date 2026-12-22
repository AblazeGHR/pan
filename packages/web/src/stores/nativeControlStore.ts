import { isLocalSessionIdentity } from '@/stores/sessionCreation';
import { create } from 'zustand';
import { nativeRequest, type NativeControlState, type NativeConfiguration } from '@/services/nativeControl';
import { useSessionStore } from './sessionStore';

interface NativeStore {
  sessions: Record<string, NativeControlState>;
  switching: Record<string, boolean>;
  terminalViews: Record<string, boolean>;
  showTerminal: (id: string, visible: boolean) => void;
  refresh: (id: string) => Promise<void>;
  switchMode: (id: string, mode: 'pan' | 'native') => Promise<void>;
  pendingCreatedNative: (id: string) => Promise<NativeControlState> | undefined;
  configureSession: (id: string, enabled: boolean) => Promise<NativeConfiguration>;
  configurePassthrough: (id: string, enabled: boolean) => Promise<void>;
}
const revisions: Record<string, number> = {};
const viewRevisions: Record<string, number> = {};
const pendingCreatedNative = new Map<string, Promise<NativeControlState>>();
function sameControlState(a: NativeControlState | undefined, b: NativeControlState): boolean {
  if (!a) return false;
  const keys = Object.keys(a) as (keyof NativeControlState)[];
  return keys.length === Object.keys(b).length
    && keys.every((key) => Object.prototype.hasOwnProperty.call(b, key) && Object.is(a[key], b[key]));
}
export const useNativeControlStore = create<NativeStore>((set, get) => ({
  sessions: {}, switching: {}, terminalViews: {},
  pendingCreatedNative: (id) => pendingCreatedNative.get(id),
  showTerminal: (id, visible) => {
    viewRevisions[id] = (viewRevisions[id] ?? 0) + 1;
    set((current) => ({ terminalViews: { ...current.terminalViews, [id]: visible } }));
  },
  refresh: async (id) => {
    if (isLocalSessionIdentity(id) || get().switching[id]) return;
    const revision = revisions[id] ?? 0;
    const state = await nativeRequest<NativeControlState>(id);
    set((current) => current.switching[id] || revision !== (revisions[id] ?? 0)
      || sameControlState(current.sessions[id], state)
      ? current : { sessions: { ...current.sessions, [id]: state } });
    if (!get().switching[id] && typeof state.enabled === 'boolean' && revision === (revisions[id] ?? 0))
      useSessionStore.setState((current) => {
        const session = current.sessions.find((s) => s.id === id);
        if (!session || session.nativeControl === state.enabled) return current;
        return { sessions: current.sessions.map((s) => s.id === id ? { ...s, nativeControl: state.enabled } : s) };
      });
  },
  configureSession: async (id, enabled) => {
    if (get().switching[id]) throw new Error('Control switch busy');
    revisions[id] = (revisions[id] ?? 0) + 1;
    set((current) => ({ switching: { ...current.switching, [id]: true } }));
    try {
      const config = await nativeRequest<NativeConfiguration>(id, '/configuration', { enabled });
      set((current) => ({ sessions: { ...current.sessions, [id]: {
        ...current.sessions[id],
        workerId: current.sessions[id]?.workerId ?? null, workerGeneration: current.sessions[id]?.workerGeneration,
        generation: current.sessions[id]?.generation ?? 0,
        mode: current.sessions[id]?.mode ?? 'pan', error: current.sessions[id]?.error ?? null, ...config,
      } } }));
      useSessionStore.setState((current) => ({ sessions: current.sessions.map((s) => s.id === id ? { ...s, nativeControl: config.enabled } : s) }));
      return config;
    } finally {
      set((current) => ({ switching: { ...current.switching, [id]: false } }));
    }
  },
  configurePassthrough: async (id, enabled) => {
    if (get().switching[id]) throw new Error('Control switch busy');
    revisions[id] = (revisions[id] ?? 0) + 1;
    set((current) => ({ switching: { ...current.switching, [id]: true } }));
    try {
      const state = await nativeRequest<NativeControlState>(id, '/passthrough', { enabled });
      set((current) => ({ sessions: { ...current.sessions, [id]: { ...current.sessions[id], ...state } } }));
    } catch (error) {
      // Persisted intent may have reached the kernel despite a lost receipt.
      try {
        const state = await nativeRequest<NativeControlState>(id);
        set((current) => ({ sessions: { ...current.sessions, [id]: state } }));
      } catch { /* retain the last confirmed state; show the error */ }
      throw error;
    } finally {
      set((current) => ({ switching: { ...current.switching, [id]: false } }));
    }
  },
  switchMode: async (id, mode) => {
    if (get().switching[id]) throw new Error('Control switch busy');
    const previous = get().sessions[id];
    let acceptCreated: ((state: NativeControlState) => void) | undefined;
    let rejectCreated: ((error: unknown) => void) | undefined;
    if (mode === 'native' && previous?.mode === 'pan' && previous.workerId === null && previous.workerGeneration === null) {
      const pending = new Promise<NativeControlState>((resolve, reject) => { acceptCreated = resolve; rejectCreated = reject; });
      void pending.catch(() => {});
      pendingCreatedNative.set(id, pending);
    }
    revisions[id] = (revisions[id] ?? 0) + 1;
    const viewRevision = viewRevisions[id] ?? 0;
    set((current) => ({ switching: { ...current.switching, [id]: true },
      sessions: { ...current.sessions, [id]: { workerId: current.sessions[id]?.workerId ?? null,
        ...current.sessions[id],
        workerGeneration: current.sessions[id]?.workerGeneration,
        generation: current.sessions[id]?.generation ?? 0, mode: 'switching', error: null } },
    }));
    try {
      const state = await nativeRequest<NativeControlState>(id, '/mode', { mode });
      if (mode === 'pan' && (state.mode !== 'pan'
        || (previous?.mode !== 'pan' && (!previous?.workerId || previous.workerGeneration == null
          || state.workerId !== previous.workerId || state.workerGeneration !== previous.workerGeneration
          || state.generation < previous.generation)))) throw new Error('Control receipt is stale');
      set((current) => ({ sessions: { ...current.sessions, [id]: { ...current.sessions[id], ...state } },
        terminalViews: viewRevision === (viewRevisions[id] ?? 0)
          ? { ...current.terminalViews, [id]: mode === 'native' } : current.terminalViews }));
      if (acceptCreated) {
        if (state.mode === 'native' && state.workerId && state.workerGeneration != null) acceptCreated(state);
        else rejectCreated?.(new Error('Created native owner unconfirmed'));
      }
    } catch (error) {
      rejectCreated?.(error);
      // Ownership is unknown after a lost receipt, not automatically Pan.
      set((current) => ({ sessions: { ...current.sessions, [id]: {
        ...current.sessions[id],
        workerId: current.sessions[id]?.workerId ?? null, mode: 'switching',
        workerGeneration: current.sessions[id]?.workerGeneration,
        generation: current.sessions[id]?.generation ?? 0,
        error: 'Control ownership unconfirmed. Retry the switch.',
      } } }));
      // A rejected request may have an authoritative Pan receipt, while a lost
      // transport must remain unknown. Reconcile rather than guessing either.
      try {
        const state = await nativeRequest<NativeControlState>(id);
        if (!state || !['pan', 'native', 'switching'].includes(state.mode)) throw new Error('Invalid control status');
        if (mode === 'pan' && state.mode === 'pan'
          && (!previous?.workerId || previous.workerGeneration == null
            || state.workerId !== previous.workerId || state.workerGeneration !== previous.workerGeneration
            || state.generation < previous.generation)) {
          throw new Error('Worker changed during control switch');
        }
        set((current) => ({ sessions: { ...current.sessions, [id]: state } }));
        if (mode === 'pan' && state.mode === 'pan' && previous?.workerId
          && previous.workerGeneration != null && state.workerId === previous.workerId
          && state.workerGeneration === previous.workerGeneration) return;
      } catch { /* keep unknown ownership and suspend both input surfaces */ }
      throw error;
    } finally {
      pendingCreatedNative.delete(id);
      set((current) => ({ switching: { ...current.switching, [id]: false } }));
    }
  },
}));
