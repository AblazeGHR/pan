import { beforeEach, describe, expect, it, vi } from 'vitest';
import { nativeRequest, type NativeControlState } from '@/services/nativeControl';
import { useNativeControlStore as store } from './nativeControlStore';
import { useSessionStore } from './sessionStore';
vi.mock('@/services/nativeControl', () => ({ nativeRequest: vi.fn() }));
const request = vi.mocked(nativeRequest);
const pan: NativeControlState = { workerId: 'w', mode: 'pan', generation: 0, error: null };
const native: NativeControlState = { ...pan, mode: 'native', generation: 1 };
beforeEach(() => { request.mockReset(); store.setState({ sessions: {}, switching: {}, terminalViews: {} }); });
describe('native ownership receipts', () => {
  it.each(['pan', 'native'] as const)('does not apply a refresh started during a switch to %s', async (target) => {
    const id = `during-${target}`;
    const old = { ...(target === 'pan' ? native : pan), generation: 5, workerGeneration: 7, enabled: true };
    const next = { ...old, mode: target, generation: 6 };
    store.setState({ sessions: { [id]: old } });
    useSessionStore.setState({ sessions: [{ id, name: id, history: [], nativeControl: true, alwaysThinkingEnabled: false, effort: '' }] });
    let resolvePost!: (state: NativeControlState) => void;
    let resolveGet: ((state: NativeControlState) => void) | undefined;
    request.mockImplementation((_id, path) => new Promise((resolve) => {
      if (path === '/mode') resolvePost = resolve;
      else resolveGet = resolve;
    }));
    const switching = store.getState().switchMode(id, target);
    const refresh = store.getState().refresh(id);
    resolvePost(next); await switching;
    resolveGet?.({ ...old, enabled: false });
    await refresh;
    expect(store.getState().sessions[id]).toEqual(next);
    expect(useSessionStore.getState().sessions[0]?.nativeControl).toBe(true);
    request.mockResolvedValueOnce({ ...next, generation: 7, enabled: false });
    await store.getState().refresh(id);
    expect(store.getState().sessions[id]).toMatchObject({ mode: target, generation: 7 });
    expect(useSessionStore.getState().sessions[0]?.nativeControl).toBe(false);
  });
  it('accepts a lost Pan response only when the same worker generation confirms Pan', async () => {
    store.setState({ sessions: { lostpan: { ...native, workerGeneration: 7 } } });
    request.mockRejectedValueOnce(new Error('lost'));
    request.mockResolvedValueOnce({ ...pan, generation: 2, workerGeneration: 7 });
    await expect(store.getState().switchMode('lostpan', 'pan')).resolves.toBeUndefined();
    expect(store.getState().sessions.lostpan).toMatchObject({ mode: 'pan', workerGeneration: 7 });
  });
  it.each([
    { ...pan, workerId: 'other', workerGeneration: 7 },
    { ...pan, workerGeneration: 8 },
    { ...pan, workerGeneration: 7, generation: 0 },
    { ...native, workerGeneration: 7 },
    { ...pan, mode: 'switching' as const, workerGeneration: 7 },
  ])('keeps input gated when reconciliation does not confirm the same Pan owner: $mode', async (status) => {
    store.setState({ sessions: { guarded: { ...native, workerGeneration: 7 } } });
    request.mockRejectedValueOnce(new Error('lost'));
    request.mockResolvedValueOnce(status);
    await expect(store.getState().switchMode('guarded', 'pan')).rejects.toThrow('lost');
    expect(store.getState().sessions.guarded?.mode).not.toBe('pan');
  });
  it('rejects a successful but stale Pan response from a different worker generation', async () => {
    store.setState({ sessions: { stale: { ...native, workerGeneration: 7 } } });
    request.mockResolvedValueOnce({ ...pan, workerGeneration: 8, generation: 2 });
    request.mockResolvedValueOnce({ ...native, workerGeneration: 8 });
    await expect(store.getState().switchMode('stale', 'pan')).rejects.toThrow('stale');
    expect(store.getState().sessions.stale?.mode).toBe('native');
  });
  it('accepts a fresh runtime generation with reset control counters on the same Worker id', async () => {
    store.setState({ sessions: { restarted: { ...native, generation: 8, workerGeneration: 2 } } });
    request.mockResolvedValueOnce({ ...pan, workerGeneration: 3 });
    await store.getState().refresh('restarted');
    expect(store.getState().sessions.restarted).toMatchObject({ mode: 'pan', generation: 0, workerGeneration: 3 });
    request.mockResolvedValueOnce({ ...native, workerGeneration: 3 });
    await store.getState().switchMode('restarted', 'native');
    expect(store.getState().sessions.restarted).toMatchObject({ mode: 'native', generation: 1, workerGeneration: 3 });
  });
  it('does not publish unchanged poll receipts or replace loaded Session history', async () => {
    const state = { ...pan, enabled: true };
    store.setState({ sessions: { stable: state } });
    const session = { id: 'stable', name: 'stable', nativeControl: true, history: [], alwaysThinkingEnabled: false, effort: '' };
    useSessionStore.setState({ sessions: [session] });
    const nativeChanged = vi.fn();
    const sessionChanged = vi.fn();
    const unsubscribeNative = store.subscribe(nativeChanged);
    const unsubscribeSession = useSessionStore.subscribe(sessionChanged);
    try {
      request.mockImplementation(async () => ({ ...state }));
      for (let index = 0; index < 60; index += 1) await store.getState().refresh('stable');
      expect(nativeChanged).not.toHaveBeenCalled();
      expect(sessionChanged).not.toHaveBeenCalled();
      expect(useSessionStore.getState().sessions[0]).toBe(session);
      request.mockResolvedValueOnce({ ...state, pendingEnabled: false });
      await store.getState().refresh('stable');
      expect(nativeChanged).toHaveBeenCalledOnce();
      request.mockResolvedValueOnce({ ...state, enabled: false });
      await store.getState().refresh('stable');
      expect(sessionChanged).toHaveBeenCalledOnce();
      expect(useSessionStore.getState().sessions[0]?.nativeControl).toBe(false);
    } finally { unsubscribeNative(); unsubscribeSession(); }
  });
  it('repairs a stale Session projection even when the native receipt is unchanged', async () => {
    const state = { ...pan, enabled: true };
    store.setState({ sessions: { projection: state } });
    useSessionStore.setState({ sessions: [{ id: 'projection', name: 'projection', history: [], nativeControl: false, alwaysThinkingEnabled: false, effort: '' }] });
    request.mockResolvedValueOnce({ ...state });
    await store.getState().refresh('projection');
    expect(store.getState().sessions.projection).toBe(state);
    expect(useSessionStore.getState().sessions[0]?.nativeControl).toBe(true);
  });
  it('never lets an older refresh overwrite a completed handoff', async () => {
    let release!: (value: NativeControlState) => void;
    request.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const refresh = store.getState().refresh('s');
    request.mockResolvedValueOnce(native);
    await store.getState().switchMode('s', 'native');
    release(pan); await refresh;
    expect(store.getState().sessions.s).toEqual(native);
  });
  it('lost receipt keeps ownership unknown and serializes retries', async () => {
    request.mockRejectedValueOnce(new Error('lost'));
    request.mockRejectedValueOnce(new Error('offline'));
    await expect(store.getState().switchMode('s', 'native')).rejects.toThrow('lost');
    expect(store.getState().sessions.s?.mode).toBe('switching');
    request.mockResolvedValueOnce(native);
    await store.getState().switchMode('s', 'native');
    expect(store.getState().sessions.s?.mode).toBe('native');
  });
  it('a failed native entry reconciles confirmed Pan ownership rather than trapping the view', async () => {
    request.mockRejectedValueOnce(new Error('native-switch-unconfirmed'));
    request.mockResolvedValueOnce({ ...pan, enabled: true });
    await expect(store.getState().switchMode('s', 'native')).rejects.toThrow();
    expect(store.getState().sessions.s).toMatchObject({ mode: 'pan', enabled: true });
  });
  it('allows history presentation without pretending to recover unknown ownership', async () => {
    request.mockRejectedValueOnce(new Error('lost'));
    request.mockRejectedValueOnce(new Error('offline'));
    await expect(store.getState().switchMode('s', 'native')).rejects.toThrow();
    store.getState().showTerminal('s', false);
    expect(store.getState().terminalViews.s).toBe(false);
    expect(store.getState().sessions.s?.mode).toBe('switching');
  });
  it('late native acknowledgement cannot override a subsequent history-view choice', async () => {
    let release!: (value: NativeControlState) => void;
    request.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const pending = store.getState().switchMode('s', 'native');
    store.getState().showTerminal('s', false);
    release(native); await pending;
    expect(store.getState().terminalViews.s).toBe(false);
    expect(store.getState().sessions.s?.mode).toBe('native');
  });
  it('an accepted upgrade remains Pan while waiting for idle, rather than claiming native control', async () => {
    request.mockResolvedValueOnce({ enabled: false, pendingEnabled: true });
    await store.getState().configureSession('s', true);
    expect(request).toHaveBeenCalledWith('s', '/configuration', { enabled: true });
    expect(store.getState().sessions.s).toMatchObject({ mode: 'pan', enabled: false, pendingEnabled: true });
    expect(store.getState().switching.s).toBe(false);
  });
  it('pending downgrade does not manufacture Pan ownership before the worker is replaced', async () => {
    store.setState({ sessions: { s: native } });
    request.mockResolvedValueOnce({ enabled: true, pendingEnabled: false });
    await store.getState().configureSession('s', false);
    expect(store.getState().sessions.s).toMatchObject({ mode: 'native', generation: 1, pendingEnabled: false });
  });
});
