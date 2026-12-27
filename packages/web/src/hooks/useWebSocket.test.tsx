// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, renderHook, act, cleanup } from '@testing-library/react';
import { useWebSocket } from '@/hooks/useWebSocket';
import { useSessionStore } from '@/stores/sessionStore';
import { useUIStore } from '@/stores/uiStore';
import { useWorkerStore } from '@/stores/workerStore';
import { useQueueStore } from '@/stores/queueStore';
import { useAppSettingsStore, DEFAULT_SETTINGS } from '@/stores/appSettingsStore';
import { selectRunningJobCount, useJobStore } from '@/stores/jobStore';
import type { Session, Message } from '@/types';
import type { Job } from '@/types/jobs';
import { MessageBubble } from '@/components/chat/MessageBubble';
import { SessionItem } from '@/components/session/SessionItem';
import { getMessageIdentity } from '@/utils/messageIdentity';

const sourceNoticeMock = vi.hoisted(() => vi.fn());
vi.mock('@/views/lockerModel', async original => ({
  ...(await original<typeof import('@/views/lockerModel')>()), lockerRequest: sourceNoticeMock,
}));

// Capture WS handlers registered by useWebSocket so tests can dispatch events.
const wsMock = vi.hoisted(() => {
  const handlers: Record<string, Array<(e: unknown) => void>> = {};
  const send = vi.fn((_payload: Record<string, unknown>) => true);
  let syncSent = false;
  const sendInteractiveSync = vi.fn(() => {
    if (syncSent) return true;
    syncSent = true;
    return send({ type: 'sync_interactive' });
  });
  return {
    handlers,
    isOpen: true,
    connect: vi.fn(),
    send,
    sendInteractiveSync,
    sendAuthoritativeResync: vi.fn(
      (payload: Record<string, unknown>, _mode?: 'initial' | 'recovery') => send(payload),
    ),
    getConnectionGeneration: vi.fn(() => 1),
    resetInteractiveSync: () => { syncSent = false; },
    reconnect: vi.fn(),
    isConnectionFresh: vi.fn(() => true),
    on: vi.fn((type: string, h: (e: unknown) => void) => {
      (handlers[type] ??= []).push(h);
      return () => {
        handlers[type] = (handlers[type] ?? []).filter((x) => x !== h);
      };
    }),
    trigger: (type: string, e: unknown) => {
      for (const h of handlers[type] ?? []) h(e);
    },
  };
});

vi.mock('@/services/ws', () => ({
  wsClient: {
    connect: wsMock.connect,
    reconnect: wsMock.reconnect,
    on: wsMock.on,
      send: wsMock.send,
      sendInteractiveSync: wsMock.sendInteractiveSync,
      sendAuthoritativeResync: wsMock.sendAuthoritativeResync,
      getConnectionGeneration: wsMock.getConnectionGeneration,
      get isOpen() { return wsMock.isOpen; },
    isConnectionFresh: wsMock.isConnectionFresh,
  },
}));

// Mock the history fetch so agent-injected-message sync tests can control what
// the server "has persisted" (the injected user message lives only server-side).
const apiMock = vi.hoisted(() => ({
  fetchSessionHistory: vi.fn(),
  fetchSessions: vi.fn(),
  listWorkers: vi.fn(),
  fetchSessionQueue: vi.fn(),
  updateUiSettings: vi.fn(),
  fetchUiSettings: vi.fn(),
  fetchJobs: vi.fn(),
}));

vi.mock('@/services/api', () => ({
  fetchSessionHistory: apiMock.fetchSessionHistory,
  fetchSessions: apiMock.fetchSessions,
  listWorkers: apiMock.listWorkers,
  fetchSessionQueue: apiMock.fetchSessionQueue,
  updateUiSettings: apiMock.updateUiSettings,
  fetchUiSettings: apiMock.fetchUiSettings,
  fetchJobs: apiMock.fetchJobs,
}));

// Notification clicks route through the app router singleton; keep it out of
// the component graph and assert the navigation call instead. The module
// factory can be gated so ONE test can deterministically hold the lazy
// `import('@/router')` open (the first import in this file resolves the mock;
// later tests reuse the cached module).
const routerMock = vi.hoisted(() => ({
  navigate: vi.fn(),
  gate: null as Promise<void> | null,
  releaseGate: null as (() => void) | null,
}));

vi.mock('@/router', async () => {
  if (routerMock.gate) await routerMock.gate;
  return { router: { navigate: routerMock.navigate } };
});

function armRouterImportGate(): void {
  routerMock.gate = new Promise<void>((resolve) => { routerMock.releaseGate = resolve; });
}

function releaseRouterImportGate(): void {
  routerMock.releaseGate?.();
  routerMock.gate = null;
  routerMock.releaseGate = null;
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => { await Promise.resolve(); });
}

function msg(role: string, content: string): Message {
  return { role, content };
}

function mk(id: string, name: string, extra?: Partial<Session>): Session {
  return {
    id,
    name,
    alwaysThinkingEnabled: false,
    effort: '',
    history: [],
    workerStatus: 'running',
    workerId: 'w1',
    ...extra,
  };
}

// Every suite owns its mounted hooks; RTL auto-cleanup is disabled here.
afterEach(() => {
  cleanup();
});

describe('useWebSocket worker.result wiring', () => {
  beforeEach(() => {
    useWorkerStore.setState({ workers: {}, currentWorkerId: null, currentWorker: null });
    for (const k of Object.keys(wsMock.handlers)) delete wsMock.handlers[k];
    wsMock.send.mockClear();
    wsMock.sendInteractiveSync.mockClear();
    wsMock.sendAuthoritativeResync.mockClear();
    wsMock.getConnectionGeneration.mockReturnValue(1);
    wsMock.resetInteractiveSync();
    wsMock.connect.mockClear();
    wsMock.isOpen = true;
    wsMock.reconnect.mockClear();
    wsMock.isConnectionFresh.mockReturnValue(true);
    apiMock.fetchSessions.mockReset().mockRejectedValue(new Error('not mocked'));
    apiMock.listWorkers.mockReset().mockRejectedValue(new Error('not mocked'));
    apiMock.fetchSessionHistory.mockReset();
    releaseRouterImportGate();
    routerMock.navigate.mockReset();
    routerMock.navigate.mockResolvedValue(undefined);
    window.history.replaceState(null, '', '/');
    useSessionStore.setState({
      sessions: [
        mk('B', 'B', { history: [msg('user', 'u1')], historyTotal: 1 }),
        mk('A', 'A', { history: [msg('user', 'u0')] }),
      ],
      currentSessionId: 'A',
      currentMessages: [],
      hasMoreMessages: false,
      historyLoading: false,
      initialLoading: false,
      sessionsLoading: false,
      historyLoadEnd: 0,
      sessionTranscripts: {},
      _loadSeq: 0,
      _sessionWsTouchedSeq: {},
      _sessionEventPatches: {},
      _historyRefreshSeq: {},
      liveStreamBuffers: {},
      terminalWatermarks: {},
      unscopedReplayPending: {},
    });
    useUIStore.setState({ terminalInteractions: [], toastQueue: [] });
    useAppSettingsStore.setState({ ...DEFAULT_SETTINGS, loaded: true });
    useQueueStore.setState({ agentQueues: {}, agentQueueLoadSeq: {} });
    useJobStore.setState({
      jobs: [], loaded: false, loading: false, error: null, pinMetadataUnavailable: false,
    });
    apiMock.fetchJobs.mockReset().mockResolvedValue([]);
    apiMock.fetchSessionQueue.mockReset();
    apiMock.fetchSessionQueue.mockResolvedValue([]);
    apiMock.updateUiSettings.mockReset();
    apiMock.updateUiSettings.mockResolvedValue({});
    apiMock.fetchUiSettings.mockReset();
    apiMock.fetchUiSettings.mockResolvedValue({});
  });

  // Never let a failing test leak fake timers (or a still-mounted hook's
  // window listeners) into the rest of the file. RTL auto-cleanup is not
  // enabled in this repo's vitest config, so unmount explicitly.
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('finalizes the last completed native item rather than overwriting a later-positioned sibling', () => {
    apiMock.fetchSessionHistory.mockImplementation(() => new Promise(() => {}));
    renderHook(() => useWebSocket());
    const scope = { sessionId: 'A', workerId: 'w1', generation: 1, taskSeq: 1, executionSeq: 1 };
    const emit = (item: string, text: string, final: boolean) => act(() => wsMock.trigger('worker.stream', {
      type: 'worker.stream', ...scope, event: { type: 'assistant', item_id: item,
        turn_id: 'native-result-turn', content: text, ...(final ? { final: true } : { delta: true, stream_text: text }) },
    }));
    emit('body', 'prefix', false);
    emit('sibling-a', 'identical legitimate body', true);
    emit('sibling-b', 'identical legitimate body', true);
    emit('body', 'complete answer', true);
    act(() => wsMock.trigger('worker.result', { type: 'worker.result', ...scope,
      result: 'complete answer', status: 'done',
      terminalCoverage: { historyEpoch: 'native-results', historyRevision: 4 } }));
    expect(useSessionStore.getState().currentMessages.filter(m => m.role === 'assistant')
      .map(m => [m.nativeItemId, m.content])).toEqual([
      ['body', 'complete answer'], ['sibling-a', 'identical legitimate body'], ['sibling-b', 'identical legitimate body'],
    ]);
  });

  it('retains a later unfinished native item as the result target after an earlier item completes', () => {
    apiMock.fetchSessionHistory.mockImplementation(() => new Promise(() => {}));
    renderHook(() => useWebSocket());
    const scope = { sessionId: 'A', workerId: 'w1', generation: 1, taskSeq: 1, executionSeq: 1 };
    const emit = (item: string, text: string, final: boolean) => act(() => wsMock.trigger('worker.stream', {
      type: 'worker.stream', ...scope, event: { type: 'assistant', item_id: item,
        turn_id: 'unfinished-result-turn', content: text, ...(final ? { final: true } : { delta: true, stream_text: text }) },
    }));
    emit('body', 'prefix', false);
    emit('tail', 'unfinished', false);
    emit('body', 'complete earlier item', true);
    act(() => wsMock.trigger('worker.result', { type: 'worker.result', ...scope,
      result: 'complete tail', status: 'done' }));
    expect(useSessionStore.getState().currentMessages.filter(m => m.role === 'assistant')
      .map(m => [m.nativeItemId, m.content])).toEqual([
      ['body', 'complete earlier item'], ['tail', 'complete tail'],
    ]);
  });

  it('coalesces visible, focus, and pageshow into one authoritative recovery', async () => {
    vi.useFakeTimers();
    apiMock.fetchSessions.mockResolvedValue([
      mk('B', 'B', { history: [msg('user', 'u1')], historyTotal: 1 }),
      mk('A', 'A', { history: [msg('user', 'u0')] }),
    ]);
    apiMock.fetchSessionHistory.mockResolvedValue({
      history: [msg('user', 'u0'), msg('assistant', 'fresh')],
      total: 2, hasMore: false, start: 0,
    });
    renderHook(() => useWebSocket());
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });

    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new PageTransitionEvent('pageshow'));
    });
    await act(async () => {
      vi.advanceTimersByTime(100);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(apiMock.fetchSessions).toHaveBeenCalledTimes(2); // initial load + recovery
    expect(apiMock.listWorkers).toHaveBeenCalledTimes(2);
    expect(apiMock.fetchSessionHistory).toHaveBeenCalledWith('A', 0, 50);
    expect(useSessionStore.getState().currentMessages.at(-1)?.content).toBe('fresh');
    apiMock.fetchSessions.mockReset().mockRejectedValue(new Error('not mocked'));
    vi.useRealTimers();
  });

  it('uses the first mount reads for initial open and refreshes on reconnect', async () => {
    wsMock.isOpen = false;
    apiMock.fetchSessions.mockResolvedValue([mk('A', 'A')]);
    apiMock.listWorkers.mockResolvedValue([]);
    renderHook(() => useWebSocket());
    expect(apiMock.fetchSessions).toHaveBeenCalledTimes(1);
    expect(apiMock.listWorkers).toHaveBeenCalledTimes(1);

    act(() => wsMock.trigger('open', { type: 'open' }));
    expect(apiMock.fetchSessions).toHaveBeenCalledTimes(1);
    expect(apiMock.listWorkers).toHaveBeenCalledTimes(1);

    act(() => wsMock.trigger('open', { type: 'open' }));
    expect(apiMock.fetchSessions).toHaveBeenCalledTimes(2);
    expect(apiMock.listWorkers).toHaveBeenCalledTimes(2);
  });

  it('hydrates the unified job store on open and routes job lifecycle events into it', async () => {
    const jobRow = (overrides: Partial<Job> = {}): Job => ({
      jobId: 'job-1',
      kind: 'session-message',
      status: 'running',
      name: 'Job',
      description: '',
      source: { type: 'agent' },
      target: { sessionId: 'session-1' },
      paused: false,
      runCount: 0,
      createdAt: 1,
      updatedAt: 1,
      ...overrides,
    }) as Job;

    wsMock.isOpen = false;
    renderHook(() => useWebSocket());
    act(() => wsMock.trigger('open', { type: 'open' })); // initial connect
    await act(async () => { await Promise.resolve(); });
    expect(apiMock.fetchJobs).toHaveBeenCalledTimes(1);
    expect(useJobStore.getState().loaded).toBe(true);
    expect(useJobStore.getState().jobs).toEqual([]);

    // Job events reach the store without the Jobs page being mounted, so the
    // nav running-count badge stays correct on every route.
    act(() => {
      wsMock.trigger('job.created', { type: 'job.created', job: jobRow() });
    });
    expect(useJobStore.getState().jobs.map((j) => j.jobId)).toEqual(['job-1']);
    expect(selectRunningJobCount(useJobStore.getState())).toBe(1);

    act(() => {
      wsMock.trigger('job.updated', { type: 'job.updated', job: jobRow({ status: 'completed' }) });
    });
    expect(useJobStore.getState().jobs[0]?.status).toBe('completed');
    expect(selectRunningJobCount(useJobStore.getState())).toBe(0);

    act(() => {
      wsMock.trigger('job.deleted', { type: 'job.deleted', jobId: 'job-1' });
    });
    expect(useJobStore.getState().jobs).toEqual([]);

    // A reconnect re-hydrates from the authoritative REST list, converging any
    // event missed while the socket was down.
    apiMock.fetchJobs.mockClear().mockResolvedValue([jobRow({ jobId: 'job-2' })]);
    act(() => wsMock.trigger('open', { type: 'open' })); // reconnect
    await act(async () => { await Promise.resolve(); });
    expect(apiMock.fetchJobs).toHaveBeenCalledTimes(1);
    expect(useJobStore.getState().jobs.map((j) => j.jobId)).toEqual(['job-2']);
    expect(selectRunningJobCount(useJobStore.getState())).toBe(1);
  });

  it('reconnects a stale socket and lets the open path refresh state', () => {
    vi.useFakeTimers();
    wsMock.isConnectionFresh.mockReturnValue(false);
    renderHook(() => useWebSocket());
    wsMock.reconnect.mockClear();
    act(() => {
      window.dispatchEvent(new Event('focus'));
      vi.advanceTimersByTime(100);
    });
    expect(wsMock.reconnect).toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('forces a new transport after a hidden-to-visible resume even when the socket looks fresh', () => {
    vi.useFakeTimers();
    renderHook(() => useWebSocket());
    wsMock.reconnect.mockClear();
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
      vi.advanceTimersByTime(100);
    });
    act(() => {
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new PageTransitionEvent('pageshow'));
      vi.advanceTimersByTime(100);
    });

    // `isConnectionFresh()` is deliberately true: a background page can have
    // an OPEN but half-open socket, so visibility recovery must replace it.
    expect(wsMock.isConnectionFresh).toHaveBeenCalled();
    expect(wsMock.reconnect).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  // ── Browser-lifecycle recovery coalescing (FE-4) ──
  // Focus/visibilitychange/pageshow are the same "the window came back" event;
  // they must not fan out into duplicate authoritative request bursts, while a
  // stale socket must still reconnect.

  it('absorbs a duplicate focus/visibility recovery inside the coalescing window', async () => {
    vi.useFakeTimers();
    apiMock.fetchSessions.mockResolvedValue([
      mk('B', 'B', { history: [msg('user', 'u1')], historyTotal: 1 }),
      mk('A', 'A', { history: [msg('user', 'u0')] }),
    ]);
    apiMock.fetchSessionHistory.mockResolvedValue({
      history: [msg('user', 'u0')], total: 1, hasMore: false, start: 0,
    });
    renderHook(() => useWebSocket());
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    const flush = async () => {
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    };

    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      vi.advanceTimersByTime(100);
      await flush();
    });
    expect(apiMock.fetchSessions).toHaveBeenCalledTimes(2); // initial load + recovery

    await act(async () => {
      // Same resume, a little later than the debounce but inside the window.
      document.dispatchEvent(new Event('visibilitychange'));
      vi.advanceTimersByTime(100);
      await flush();
    });
    // Duplicate signal folded into the recovery that already ran — no second burst.
    expect(apiMock.fetchSessions).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it('runs a later recovery once the coalescing window has elapsed', async () => {
    vi.useFakeTimers();
    apiMock.fetchSessions.mockResolvedValue([mk('A', 'A')]);
    apiMock.fetchSessionHistory.mockResolvedValue({
      history: [], total: 0, hasMore: false, start: 0,
    });
    renderHook(() => useWebSocket());
    const flush = async () => {
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    };

    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      vi.advanceTimersByTime(100);
      await flush();
    });
    expect(apiMock.fetchSessions).toHaveBeenCalledTimes(2);

    await act(async () => {
      vi.advanceTimersByTime(600); // outside RECOVERY_COALESCE_MS
      window.dispatchEvent(new Event('focus'));
      vi.advanceTimersByTime(100);
      await flush();
    });
    // A genuinely new resume is not permanently suppressed.
    expect(apiMock.fetchSessions).toHaveBeenCalledTimes(3);
    vi.useRealTimers();
  });

  it('never absorbs duplicate signals while the socket is stale (disconnect recovery preserved)', () => {
    vi.useFakeTimers();
    wsMock.isConnectionFresh.mockReturnValue(false);
    apiMock.fetchSessions.mockResolvedValue([mk('A', 'A')]);
    renderHook(() => useWebSocket());
    wsMock.reconnect.mockClear();
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });

    act(() => {
      window.dispatchEvent(new Event('focus'));
      vi.advanceTimersByTime(100);
    });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
      vi.advanceTimersByTime(100);
    });

    // Stale socket is never absorbed: each recovery still attempts reconnect,
    // and the open handler (not the recovery) owns the HTTP refresh.
    expect(wsMock.reconnect).toHaveBeenCalled();
    expect(apiMock.fetchSessions).toHaveBeenCalledTimes(1); // initial load only
    vi.useRealTimers();
  });

  it('drops recovery history that completes after the selected session changes', async () => {
    let resolveHistory!: (value: unknown) => void;
    apiMock.fetchSessionHistory.mockReturnValueOnce(new Promise((resolve) => { resolveHistory = resolve; }));
    const recovery = useSessionStore.getState().refreshCurrentSessionHistory();
    useSessionStore.setState({
      currentSessionId: 'B',
      currentMessages: [msg('user', 'new-session')],
    });
    resolveHistory({ history: [msg('assistant', 'old-session')], total: 1, hasMore: false, start: 0 });
    await recovery;
    expect(useSessionStore.getState().currentSessionId).toBe('B');
    expect(useSessionStore.getState().currentMessages).toEqual([msg('user', 'new-session')]);
  });

  it('requests pending native interactions when the singleton is already open', () => {
    renderHook(() => useWebSocket());

    const syncCalls = wsMock.send.mock.calls.filter(
      ([payload]) => (payload as { type?: string }).type === 'sync_interactive',
    );
    expect(syncCalls).toHaveLength(1);
  });

  it('sends sync_interactive at most once for one socket generation during open/mount race', () => {
    renderHook(() => useWebSocket());

    // The mock models the real singleton being OPEN before mount, followed by
    // its already-registered open callback running in the same turn.
    act(() => {
      wsMock.trigger('open', { type: 'open' });
    });

    expect(wsMock.sendInteractiveSync).toHaveBeenCalledTimes(1);
  });

  it('keeps two hook mounts on one socket generation to one interactive replay frame', () => {
    renderHook(() => useWebSocket());
    renderHook(() => useWebSocket());

    const syncCalls = wsMock.send.mock.calls.filter(
      ([payload]) => (payload as { type?: string }).type === 'sync_interactive',
    );
    expect(syncCalls).toHaveLength(1);
  });

  it('does not resync native interactions after the authoritative snapshot callback', () => {
    renderHook(() => useWebSocket());

    act(() => {
      wsMock.trigger('resync.snapshot', {
        type: 'resync.snapshot', sessions: [], workers: [], eventSeq: 81512,
      });
    });

    expect(wsMock.sendInteractiveSync).toHaveBeenCalledTimes(1);
  });

  it('lets resync_required send a snapshot without another interactive replay', () => {
    renderHook(() => useWebSocket());

    act(() => {
      wsMock.trigger('resync_required', { type: 'resync_required', reason: 'source_cursor_gap' });
    });

    expect(wsMock.sendInteractiveSync).toHaveBeenCalledTimes(1);
    const resyncCalls = wsMock.send.mock.calls.filter(
      ([payload]) => (payload as { type?: string }).type === 'resync',
    );
    expect(resyncCalls).toHaveLength(2); // initial handshake + explicit gap recovery
  });

  it('applies session rename/update payloads before the debounced snapshot', () => {
    renderHook(() => useWebSocket());

    act(() => {
      wsMock.trigger('session.renamed', {
        type: 'session.renamed',
        sessionId: 'A',
        name: 'renamed immediately',
        session: { id: 'A', name: 'renamed immediately', historyTotal: 4 },
      });
      wsMock.trigger('session.updated', {
        type: 'session.updated',
        sessionId: 'A',
        session: { id: 'A', lastMessage: 'updated immediately', historyTotal: 5 },
      });
    });

    expect(useSessionStore.getState().sessions.find((s) => s.id === 'A')).toMatchObject({
      name: 'renamed immediately',
      lastMessage: 'updated immediately',
      historyTotal: 5,
    });
  });

  it('does not starve authoritative status recovery during sustained session traffic', async () => {
    vi.useFakeTimers();
    apiMock.fetchSessions.mockResolvedValue([mk('A', 'A', { workerStatus: 'idle' })]);
    renderHook(() => useWebSocket());
    await act(async () => { await Promise.resolve(); });
    apiMock.fetchSessions.mockClear();
    for (let index = 0; index < 10; index += 1) {
      await act(async () => {
        wsMock.trigger('session.updated', { type: 'session.updated', sessionId: 'B', session: { name: `B-${index}` } });
        await vi.advanceTimersByTimeAsync(100);
      });
    }
    expect(apiMock.fetchSessions).toHaveBeenCalled();
    expect(useSessionStore.getState().sessions.find(s => s.id === 'A')?.workerStatus).toBe('idle');
  });

  it('refreshes selected history when its summary advances without a result frame', async () => {
    vi.useFakeTimers();
    renderHook(() => useWebSocket());
    apiMock.fetchSessionHistory.mockResolvedValue({ history: [msg('user', 'u0'), msg('assistant', 'persisted answer')], total: 2, start: 0, hasMore: false, historyEpoch: 'A-history', historyRevision: 2 });
    act(() => wsMock.trigger('session.updated', { type: 'session.updated', sessionId: 'A', session: { lastMessage: 'persisted answer', historyTotal: 2, historyEpoch: 'A-history', historyRevision: 2 } }));
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(apiMock.fetchSessionHistory).toHaveBeenCalledWith('A', 0, 50);
    expect(useSessionStore.getState().currentMessages.at(-1)?.content).toBe('persisted answer');
  });

  it.each(['codex', 'cbc'])('hydrates %s history even when an earlier summary already has the same native revision', async (adapter) => {
    vi.useFakeTimers();
    useSessionStore.setState({ sessions: [mk('A', 'A', { adapter, history: [], historyTotal: 2,
      historyEpoch: 'native', historyRevision: 2 })] });
    renderHook(() => useWebSocket());
    apiMock.fetchSessionHistory.mockResolvedValue({ history: [msg('user', 'native input'), msg('assistant', 'native answer')],
      total: 2, start: 0, hasMore: false, historyEpoch: 'native', historyRevision: 2 });
    act(() => wsMock.trigger('session.updated', { type: 'session.updated', sessionId: 'A', session: {
      historyTotal: 2, historyEpoch: 'native', historyRevision: 2 } }));
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(apiMock.fetchSessionHistory).toHaveBeenCalledWith('A', 0, 50);
    expect(useSessionStore.getState().currentMessages.map(row => row.content)).toEqual(['native input', 'native answer']);
  });

  it('hydrates an empty canonical window despite an equal summary revision', async () => {
    vi.useFakeTimers();
    useSessionStore.setState({ sessions: [mk('A', 'A', { history: [], historyTotal: 2,
      historyEpoch: 'native-empty', historyRevision: 2 })] });
    useSessionStore.getState().applyHistoryPage('A', { history: [], total: 2, start: 2,
      hasMore: true, historyEpoch: 'native-empty', historyRevision: 2 });
    useSessionStore.setState({ initialLoading: false });
    renderHook(() => useWebSocket());
    apiMock.fetchSessionHistory.mockResolvedValue({ history: [msg('user', 'native input'), msg('assistant', 'native answer')],
      total: 2, start: 0, hasMore: false, historyEpoch: 'native-empty', historyRevision: 2 });
    act(() => wsMock.trigger('session.updated', { type: 'session.updated', sessionId: 'A', session: {
      historyTotal: 2, historyEpoch: 'native-empty', historyRevision: 2 } }));
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(useSessionStore.getState().currentMessages.map(row => row.content)).toEqual(['native input', 'native answer']);
  });

  it('finalizes a seq-less report buffer from reconnect execution identity', () => {
    apiMock.fetchSessions.mockImplementation(() => new Promise(() => {}));
    apiMock.fetchSessionHistory.mockImplementation(() => new Promise(() => {}));
    renderHook(() => useWebSocket());
    act(() => {
      wsMock.trigger('worker.status', { type: 'worker.status', sessionId: 'A',
        workerId: 'w1', generation: 1, executionSeq: 2, status: 'running' });
      wsMock.trigger('worker.stream', { type: 'worker.stream', sessionId: 'A',
        workerId: 'w1', generation: 1, executionSeq: 2,
        event: { type: 'assistant', content: 'partial report answer' } });
      wsMock.trigger('resync.snapshot', { type: 'resync.snapshot',
        sessions: [mk('A', 'A', { workerStatus: 'idle', workerId: 'w1',
          workerGeneration: 1, workerExecutionSeq: 2 })],
        workers: [{ sessionId: 'A', workerId: 'w1', generation: 1,
          executionSeq: 2, status: 'idle' }],
        details: { A: { lastResult: { workerId: 'w1', generation: 1,
          executionSeq: 2, terminalKey: 'report', resultCursor: 2,
          status: 'done', result: 'complete report answer',
          historyEpoch: 'report-history', historyRevision: 2 },
          history: [msg('user', 'u0'), msg('assistant', 'complete report answer')],
          historyStart: 0, historyTotal: 2, historyTruncated: false,
          historyEpoch: 'report-history', historyRevision: 2 } },
      });
    });
    expect(useSessionStore.getState().liveStreamBuffers.A).toBeUndefined();
    expect(useSessionStore.getState().currentMessages.filter(m => m.role === 'assistant')
      .map(m => m.content)).toEqual(['complete report answer']);
  });

  it('renders authoritative snapshot status and history before slow HTTP fallback completes', () => {
    apiMock.fetchSessions.mockImplementation(() => new Promise(() => {}));
    apiMock.fetchSessionHistory.mockImplementation(() => new Promise(() => {}));
    renderHook(() => useWebSocket());
    act(() => wsMock.trigger('resync.snapshot', {
      type: 'resync.snapshot', sessions: [mk('A', 'A', { workerStatus: 'idle', lastLegalWorkerState: 'idle', workerGeneration: 1, workerTaskSeq: 1 })],
      workers: [{ sessionId: 'A', workerId: 'w1', generation: 1, taskSeq: 1, status: 'idle' }],
      details: { A: { history: [msg('user', 'u0'), msg('assistant', 'snapshot answer')], historyStart: 0, historyTotal: 2, historyTruncated: false, historyEpoch: 'snapshot', historyRevision: 1 } },
    }));
    expect(useSessionStore.getState().sessions.find(s => s.id === 'A')?.workerStatus).toBe('idle');
    expect(useSessionStore.getState().currentMessages.at(-1)?.content).toBe('snapshot answer');
    expect(apiMock.fetchSessionHistory).not.toHaveBeenCalled();
  });

  it('rebuilds additive live output once when a delta overtakes the initial snapshot', () => {
    useSessionStore.setState({ sessions: [mk('A', 'A', { history: [], historyTotal: 0 })] });
    apiMock.fetchSessions.mockImplementation(() => new Promise(() => {}));
    apiMock.fetchSessionHistory.mockImplementation(() => new Promise(() => {}));
    renderHook(() => useWebSocket());
    const scope = { sessionId: 'A', workerId: 'w1', generation: 1, taskSeq: 1, executionSeq: 2 };
    const frame = (text: string, eventSeq: number) => ({
      ...scope, type: 'worker.stream', serverEpoch: 'boot', eventSeq,
      event: { type: 'assistant', delta: true, message: { content: [{ type: 'text', text }] } },
    });
    const snapshot = {
      type: 'resync.snapshot', serverEpoch: 'boot', eventSeq: 3,
      workers: [{ ...scope, status: 'running', executionHistoryStart: 12 }],
      liveOutput: { A: [frame('prefix ', 1), frame('seen', 2)] },
    };
    act(() => wsMock.trigger('worker.stream', frame('seen', 2)));
    act(() => wsMock.trigger('resync.snapshot', snapshot));
    act(() => wsMock.trigger('resync.snapshot', snapshot));
    act(() => wsMock.trigger('worker.stream', frame(' once', 4)));
    expect(useSessionStore.getState().liveStreamBuffers.A?.messages.map(row => row.content))
      .toEqual(['prefix seen once']);
    act(() => useSessionStore.getState().applyHistoryPage('A', {
      history: [msg('assistant', 'older answer'), msg('user', 'active prompt')],
      start: 11, total: 13, hasMore: true, historyEpoch: 'history', historyRevision: 1,
    }));
    expect(useSessionStore.getState().currentMessages.map(row => row.content))
      .toEqual(['older answer', 'active prompt', 'prefix seen once']);
    act(() => wsMock.trigger('resync.snapshot', {
      ...snapshot, eventSeq: 5,
      liveOutput: { A: [{ ...frame('old worker', 1), generation: 0 }] },
    }));
    expect(useSessionStore.getState().liveStreamBuffers.A?.messages.map(row => row.content))
      .toEqual(['prefix seen once']);
  });

  it('keeps one list request in flight and retains one follow-up during bursts', async () => {
    vi.useFakeTimers();
    apiMock.fetchSessions.mockResolvedValue([mk('A', 'A')]);
    renderHook(() => useWebSocket());
    await act(async () => { await Promise.resolve(); });
    let resolve!: (sessions: Session[]) => void;
    apiMock.fetchSessions.mockClear().mockImplementation(() => new Promise<Session[]>(done => { resolve = done; }));
    for (let index = 0; index < 12; index += 1) {
      await act(async () => {
        wsMock.trigger('session.updated', { type: 'session.updated', sessionId: 'B', session: { name: `B-${index}` } });
        await vi.advanceTimersByTimeAsync(100);
      });
    }
    expect(apiMock.fetchSessions).toHaveBeenCalledTimes(1);
    await act(async () => { resolve([mk('A', 'A', { workerStatus: 'idle' })]); await vi.advanceTimersByTimeAsync(300); });
    expect(apiMock.fetchSessions).toHaveBeenCalledTimes(2);
  });

  it('does not refresh the wrong history after selection changes during coalescing', async () => {
    vi.useFakeTimers();
    renderHook(() => useWebSocket());
    act(() => {
      wsMock.trigger('session.updated', { type: 'session.updated', sessionId: 'A', session: { historyTotal: 2 } });
      useSessionStore.setState({ currentSessionId: 'B' });
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(apiMock.fetchSessionHistory).not.toHaveBeenCalled();
  });

  it('starts the first summary and history reads without spending their cooldown budgets', async () => {
    vi.useFakeTimers();
    apiMock.fetchSessions.mockResolvedValue([mk('A', 'A')]);
    apiMock.fetchSessionHistory.mockResolvedValue({ history: [msg('user', 'u0'), msg('assistant', 'fresh')], start: 0, total: 2, hasMore: false, historyEpoch: 'leading', historyRevision: 2 });
    renderHook(() => useWebSocket());
    await act(async () => { await Promise.resolve(); });
    apiMock.fetchSessions.mockClear();
    act(() => wsMock.trigger('session.updated', { type: 'session.updated', sessionId: 'A', session: { historyTotal: 2 } }));
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(apiMock.fetchSessions).toHaveBeenCalledTimes(1);
    expect(apiMock.fetchSessionHistory).toHaveBeenCalledTimes(1);
    expect(useSessionStore.getState().currentMessages.at(-1)?.content).toBe('fresh');
  });

  it('keeps summary request starts at least 300ms apart under continuous traffic', async () => {
    vi.useFakeTimers();
    apiMock.fetchSessions.mockResolvedValue([mk('A', 'A')]);
    renderHook(() => useWebSocket());
    await act(async () => { await Promise.resolve(); });
    const starts: number[] = [];
    apiMock.fetchSessions.mockImplementation(async () => { starts.push(Date.now()); return [mk('A', 'A')]; });
    for (let index = 0; index < 40; index += 1) {
      await act(async () => {
        wsMock.trigger('session.updated', { type: 'session.updated', sessionId: 'B', session: { name: 'traffic' } });
        await vi.advanceTimersByTimeAsync(25);
      });
    }
    expect(starts.length).toBe(4);
    expect(starts.slice(1).every((time, index) => time - starts[index]! >= 300)).toBe(true);
  });

  it('applies shared pin snapshots immediately and ignores stale revisions', () => {
    renderHook(() => useWebSocket());

    act(() => {
      wsMock.trigger('session.pinsUpdated', {
        type: 'session.pinsUpdated',
        pinRevision: 3,
        sessionIds: ['A'],
      });
    });

    expect(useSessionStore.getState().sessions.map((session) => [
      session.id, session.pinned, session.pinOrder, session.pinRevision,
    ])).toEqual([
      ['B', false, null, 3],
      ['A', true, 0, 3],
    ]);

    act(() => {
      wsMock.trigger('session.pinsUpdated', {
        type: 'session.pinsUpdated',
        pinRevision: 2,
        sessionIds: ['B'],
      });
    });

    expect(useSessionStore.getState().sessions.map((session) => [
      session.id, session.pinned, session.pinOrder, session.pinRevision,
    ])).toEqual([
      ['B', false, null, 3],
      ['A', true, 0, 3],
    ]);
  });

  it('keeps the selected transcript through summary backfill, live events, and delayed history', async () => {
    vi.useFakeTimers();
    const history = Array.from({ length: 12 }, (_, index) => msg(
      index % 2 === 0 ? 'user' : 'assistant',
      `old-${index}`,
    ));
    const selected = mk('A', 'A', {
      history,
      historyStart: 0,
      historyTotal: history.length,
      historyEpoch: 'new-epoch',
      historyRevision: 10,
      workerStatus: 'running',
      workerId: 'w1',
    });
    const other = mk('B', 'B', { history: [msg('user', 'other')] });
    useSessionStore.setState({
      sessions: [selected, other],
      currentSessionId: 'A',
      currentMessages: history.slice(),
      sessionTranscripts: {},
      _historyRefreshSeq: {},
      _selectionSeq: {},
    });

    // The hook's initial list load is a real summary shape: no history rows.
    apiMock.fetchSessions.mockResolvedValueOnce([
      mk('A', 'A', {
        history: [],
        historyTotal: history.length,
        historyEpoch: 'new-epoch',
        historyRevision: 10,
      }),
      other,
    ]);
    renderHook(() => useWebSocket());
    await act(async () => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });

    let resolveSummary!: (sessions: Session[]) => void;
    apiMock.fetchSessions.mockImplementationOnce(
      () => new Promise<Session[]>((resolve) => { resolveSummary = resolve; }),
    );
    let resolveHistory!: (page: unknown) => void;
    apiMock.fetchSessionHistory.mockImplementationOnce(
      () => new Promise((resolve) => { resolveHistory = resolve; }),
    );

    act(() => {
      // This is the optimistic user row created by the send transaction.
      useSessionStore.getState().appendLocalMessage('A', {
        role: 'user',
        content: 'just sent',
      });
      wsMock.trigger('worker.stream', {
        type: 'worker.stream',
        sessionId: 'A',
        workerId: 'w1',
        generation: 1,
        taskSeq: 1,
        event: {
          type: 'assistant',
          message: { content: [{ type: 'thinking', thinking: 'thinking now' }] },
        },
      });
      wsMock.trigger('worker.stream', {
        type: 'worker.stream',
        sessionId: 'A',
        workerId: 'w1',
        generation: 1,
        taskSeq: 1,
        event: {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'streamed answer' }] },
        },
      });
    });

    const delayedHistory = useSessionStore.getState().refreshCurrentSessionHistory();
    act(() => {
      wsMock.trigger('worker.result', {
        type: 'worker.result',
        sessionId: 'A',
        workerId: 'w1',
        generation: 1,
        taskSeq: 1,
        status: 'done',
        result: 'final answer',
      });
      wsMock.trigger('worker.status', {
        type: 'worker.status',
        sessionId: 'A',
        workerId: 'w1',
        generation: 1,
        taskSeq: 1,
        status: 'idle',
      });
      wsMock.trigger('session.summaryBackfillCompleted', {
        type: 'session.summaryBackfillCompleted',
      });
      wsMock.trigger('session.updated', {
        type: 'session.updated',
        sessionId: 'A',
        session: { id: 'A', summaryRevision: 11 },
      });
    });

    const beforeRefresh = useSessionStore.getState().currentMessages.map((message) => ({
      role: message.role,
      content: message.content,
    }));
    expect(beforeRefresh.some((message) => message.content === 'just sent')).toBe(true);
    expect(beforeRefresh.some((message) => message.content === 'old-0')).toBe(true);

    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });
    expect(resolveSummary).toBeTypeOf('function');

    // This is the real summary shape: it carries metadata but no history.
    // The delayed history response below is an older window from another
    // epoch with an equal revision (the ambiguous legacy shape); it must not
    // replace the selected transcript after the summary refresh.
    resolveSummary([
      mk('A', 'A', {
        history: [],
        historyTotal: history.length + 2,
        historyEpoch: 'new-epoch',
        historyRevision: 10,
      }),
      other,
    ]);
    await act(async () => {
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });

    // This is an older response from the refresh that was already in flight.
    resolveHistory({
      history: history.slice(-2),
      start: history.length - 2,
      total: history.length,
      hasMore: true,
      historyEpoch: 'old-epoch',
      historyRevision: 10,
    });
    await act(async () => { await delayedHistory; });

    expect(useSessionStore.getState().currentMessages.map((message) => ({
      role: message.role,
      content: message.content,
    }))).toEqual(beforeRefresh);

    // Switching away and back must not be the operation that restores the
    // rows. A fresh authoritative page is supplied only to prove convergence.
    apiMock.fetchSessionHistory.mockResolvedValueOnce({
      history: [
        ...history,
        { role: 'user', content: 'just sent' },
        { role: 'thinking', content: 'thinking now' },
        { role: 'assistant', content: 'final answer' },
      ],
      start: 0,
      total: history.length + 3,
      hasMore: false,
      historyEpoch: 'new-epoch',
      historyRevision: 12,
    });
    act(() => {
      useSessionStore.setState({ currentSessionId: 'B', currentMessages: other.history });
    });
    await act(async () => {
      await useSessionStore.getState().selectSession('A');
    });
    expect(useSessionStore.getState().currentMessages.map((message) => ({
      role: message.role,
      content: message.content,
    }))).toEqual(beforeRefresh);
  });

  it('does not feed a partial compatibility history carried by summary into the selected chat', async () => {
    vi.useFakeTimers();
    const history = Array.from({ length: 8 }, (_, index) => msg(
      index % 2 === 0 ? 'user' : 'assistant',
      `history-${index}`,
    ));
    const selected = mk('A', 'A', {
      history,
      historyStart: 0,
      historyTotal: history.length,
      historyEpoch: 'epoch-current',
      historyRevision: 20,
    });
    const other = mk('B', 'B');
    useSessionStore.setState({
      sessions: [selected, other],
      currentSessionId: 'A',
      currentMessages: history.slice(),
      sessionTranscripts: {},
    });
    apiMock.fetchSessions.mockResolvedValueOnce([
      mk('A', 'A', {
        history: [],
        historyTotal: history.length,
        historyEpoch: 'epoch-current',
        historyRevision: 20,
      }),
      other,
    ]);
    renderHook(() => useWebSocket());
    await act(async () => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });

    let resolveSummary!: (sessions: Session[]) => void;
    apiMock.fetchSessions.mockImplementationOnce(
      () => new Promise<Session[]>((resolve) => { resolveSummary = resolve; }),
    );
    act(() => {
      wsMock.trigger('session.summaryBackfillCompleted', {
        type: 'session.summaryBackfillCompleted',
      });
    });
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });

    resolveSummary([
      mk('A', 'A', {
        history: history.slice(-2),
        historyStart: history.length - 2,
        historyTotal: history.length,
        historyEpoch: 'epoch-compat-tail',
        historyRevision: 21,
      }),
      other,
    ]);
    await act(async () => {
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });

    expect(useSessionStore.getState().currentMessages.map((message) => message.content))
      .toEqual(history.map((message) => message.content));
  });

  it('routes Claude permission requests and removes them after resolution', () => {
    useUIStore.setState({ approvalRequests: [] });
    renderHook(() => useWebSocket());

    act(() => {
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        event: {
          type: 'approval.request',
          method: 'claude/permission',
          request_id: 'claude-request-1',
          params: { tool_name: 'Bash', input: { command: 'git status' } },
        },
      });
    });

    expect(useUIStore.getState().approvalRequests).toEqual([{
      sessionId: 'A',
      workerId: 'w1',
      requestId: 'claude-request-1',
      method: 'claude/permission',
      params: { tool_name: 'Bash', input: { command: 'git status' } },
    }]);

    act(() => {
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        event: { type: 'claude.permission_resolved', request_id: 'claude-request-1' },
      });
    });
    expect(useUIStore.getState().approvalRequests).toEqual([]);
  });

  it('keeps native Codex waiting status available to the active worker', () => {
    renderHook(() => useWebSocket());

    act(() => {
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        event: {
          type: 'codex.thread_status',
          native_status: {
            type: 'active', activeFlags: ['waitingOnApproval'],
          },
        },
      });
    });

    expect(useWorkerStore.getState().workers.A?.nativeStatus).toEqual({
      type: 'active', activeFlags: ['waitingOnApproval'],
    });
  });

  it('keeps a native system error status and its summary visible to the toolbar', () => {
    renderHook(() => useWebSocket());

    act(() => {
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        event: {
          type: 'codex.thread_status',
          native_status: { type: 'systemError', message: 'server disconnected' },
        },
      });
    });

    expect(useWorkerStore.getState().workers.A?.nativeStatus).toEqual({
      type: 'systemError', message: 'server disconnected',
    });
  });

  it('keeps the latest native Codex token usage available to the active worker', () => {
    renderHook(() => useWebSocket());

    act(() => {
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        event: {
          type: 'codex.token_usage',
          token_usage: {
            last: { totalTokens: 150 },
            total: { totalTokens: 150 },
            modelContextWindow: 4096,
          },
        },
      });
    });

    expect(useWorkerStore.getState().workers.A?.nativeUsage).toEqual({
      last: { totalTokens: 150 },
      total: { totalTokens: 150 },
      modelContextWindow: 4096,
    });
  });

  it('keeps native Codex account rate limits available to the active worker', () => {
    renderHook(() => useWebSocket());

    act(() => {
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        event: {
          type: 'codex.rate_limits',
          rate_limits: {
            primary: { usedPercent: 25 },
            secondary: { usedPercent: 5 },
          },
        },
      });
    });

    expect(useWorkerStore.getState().workers.A?.nativeRateLimits).toEqual({
      primary: { usedPercent: 25 },
      secondary: { usedPercent: 5 },
    });
  });

  it('renders and replaces native Codex turn plans and aggregate diffs', () => {
    renderHook(() => useWebSocket());

    act(() => {
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        event: {
          type: 'codex.plan', item_id: 'plan:turn-1', delta: true, replace: true,
          explanation: 'Working',
          plan: [
            { step: 'Inspect', status: 'completed' },
            { step: 'Fix', status: 'inProgress' },
          ],
        },
      });
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        event: {
          type: 'codex.plan', item_id: 'plan:turn-1', delta: true, replace: true,
          plan: [{ step: 'Fix', status: 'completed' }],
        },
      });
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        event: {
          type: 'codex.diff', item_id: 'diff:turn-1', delta: true, replace: true,
          diff: '--- a/file\n+++ b/file\n+new',
        },
      });
    });

    expect(useSessionStore.getState().currentMessages).toEqual([
      { role: 'thinking', content: '[x] Fix', nativeItemId: 'plan:turn-1', nativeAggregate: 'plan' },
      {
        role: 'tool',
        content: 'CodexDiff({"diff":"--- a/file\\n+++ b/file\\n+new"})',
        nativeItemId: 'diff:turn-1',
        nativeAggregate: 'diff',
      },
    ]);
  });

  it('retires aggregate plan/diff across two DONE boundaries and rejects their late replay', () => {
    renderHook(() => useWebSocket());
    for (const taskSeq of [31, 32]) {
      const scope = { sessionId: 'A', workerId: 'w1', generation: 0, taskSeq, executionSeq: taskSeq };
      act(() => {
        wsMock.trigger('worker.status', { ...scope, type: 'worker.status', status: 'running' });
        wsMock.trigger('worker.stream', { ...scope, type: 'worker.stream', event: {
          type: 'codex.plan', item_id: `plan:turn-${taskSeq}`, delta: true, replace: true,
          plan: [{ step: 'Inspect', status: 'completed' }],
        } });
        wsMock.trigger('worker.stream', { ...scope, type: 'worker.stream', event: {
          type: 'assistant', item_id: `body-${taskSeq}`, final: true,
          message: { content: [{ type: 'text', text: `answer-${taskSeq}` }] },
        } });
        wsMock.trigger('worker.stream', { ...scope, type: 'worker.stream', event: {
          type: 'codex.diff', item_id: `diff:turn-${taskSeq}`, delta: true, replace: true, diff: '+change',
        } });
      });
      expect(useSessionStore.getState().currentMessages.some(m => m.nativeItemId === `diff:turn-${taskSeq}`)).toBe(true);
      act(() => {
        wsMock.trigger('worker.result', { ...scope, type: 'worker.result',
          status: 'done', result: `answer-${taskSeq}`, terminalKey: `seq:${taskSeq}` });
        wsMock.trigger('worker.stream', { ...scope, type: 'worker.stream', event: {
          type: 'codex.diff', item_id: `diff:turn-${taskSeq}`, delta: true, replace: true, diff: '+late echo',
        } });
      });
      const messages = useSessionStore.getState().currentMessages;
      expect(messages.some(m => m.nativeAggregate)).toBe(false);
      expect(messages.filter(m => m.content === `answer-${taskSeq}`)).toHaveLength(1);
      expect(messages.at(-1)?.content).toContain('[DONE]');
    }
  });

  it('surfaces native Codex turn errors immediately without adding a fake chat message', () => {
    renderHook(() => useWebSocket());

    act(() => {
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        event: {
          type: 'codex.turn_error',
          error_text: 'upstream unavailable',
          error: { code: 'unavailable' },
        },
      });
    });

    expect(useUIStore.getState().toastQueue.at(-1)?.message)
      .toBe('Codex: upstream unavailable');
    expect(useSessionStore.getState().currentMessages).toEqual([]);
  });

  it('suppresses Codex warning Toasts when the notification setting is disabled', () => {
    useAppSettingsStore.getState().setCodexWarningToast(false);
    renderHook(() => useWebSocket());

    act(() => {
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        event: {
          type: 'codex.turn_error',
          error_text: 'upstream unavailable',
        },
      });
    });

    expect(useUIStore.getState().toastQueue).toEqual([]);
  });

  it('surfaces Codex MCP startup failures without surfacing ready notifications', () => {
    renderHook(() => useWebSocket());

    act(() => {
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        event: {
          type: 'codex.mcp_status',
          mcp_status: { name: 'pan', status: 'ready' },
        },
      });
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        event: {
          type: 'codex.mcp_status',
          mcp_status: { name: 'pan', status: 'failed', error: 'offline' },
        },
      });
    });

    expect(useUIStore.getState().toastQueue.at(-1)?.message)
      .toBe('Codex MCP pan: offline');
  });

  it('appends a re-authorization hint to Codex MCP auth failures', () => {
    renderHook(() => useWebSocket());

    act(() => {
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        event: {
          type: 'codex.mcp_status',
          mcp_status: { name: 'notion', status: 'failed', error: 'Unauthorized' },
        },
      });
    });

    expect(useUIStore.getState().toastQueue.at(-1)?.message).toBe(
      'Codex MCP notion: Unauthorized'
      + ' —— 授权失效可运行 python scripts/notion_auth.py 重新授权',
    );
  });

  it('keeps non-notion MCP auth failures free of the re-authorization hint', () => {
    renderHook(() => useWebSocket());

    act(() => {
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        event: {
          type: 'codex.mcp_status',
          mcp_status: { name: 'some-other-mcp', status: 'failed', error: 'Unauthorized' },
        },
      });
    });

    expect(useUIStore.getState().toastQueue.at(-1)?.message)
      .toBe('Codex MCP some-other-mcp: Unauthorized');
  });

  it('keeps the stdio notion variant free of the OAuth re-auth hint', () => {
    renderHook(() => useWebSocket());

    act(() => {
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        event: {
          type: 'codex.mcp_status',
          // notion-stdio 用静态 NOTION_TOKEN，跑 notion_auth.py 治不了它的病
          mcp_status: { name: 'notion-stdio', status: 'failed', error: 'Unauthorized' },
        },
      });
    });

    expect(useUIStore.getState().toastQueue.at(-1)?.message)
      .toBe('Codex MCP notion-stdio: Unauthorized');
  });

  it('surfaces native Codex model reroutes on the active session', () => {
    renderHook(() => useWebSocket());

    act(() => {
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        event: {
          type: 'codex.model_rerouted',
          model_rerouted: {
            fromModel: 'gpt-a', toModel: 'gpt-b', reason: 'highRiskCyberActivity',
          },
        },
      });
    });

    expect(useUIStore.getState().toastQueue.at(-1)?.message)
      .toBe('Codex switched model: gpt-a → gpt-b (highRiskCyberActivity)');
  });

  it('updates a background session card in-place on worker.result', () => {
    renderHook(() => useWebSocket());

    act(() => {
      wsMock.trigger('worker.result', {
        type: 'worker.result',
        sessionId: 'B',
        workerId: 'w1',
        status: 'done',
        result: 'reply',
      });
    });

    const s = useSessionStore.getState().sessions.find((x) => x.id === 'B');
    // handleWorkerUpdate → card dot idle immediately
    expect(s?.workerStatus).toBe('idle');
    // applyResultToSession → card summary / historyTotal updated immediately
    expect(s?.history.map((m) => m.content)).toEqual(['u1', 'reply']);
    expect(s?.historyTotal).toBe(2);
    expect(s?.lastResult?.status).toBe('done');
    expect(s?.lastResult?.result).toBe('reply');
    // result for a non-current session must not pollute the chat pane
    expect(useSessionStore.getState().currentMessages).toEqual([]);
  });

  it('constructs a browser Notification from a granted Pan completion payload without requesting permission', () => {
    const BrowserNotification = vi.fn();
    Object.defineProperty(BrowserNotification, 'permission', { value: 'granted', configurable: true });
    vi.stubGlobal('Notification', BrowserNotification);
    renderHook(() => useWebSocket());

    act(() => {
      wsMock.trigger('worker.result', {
        type: 'worker.result', sessionId: 'A', workerId: 'w1', status: 'done', result: 'reply',
        notification: { title: 'Pan: demo completed', body: 'reply', browser: true },
      });
    });

    expect(BrowserNotification).toHaveBeenCalledWith('Pan: demo completed', { body: 'reply' });
    expect(BrowserNotification).not.toHaveProperty('requestPermission');
    vi.unstubAllGlobals();
  });

  it('keeps source notification independent from a delayed durable error terminal', async () => {
    vi.useFakeTimers();
    const BrowserNotification = vi.fn();
    Object.defineProperty(BrowserNotification, 'permission', { value: 'granted', configurable: true });
    vi.stubGlobal('Notification', BrowserNotification);
    sourceNoticeMock.mockReset().mockResolvedValue({ title: 'Pan: New error', body: 'capacity', sessionId: 'A', source: 'newError' });
    const body: Message = { role: 'assistant', content: 'original body', messageId: 'body-1' };
    const error: Message = { role: 'terminal', kind: 'terminal', content: '', messageId: 'terminal:1',
      terminal: { eventId: 'terminal:1', terminalKey: 'seq:1', status: 'error', occurredAt: '2026-10-27T00:00:00Z',
        order: 1, anchorMessageId: 'body-1', taskId: null, taskSeq: 1, executionSeq: 1, workerId: 'w1', generation: 1,
        error: { code: 429, source: 'cli.error', message: 'capacity' } } };
    apiMock.fetchSessionHistory.mockResolvedValue({ history: [body, error], total: 2, start: 0,
      hasMore: false, historyEpoch: 'coexist', historyRevision: 2 });
    renderHook(() => useWebSocket());
    try {
      await act(async () => {
        wsMock.trigger('notification.source', { type: 'notification.source', notificationId: 'notice-one' });
        wsMock.trigger('notification.source', { type: 'notification.source', notificationId: 'notice-one' });
        wsMock.trigger('worker.result', { type: 'worker.result', sessionId: 'A', workerId: 'w1', generation: 1,
          taskSeq: 1, status: 'error', result: 'capacity', historyTerminalId: 'terminal:1',
          historyEpoch: 'coexist', historyRevision: 2 });
        await vi.advanceTimersByTimeAsync(350);
      });
      expect(sourceNoticeMock).toHaveBeenCalledTimes(1);
      expect(sourceNoticeMock).toHaveBeenCalledWith('/api/notifications/browser-events/notice-one');
      expect(BrowserNotification).toHaveBeenCalledTimes(1);
      expect(BrowserNotification).toHaveBeenCalledWith('Pan: New error', { body: 'capacity', tag: 'pan-event-notice-one' });
      expect(useSessionStore.getState().currentMessages).toEqual([body, error]);
      expect(useSessionStore.getState().currentMessages.some(row => row.content.includes('[ERROR]'))).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // NOTE: this must stay the FIRST click-flow test in this file — it holds the
  // (still unresolved) '@/router' module open via the import gate; later tests
  // reuse the cached module and cannot observe an import window.
  it('late import/navigation completion never overrides a user selection made while the lazy import was pending', async () => {
    armRouterImportGate();
    let releaseNavigate: (() => void) | undefined;
    routerMock.navigate.mockImplementationOnce(
      () => new Promise<void>((resolve) => { releaseNavigate = resolve; }),
    );
    const BrowserNotification = vi.fn();
    Object.defineProperty(BrowserNotification, 'permission', { value: 'granted', configurable: true });
    vi.stubGlobal('Notification', BrowserNotification);
    apiMock.fetchSessionHistory.mockResolvedValue({
      history: [], total: 0, hasMore: false, start: 0,
    });
    renderHook(() => useWebSocket());

    act(() => {
      wsMock.trigger('worker.result', {
        type: 'worker.result', sessionId: 'B', workerId: 'w1', status: 'done', result: 'reply',
        notification: { title: 'Pan: B completed', body: 'reply', browser: true },
      });
    });
    act(() => { useSessionStore.setState({ currentSessionId: null }); });
    const instance = BrowserNotification.mock.instances[0] as
      { onclick: null | ((event: Event) => void) };

    act(() => { instance.onclick?.(new Event('click')); });
    await flushMicrotasks(); // lookup done; the flow is parked on the gated import

    // The user takes over while the lazy router import is still unresolved.
    await act(async () => { await useSessionStore.getState().selectSession('A'); });

    releaseRouterImportGate();
    await flushMicrotasks();
    releaseNavigate?.(); // only reached by an implementation that skips the pre-navigate check
    await flushMicrotasks();

    expect(useSessionStore.getState().currentSessionId).toBe('A');
    expect(routerMock.navigate).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('a second notification click wins over an earlier click whose navigation is still settling', async () => {
    const navigateResolvers: Array<() => void> = [];
    routerMock.navigate.mockImplementation(
      () => new Promise<void>((resolve) => { navigateResolvers.push(resolve); }),
    );
    const BrowserNotification = vi.fn();
    const instances: Array<{ onclick: null | ((event: Event) => void) }> = [];
    Object.defineProperty(BrowserNotification, 'permission', { value: 'granted', configurable: true });
    BrowserNotification.mockImplementation(function (this: unknown) {
      instances.push(this as { onclick: null | ((event: Event) => void) });
    });
    vi.stubGlobal('Notification', BrowserNotification);
    apiMock.fetchSessionHistory.mockResolvedValue({
      history: [], total: 0, hasMore: false, start: 0,
    });
    renderHook(() => useWebSocket());

    act(() => {
      wsMock.trigger('worker.result', {
        type: 'worker.result', sessionId: 'B', workerId: 'w1', status: 'done', result: 'rb',
        notification: { title: 'Pan: B completed', body: 'rb', browser: true },
      });
      wsMock.trigger('worker.result', {
        type: 'worker.result', sessionId: 'A', workerId: 'w1', status: 'done', result: 'ra',
        notification: { title: 'Pan: A completed', body: 'ra', browser: true },
      });
    });
    act(() => { useSessionStore.setState({ currentSessionId: null }); });
    const older = instances[0];
    const newer = instances[1];
    if (!older || !newer) throw new Error('expected two notification instances');

    act(() => { older.onclick?.(new Event('click')); }); // intent 1 (session B)
    await vi.waitFor(() => expect(routerMock.navigate).toHaveBeenCalledTimes(1));
    act(() => { newer.onclick?.(new Event('click')); }); // intent 2 (session A)
    await vi.waitFor(() => expect(routerMock.navigate).toHaveBeenCalledTimes(2));

    act(() => { navigateResolvers[0]?.(); }); // the superseded click's navigation settles
    await flushMicrotasks();
    expect(useSessionStore.getState().currentSessionId).toBeNull();

    act(() => { navigateResolvers[1]?.(); }); // the newest click settles
    await vi.waitFor(() => expect(useSessionStore.getState().currentSessionId).toBe('A'));
    vi.unstubAllGlobals();
  });

  it('user re-selecting the starting session during the navigation window still counts as a take-over', async () => {
    const navigateResolvers: Array<() => void> = [];
    routerMock.navigate.mockImplementation(
      () => new Promise<void>((resolve) => { navigateResolvers.push(resolve); }),
    );
    const BrowserNotification = vi.fn();
    Object.defineProperty(BrowserNotification, 'permission', { value: 'granted', configurable: true });
    vi.stubGlobal('Notification', BrowserNotification);
    apiMock.fetchSessionHistory.mockResolvedValue({
      history: [], total: 0, hasMore: false, start: 0,
    });
    renderHook(() => useWebSocket());

    act(() => {
      wsMock.trigger('worker.result', {
        type: 'worker.result', sessionId: 'B', workerId: 'w1', status: 'done', result: 'reply',
        notification: { title: 'Pan: B completed', body: 'reply', browser: true },
      });
    });
    const instance = BrowserNotification.mock.instances[0] as
      { onclick: null | ((event: Event) => void) };
    expect(useSessionStore.getState().currentSessionId).toBe('A');

    act(() => { instance.onclick?.(new Event('click')); });
    await vi.waitFor(() => expect(routerMock.navigate).toHaveBeenCalledTimes(1));

    // The user roams A → B → A while the click's navigation is settling:
    // currentSessionId equals the snapshot again, but a selection generation
    // changed — the late flow must still yield.
    const seqBefore = useSessionStore.getState()._selectionSeq['B'] ?? 0;
    await act(async () => { await useSessionStore.getState().selectSession('B'); });
    await act(async () => { await useSessionStore.getState().selectSession('A'); });
    act(() => { navigateResolvers[0]?.(); });
    await flushMicrotasks();

    expect(useSessionStore.getState().currentSessionId).toBe('A');
    // Only the user's own selection bumped B's generation; the late flow did not.
    expect(useSessionStore.getState()._selectionSeq['B'] ?? 0).toBe(seqBefore + 1);
    vi.unstubAllGlobals();
  });

  it('aborts when the user routes away while the navigation is settling', async () => {
    const navigateResolvers: Array<() => void> = [];
    routerMock.navigate.mockImplementation(
      () => new Promise<void>((resolve) => { navigateResolvers.push(resolve); }),
    );
    const BrowserNotification = vi.fn();
    Object.defineProperty(BrowserNotification, 'permission', { value: 'granted', configurable: true });
    vi.stubGlobal('Notification', BrowserNotification);
    apiMock.fetchSessionHistory.mockResolvedValue({
      history: [], total: 0, hasMore: false, start: 0,
    });
    renderHook(() => useWebSocket());

    act(() => {
      wsMock.trigger('worker.result', {
        type: 'worker.result', sessionId: 'B', workerId: 'w1', status: 'done', result: 'reply',
        notification: { title: 'Pan: B completed', body: 'reply', browser: true },
      });
    });
    act(() => { useSessionStore.setState({ currentSessionId: null }); });
    const instance = BrowserNotification.mock.instances[0] as
      { onclick: null | ((event: Event) => void) };

    act(() => { instance.onclick?.(new Event('click')); });
    await vi.waitFor(() => expect(routerMock.navigate).toHaveBeenCalledTimes(1));

    // The user opens another view (same SPA session) while we settle.
    act(() => { window.history.pushState({}, '', '/jobs'); });
    act(() => { navigateResolvers[0]?.(); });
    await flushMicrotasks();

    expect(useSessionStore.getState().currentSessionId).toBeNull();
    vi.unstubAllGlobals();
  });

  it('clicking a completion notification selects its session and navigates to chat', async () => {
    const BrowserNotification = vi.fn();
    Object.defineProperty(BrowserNotification, 'permission', { value: 'granted', configurable: true });
    vi.stubGlobal('Notification', BrowserNotification);
    apiMock.fetchSessionHistory.mockResolvedValue({
      history: [], total: 0, hasMore: false, start: 0,
    });
    renderHook(() => useWebSocket());

    act(() => {
      wsMock.trigger('worker.result', {
        type: 'worker.result', sessionId: 'B', workerId: 'w1', status: 'done', result: 'reply',
        notification: { title: 'Pan: B completed', body: 'reply', browser: true },
      });
    });

    const instance = BrowserNotification.mock.instances[0] as
      { onclick: null | ((event: Event) => void) };
    expect(typeof instance.onclick).toBe('function');
    expect(useSessionStore.getState().currentSessionId).toBe('A');

    act(() => { instance.onclick?.(new Event('click')); });

    await vi.waitFor(() => {
      expect(useSessionStore.getState().currentSessionId).toBe('B');
      expect(routerMock.navigate).toHaveBeenCalledWith('/');
    });
    expect(useUIStore.getState().toastQueue).toHaveLength(0);
    vi.unstubAllGlobals();
  });

  it('reports deletion only after an authoritative list without the session', async () => {
    const BrowserNotification = vi.fn();
    Object.defineProperty(BrowserNotification, 'permission', { value: 'granted', configurable: true });
    vi.stubGlobal('Notification', BrowserNotification);
    renderHook(() => useWebSocket());

    act(() => {
      wsMock.trigger('worker.result', {
        type: 'worker.result', sessionId: 'B', workerId: 'w1', status: 'done', result: 'reply',
        notification: { title: 'Pan: B completed', body: 'reply', browser: true },
      });
    });
    const instance = BrowserNotification.mock.instances[0] as
      { onclick: null | ((event: Event) => void) };

    // Session deleted between notification delivery and the click: the cache
    // no longer has it, and a fresh authoritative list confirms the absence.
    act(() => {
      useSessionStore.setState((state) => ({
        sessions: state.sessions.filter((session) => session.id !== 'B'),
      }));
    });
    apiMock.fetchSessions.mockResolvedValue([mk('A', 'A', { history: [msg('user', 'u0')] })]);
    act(() => { instance.onclick?.(new Event('click')); });

    await vi.waitFor(() => {
      expect(useUIStore.getState().toastQueue.at(-1)?.message)
        .toBe('通知对应的会话不存在或已被删除，无法跳转');
    });
    expect(useSessionStore.getState().currentSessionId).toBe('A');
    expect(routerMock.navigate).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('never reports a failed list load as deletion', async () => {
    const BrowserNotification = vi.fn();
    Object.defineProperty(BrowserNotification, 'permission', { value: 'granted', configurable: true });
    vi.stubGlobal('Notification', BrowserNotification);
    renderHook(() => useWebSocket());

    act(() => {
      wsMock.trigger('worker.result', {
        type: 'worker.result', sessionId: 'B', workerId: 'w1', status: 'done', result: 'reply',
        notification: { title: 'Pan: B completed', body: 'reply', browser: true },
      });
    });
    const instance = BrowserNotification.mock.instances[0] as
      { onclick: null | ((event: Event) => void) };

    act(() => {
      useSessionStore.setState((state) => ({
        sessions: state.sessions.filter((session) => session.id !== 'B'),
      }));
    });
    // beforeEach leaves fetchSessions rejecting ("not mocked"): the refresh
    // fails, which proves nothing about the session.
    act(() => { instance.onclick?.(new Event('click')); });

    await vi.waitFor(() => {
      expect(useUIStore.getState().toastQueue.at(-1)?.message)
        .toBe('会话列表暂时无法加载，未能打开该会话');
    });
    expect(useUIStore.getState().toastQueue.map((t) => t.message))
      .not.toContain('通知对应的会话不存在或已被删除，无法跳转');
    expect(useSessionStore.getState().currentSessionId).toBe('A');
    expect(routerMock.navigate).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('lets a later user selection win over a slow notification lookup', async () => {
    const BrowserNotification = vi.fn();
    Object.defineProperty(BrowserNotification, 'permission', { value: 'granted', configurable: true });
    vi.stubGlobal('Notification', BrowserNotification);
    apiMock.fetchSessionHistory.mockResolvedValue({
      history: [], total: 0, hasMore: false, start: 0,
    });
    renderHook(() => useWebSocket());

    act(() => {
      wsMock.trigger('worker.result', {
        type: 'worker.result', sessionId: 'B', workerId: 'w1', status: 'done', result: 'reply',
        notification: { title: 'Pan: B completed', body: 'reply', browser: true },
      });
    });
    const instance = BrowserNotification.mock.instances[0] as
      { onclick: null | ((event: Event) => void) };

    act(() => {
      useSessionStore.setState((state) => ({
        sessions: state.sessions.filter((session) => session.id !== 'B'),
        currentSessionId: null,
      }));
    });
    let releaseFetch: ((sessions: Session[]) => void) | undefined;
    apiMock.fetchSessions.mockImplementation(() => new Promise((resolve) => {
      releaseFetch = resolve as (sessions: Session[]) => void;
    }));

    act(() => { instance.onclick?.(new Event('click')); });
    await act(async () => { await Promise.resolve(); }); // lookup refresh started

    // The user takes over while the notification jump is still resolving.
    await act(async () => {
      await useSessionStore.getState().selectSession('A');
    });

    await act(async () => {
      releaseFetch?.([
        mk('A', 'A', { history: [msg('user', 'u0')] }),
        mk('B', 'B', { history: [msg('user', 'u1')] }),
      ]);
      await Promise.resolve();
    });

    await vi.waitFor(() => {
      expect(useSessionStore.getState().currentSessionId).toBe('A');
    });
    expect(routerMock.navigate).not.toHaveBeenCalled();
    expect(useUIStore.getState().toastQueue).toHaveLength(0);
    vi.unstubAllGlobals();
  });

  it('applies only the latest of two rapid notification clicks', async () => {
    const BrowserNotification = vi.fn();
    const instances: Array<{ onclick: null | ((event: Event) => void) }> = [];
    Object.defineProperty(BrowserNotification, 'permission', { value: 'granted', configurable: true });
    BrowserNotification.mockImplementation(function (this: unknown) {
      instances.push(this as { onclick: null | ((event: Event) => void) });
    });
    vi.stubGlobal('Notification', BrowserNotification);
    apiMock.fetchSessionHistory.mockResolvedValue({
      history: [], total: 0, hasMore: false, start: 0,
    });
    renderHook(() => useWebSocket());

    act(() => {
      wsMock.trigger('worker.result', {
        type: 'worker.result', sessionId: 'B', workerId: 'w1', status: 'done', result: 'rb',
        notification: { title: 'Pan: B completed', body: 'rb', browser: true },
      });
      wsMock.trigger('worker.result', {
        type: 'worker.result', sessionId: 'A', workerId: 'w1', status: 'done', result: 'ra',
        notification: { title: 'Pan: A completed', body: 'ra', browser: true },
      });
    });
    act(() => { useSessionStore.setState({ currentSessionId: null }); });
    expect(instances).toHaveLength(2);
    const older = instances[0];
    const newer = instances[1];
    if (!older || !newer) throw new Error('expected two notification instances');

    act(() => {
      older.onclick?.(new Event('click')); // older click (session B)
      newer.onclick?.(new Event('click')); // newer click (session A)
    });

    await vi.waitFor(() => {
      expect(useSessionStore.getState().currentSessionId).toBe('A');
    });
    await vi.waitFor(() => {
      expect(routerMock.navigate).toHaveBeenCalledTimes(1);
    });
    expect(useUIStore.getState().toastQueue).toHaveLength(0);
    vi.unstubAllGlobals();
  });

  it('surfaces a router failure instead of swallowing it', async () => {
    const BrowserNotification = vi.fn();
    Object.defineProperty(BrowserNotification, 'permission', { value: 'granted', configurable: true });
    vi.stubGlobal('Notification', BrowserNotification);
    renderHook(() => useWebSocket());

    act(() => {
      wsMock.trigger('worker.result', {
        type: 'worker.result', sessionId: 'B', workerId: 'w1', status: 'done', result: 'reply',
        notification: { title: 'Pan: B completed', body: 'reply', browser: true },
      });
    });
    const instance = BrowserNotification.mock.instances[0] as
      { onclick: null | ((event: Event) => void) };

    routerMock.navigate.mockRejectedValueOnce(new Error('router boom'));
    act(() => { instance.onclick?.(new Event('click')); });

    await vi.waitFor(() => {
      expect(useUIStore.getState().toastQueue.at(-1)?.message)
        .toBe('无法返回聊天视图，请手动打开 Pan 聊天');
    });
    // Routing failed: the selection must not be applied half-way.
    expect(useSessionStore.getState().currentSessionId).toBe('A');
    vi.unstubAllGlobals();
  });

  it('appends the [DONE] notice for the current session without duplicating history', () => {
    renderHook(() => useWebSocket());

    act(() => {
      wsMock.trigger('worker.result', {
        type: 'worker.result',
        sessionId: 'A',
        workerId: 'w1',
        status: 'done',
        result: 'a-reply',
      });
    });

    // Chat pane got the client-only [DONE] system notice.
    const last = useSessionStore.getState().currentMessages.at(-1);
    expect(last?.role).toBe('system');
    expect(last?.content).toContain('[DONE]');
    // Card summary shows the result text (in-place), no [DONE] in session history.
    const s = useSessionStore.getState().sessions.find((x) => x.id === 'A');
    expect(s?.history.map((m) => m.content)).toEqual(['u0', 'a-reply']);
    expect(s?.workerStatus).toBe('idle');
  });

  it('labels a native cancelled turn separately from an error', () => {
    renderHook(() => useWebSocket());

    act(() => {
      wsMock.trigger('worker.result', {
        type: 'worker.result',
        sessionId: 'A',
        workerId: 'w1',
        status: 'cancelled',
        cancelled: true,
        result: '',
      });
    });

    expect(useSessionStore.getState().currentMessages.at(-1)?.content)
      .toBe('[CANCELLED] Task completed');
    expect(useSessionStore.getState().sessions.find((x) => x.id === 'A')?.lastResult?.status)
      .toBe('cancelled');
  });

  it('keeps the dot settled when the idle worker.status follows worker.result', () => {
    renderHook(() => useWebSocket());

    act(() => {
      wsMock.trigger('worker.result', {
        type: 'worker.result',
        sessionId: 'B',
        workerId: 'w1',
        status: 'done',
        result: 'reply',
      });
    });
    expect(
      useSessionStore.getState().sessions.find((x) => x.id === 'B')?.workerStatus,
    ).toBe('idle');

    act(() => {
      wsMock.trigger('worker.status', {
        type: 'worker.status',
        sessionId: 'B',
        workerId: 'w1',
        status: 'idle',
      });
    });
    expect(
      useSessionStore.getState().sessions.find((x) => x.id === 'B')?.workerStatus,
    ).toBe('idle');
  });

  it('settles runtime and legal state atomically from the terminal event summary', () => {
    useSessionStore.getState().updateSession('B', {
      workerId: 'w1', workerStatus: 'running', lastLegalWorkerState: 'running',
    });
    renderHook(() => useWebSocket());
    const mismatches: string[] = [];
    const stop = useSessionStore.subscribe(state => {
      const session = state.sessions.find(row => row.id === 'B');
      if (session?.lastLegalWorkerState === 'running' && session.workerStatus === 'idle') {
        mismatches.push('false mismatch');
      }
    });
    act(() => wsMock.trigger('worker.result', {
      type: 'worker.result', sessionId: 'B', workerId: 'w1', generation: 1,
      taskSeq: 1, status: 'done', result: 'reply',
      session: { lastLegalWorkerState: 'idle' },
    }));
    stop();
    expect(mismatches).toEqual([]);
    expect(useSessionStore.getState().sessions.find(row => row.id === 'B'))
      .toMatchObject({ workerStatus: 'idle', lastLegalWorkerState: 'idle' });
  });

  it('accepts a newer-generation result when the replacement spawn was missed', () => {
    useWorkerStore.getState().updateWorker('B', 'old', 'running', 1);
    renderHook(() => useWebSocket());
    act(() => wsMock.trigger('worker.result', {
      type: 'worker.result', sessionId: 'B', workerId: 'new', generation: 2,
      taskSeq: 1, status: 'done', result: 'replacement answer',
      session: { lastLegalWorkerState: 'idle' },
    }));
    expect(useSessionStore.getState().sessions.find(row => row.id === 'B'))
      .toMatchObject({ workerId: 'new', workerStatus: 'idle' });
    expect(useWorkerStore.getState().workers.B).toMatchObject({ id: 'new', status: 'idle' });
    expect(useSessionStore.getState().sessions.find(row => row.id === 'B')?.history)
      .toEqual(expect.arrayContaining([expect.objectContaining({ content: 'replacement answer' })]));
  });

  it('ignores an out-of-order running status from an older worker generation', () => {
    useWorkerStore.setState({
      workers: { A: { id: 'w2', sessionId: 'A', status: 'idle', generation: 5 } },
      currentWorkerId: 'w2',
      currentWorker: { id: 'w2', sessionId: 'A', status: 'idle', generation: 5 },
    });
    act(() => {
      useSessionStore.getState().updateSession('A', { workerStatus: 'idle', workerId: 'w2' });
    });
    renderHook(() => useWebSocket());

    // A late "running" from the previous worker generation must not flip the
    // settled dot back to running.
    act(() => {
      wsMock.trigger('worker.status', {
        type: 'worker.status',
        sessionId: 'A',
        workerId: 'w1',
        generation: 4,
        status: 'running',
      });
    });
    expect(
      useSessionStore.getState().sessions.find((x) => x.id === 'A')?.workerStatus,
    ).toBe('idle');

    // ...while a current-generation "running" (a genuinely new turn) does apply.
    act(() => {
      wsMock.trigger('worker.status', {
        type: 'worker.status',
        sessionId: 'A',
        workerId: 'w2',
        generation: 5,
        status: 'running',
      });
    });
    expect(
      useSessionStore.getState().sessions.find((x) => x.id === 'A')?.workerStatus,
    ).toBe('running');
  });

  it('falls back to the authoritative list when a worker.result is dropped by the generation guard', async () => {
    useWorkerStore.setState({
      workers: { A: { id: 'w2', sessionId: 'A', status: 'idle', generation: 5 } },
      currentWorkerId: 'w2',
      currentWorker: { id: 'w2', sessionId: 'A', status: 'idle', generation: 5 },
    });
    apiMock.fetchSessions.mockResolvedValue([
      mk('B', 'B', { history: [msg('user', 'u1')], historyTotal: 1 }),
      mk('A', 'A', { history: [msg('user', 'u0')] }),
    ]);
    vi.useFakeTimers();
    renderHook(() => useWebSocket());
    await act(async () => {
      await Promise.resolve();
    });
    apiMock.fetchSessions.mockClear();

    act(() => {
      wsMock.trigger('worker.result', {
        type: 'worker.result',
        sessionId: 'A',
        workerId: 'w1',
        generation: 4,
        status: 'done',
        result: 'stale',
      });
    });
    // Dropped: the stale terminal event writes nothing, so the dot would stay on
    // its old value forever if this were the only signal.
    expect(
      useSessionStore.getState().sessions.find((x) => x.id === 'A')?.workerStatus,
    ).toBe('running');
    expect(apiMock.fetchSessions).not.toHaveBeenCalled();

    // The debounced authoritative refresh still converges the card.
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });
    expect(apiMock.fetchSessions).toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('clears the card status on worker crash and keeps history intact', () => {
    renderHook(() => useWebSocket());

    act(() => {
      wsMock.trigger('worker.crashed', {
        type: 'worker.crashed',
        sessionId: 'B',
        workerId: 'w1',
      });
    });

    const s = useSessionStore.getState().sessions.find((x) => x.id === 'B');
    // handleWorkerUpdate(null) → 显式 offline/null，避免 stale runtime id
    // 继续驱动控制按钮；history 不动（崩溃安全）。
    expect(s?.workerStatus).toBeNull();
    expect(s?.workerId).toBeNull();
    expect(s?.history.map((m) => m.content)).toEqual(['u1']);
  });

  it('refreshes the durable agent queue after a worker crash', async () => {
    renderHook(() => useWebSocket());

    await act(async () => {
      wsMock.trigger('worker.crashed', {
        type: 'worker.crashed',
        sessionId: 'B',
        workerId: 'w1',
      });
      await Promise.resolve();
    });

    // Queue refreshes are intentionally coalesced through a zero-delay timer;
    // wait for that timer instead of relying on incidental event-loop timing.
    await vi.waitFor(() => expect(apiMock.fetchSessionQueue).toHaveBeenCalledWith('B'));
    expect(useQueueStore.getState().agentQueues.B).toEqual([]);
  });

  it('renders streamed tool content with backend-compatible ASCII escaping', () => {
    // 后端 cbc adapter 用 Python json.dumps(ensure_ascii=True) 落盘 tool 内容
    // （中文转小写 \uXXXX），前端 appendEvent 必须一致，否则 isServerHistoryPrefix
    // 误判 → loadSessions 全量重建把乐观用户消息抹掉。
    renderHook(() => useWebSocket());
    useSessionStore.setState({ currentSessionId: 'A' });

    act(() => {
      wsMock.trigger('worker.stream', {
        type: 'worker.stream',
        sessionId: 'A',
        workerId: 'w1',
        event: {
          type: 'assistant',
          message: {
            content: [
              {
                type: 'tool_use',
                name: 'Bash',
                input: { command: 'ls 中文目录', path: '数据/文件.txt' },
              },
            ],
          },
        },
      });
    });

    const msgs = useSessionStore.getState().currentMessages;
    expect(msgs).toHaveLength(1);
    expect(msgs[0]?.role).toBe('tool');
    expect(msgs[0]?.content).toBe(
      'Bash({"command":"ls \\u4e2d\\u6587\\u76ee\\u5f55","path":"\\u6570\\u636e/\\u6587\\u4ef6.txt"})',
    );
  });

  it('renders unknown native Codex items through the generic tool fallback', () => {
    renderHook(() => useWebSocket());

    act(() => {
      wsMock.trigger('worker.stream', {
        type: 'worker.stream',
        sessionId: 'A',
        workerId: 'w1',
        event: {
          type: 'codex.item.completed',
          item: { id: 'item-1', type: 'futureNativeItem', summary: 'kept' },
        },
      });
    });

    expect(useSessionStore.getState().currentMessages.at(-1)).toEqual({
      role: 'tool',
      content: 'futureNativeItem({"summary":"kept"})',
    });
  });

  it('replaces a running command item as native output deltas arrive', () => {
    renderHook(() => useWebSocket());
    useSessionStore.setState({ currentSessionId: 'A' });

    const toolEvent = (output?: string, replace = false) => ({
      type: 'assistant',
      delta: true,
      replace,
      message: {
        content: [{
          type: 'tool_use',
          name: 'Command',
          input: { command: 'printf hello', ...(output ? { output } : {}) },
        }],
      },
    });

    act(() => {
      wsMock.trigger('worker.stream', { type: 'worker.stream', sessionId: 'A', workerId: 'w1', event: toolEvent() });
      wsMock.trigger('worker.stream', { type: 'worker.stream', sessionId: 'A', workerId: 'w1', event: toolEvent('hel', true) });
      wsMock.trigger('worker.stream', { type: 'worker.stream', sessionId: 'A', workerId: 'w1', event: {
        ...toolEvent('hello', true), delta: false, final: true,
      } });
    });

    expect(useSessionStore.getState().currentMessages).toEqual([
      { role: 'tool', content: 'Command({"command":"printf hello","output":"hello"})' },
    ]);
  });

  it('updates interleaved native tools by item id', () => {
    renderHook(() => useWebSocket());
    useSessionStore.setState({ currentSessionId: 'A' });

    const toolEvent = (itemId: string, output: string, replace: boolean) => ({
      type: 'assistant', delta: true, replace, item_id: itemId,
      message: { content: [{
        type: 'tool_use', name: 'Command',
        input: { command: itemId, output },
      }] },
    });
    act(() => {
      wsMock.trigger('worker.stream', { type: 'worker.stream', sessionId: 'A', event: toolEvent('one', 'a', false) });
      wsMock.trigger('worker.stream', { type: 'worker.stream', sessionId: 'A', event: toolEvent('two', 'b', false) });
      wsMock.trigger('worker.stream', { type: 'worker.stream', sessionId: 'A', event: toolEvent('one', 'aa', true) });
    });

    expect(useSessionStore.getState().currentMessages).toEqual([
      { role: 'tool', content: 'Command({"command":"one","output":"aa"})', nativeItemId: 'one' },
      { role: 'tool', content: 'Command({"command":"two","output":"b"})', nativeItemId: 'two' },
    ]);
  });

  it('surfaces native terminal interaction and clears it on result', () => {
    renderHook(() => useWebSocket());

    act(() => {
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        event: {
          type: 'codex.terminal_interaction',
          item_id: 'item-1', process_id: 'process-1', stdin: 'Password: ',
          params: { threadId: 't', turnId: 'u' },
        },
      });
    });

    expect(useUIStore.getState().terminalInteractions).toEqual([{
      sessionId: 'A', workerId: 'w1', itemId: 'item-1', processId: 'process-1',
      stdin: 'Password: ', params: { threadId: 't', turnId: 'u' },
    }]);

    act(() => {
      wsMock.trigger('worker.result', {
        type: 'worker.result', sessionId: 'A', workerId: 'w1',
        status: 'done', result: 'ok',
      });
    });
    expect(useUIStore.getState().terminalInteractions).toEqual([]);
  });

  it('drops stale native interaction prompts when a worker is restarted', () => {
    renderHook(() => useWebSocket());
    useUIStore.setState({
      approvalRequests: [{
        sessionId: 'A', workerId: 'w1', requestId: 1,
        method: 'item/commandExecution/requestApproval', params: {},
      }],
      userInputRequests: [{
        sessionId: 'A', workerId: 'w1', requestId: 2,
        method: 'item/tool/requestUserInput', questions: [],
      }],
      elicitationRequests: [{
        sessionId: 'A', workerId: 'w1', requestId: 3,
        method: 'mcpServer/elicitation/request', params: {},
      }],
      terminalInteractions: [{
        sessionId: 'A', workerId: 'w1', itemId: 'item-1', processId: 'process-1',
        stdin: '', params: {},
      }],
    });

    act(() => {
      wsMock.trigger('worker.restarted', {
        type: 'worker.restarted', sessionId: 'A', workerId: 'w1',
      });
    });

    const ui = useUIStore.getState();
    expect(ui.approvalRequests).toEqual([]);
    expect(ui.userInputRequests).toEqual([]);
    expect(ui.elicitationRequests).toEqual([]);
    expect(ui.terminalInteractions).toEqual([]);
  });
});

describe('useWebSocket mock mode recovery', () => {
  it('does not create a real socket in mock mode', async () => {
    wsMock.connect.mockClear();
    window.history.pushState({}, '', '/?mock=1');
    apiMock.fetchSessions.mockResolvedValue([]);
    renderHook(() => useWebSocket());
    await Promise.resolve();
    expect(wsMock.connect).not.toHaveBeenCalled();
    window.history.pushState({}, '', '/');
  });
});

describe('useWebSocket agent-injected message sync', () => {
  beforeEach(() => {
    for (const k of Object.keys(wsMock.handlers)) delete wsMock.handlers[k];
    useWorkerStore.setState({ workers: {}, currentWorkerId: null, currentWorker: null });
    apiMock.fetchSessions.mockReset().mockRejectedValue(new Error('not mocked'));
    apiMock.fetchSessionHistory.mockReset();
    apiMock.fetchSessionHistory.mockResolvedValue({
      history: [],
      total: 0,
      hasMore: false,
      start: 0,
    });
    useSessionStore.setState({
      sessions: [mk('A', 'A', { history: [msg('user', 'u0')] })],
      currentSessionId: 'A',
      currentMessages: [msg('user', 'u0')],
      hasMoreMessages: false,
      historyLoading: false,
      initialLoading: false,
      sessionsLoading: false,
      historyLoadEnd: 0,
      sessionTranscripts: {},
      _loadSeq: 0,
      _sessionWsTouchedSeq: {},
      liveStreamBuffers: {},
      terminalWatermarks: {},
    });
  });

  /** 触发事件并 flush 微任务（syncAgentInjectedMessage 的 fetch promise 链）。 */
  async function flushTrigger(type: string, e: unknown): Promise<void> {
    await act(async () => {
      wsMock.trigger(type, e);
      await new Promise((r) => setTimeout(r, 0));
    });
  }

  it('merges the agent-injected user message into currentMessages on running + source=agent', async () => {
    renderHook(() => useWebSocket());
    apiMock.fetchSessionHistory.mockResolvedValueOnce({
      history: [
        msg('user', 'u0'),
        msg('user', '////by agent : S | title\ninstruct'),
      ],
      total: 2,
      hasMore: false,
      start: 0,
    });

    await flushTrigger('worker.status', {
      type: 'worker.status',
      sessionId: 'A',
      workerId: 'w1',
      status: 'running',
      source: 'agent',
    });

    expect(apiMock.fetchSessionHistory).toHaveBeenCalledWith('A', 0, 50);
    const msgs = useSessionStore.getState().currentMessages;
    expect(msgs.map((m) => m.content)).toEqual([
      'u0',
      '////by agent : S | title\ninstruct',
    ]);
  });

  it('reconciles a late agent queue handoff across DONE, history refresh and A/B/A', async () => {
    const agentText = '////by agent : S | title | instruct';
    const canonicalHistory = [
      msg('user', 'u0'),
      { ...msg('user', agentText), deliveryKeys: ['task:q-agent-late'] },
      msg('assistant', 'agent answer'),
    ];
    useSessionStore.setState({
      sessions: [
        mk('A', 'A', { history: [msg('user', 'u0')], historyTotal: 1 }),
        mk('B', 'B', { history: [], historyTotal: 0 }),
      ],
      currentSessionId: 'A',
      currentMessages: [msg('user', 'u0')],
      sessionTranscripts: {},
      liveStreamBuffers: {},
      terminalWatermarks: {},
    });
    apiMock.fetchSessionHistory.mockResolvedValue({ history: [], total: 0,
      hasMore: false, start: 0 });
    apiMock.fetchSessionQueue.mockResolvedValue([]);
    renderHook(() => useWebSocket());

    // send_session(worker_send) persists an agent task as an ordinary durable
    // queue item. Its add event identifies the producer; no user row is
    // projected until the common handoff event below.
    await flushTrigger('queue.item_added', {
      type: 'queue.item_added', sessionId: 'A', queueItemId: 'q-agent-late',
      item: { type: 'task', kind: 'task', id: 'q-agent-late',
        queueItemId: 'q-agent-late', source: 'agent', text: agentText,
        deliveryState: 'queued', revision: 1 },
    });
    expect(useSessionStore.getState().currentMessages
      .filter((message) => message.content === agentText)).toHaveLength(0);

    await flushTrigger('worker.result', {
      type: 'worker.result', sessionId: 'A', workerId: 'w1', generation: 0,
      taskSeq: 1, status: 'done', result: 'agent answer',
    });
    expect(useSessionStore.getState().currentMessages.map((message) => message.content))
      .toEqual(['u0', 'agent answer', '[DONE] Task completed']);

    // This is the actual useWebSocket queue.item_delivered handler used by
    // agent tasks and reports. Its queue item arrives after the result marker.
    await flushTrigger('queue.item_delivered', {
      type: 'queue.item_delivered', sessionId: 'A', queueItemIds: ['q-agent-late'],
      messages: [{ role: 'user', content: agentText,
        queueItemIds: ['q-agent-late'], deliveryKeys: ['task:q-agent-late'] }],
    });
    const afterDelivery = useSessionStore.getState().currentMessages;
    expect(afterDelivery.filter((message) => message.content === agentText)).toHaveLength(1);
    expect(afterDelivery.map((message) => message.content)).toEqual([
      'u0', 'agent answer', '[DONE] Task completed', agentText,
    ]);

    apiMock.fetchSessionHistory.mockResolvedValueOnce({
      history: canonicalHistory, total: 3, hasMore: false, start: 0,
      historyEpoch: 'agent-history', historyRevision: 3,
    });
    await act(async () => {
      await useSessionStore.getState().refreshCurrentSessionHistory();
    });
    const afterRefresh = useSessionStore.getState().currentMessages;
    expect(afterRefresh.filter((message) => message.content === agentText)).toHaveLength(1);
    expect(afterRefresh.map((message) => message.content)).toEqual([
      'u0', agentText, 'agent answer', '[DONE] Task completed',
    ]);

    // Both the canonical row and the late handoff carry the same receipt key;
    // selecting A again must still show exactly one copy at the DONE boundary.
    apiMock.fetchSessionHistory.mockImplementation(async (sessionId: string) =>
      sessionId === 'A'
        ? { history: canonicalHistory, total: 3, hasMore: false, start: 0,
          historyEpoch: 'agent-history', historyRevision: 3 }
        : { history: [], total: 0, hasMore: false, start: 0 },
    );
    await act(async () => {
      await useSessionStore.getState().selectSession('B');
      await useSessionStore.getState().selectSession('A');
    });
    const afterSwitch = useSessionStore.getState().currentMessages;
    expect(afterSwitch.filter((message) => message.content === agentText)).toHaveLength(1);
    expect(afterSwitch.map((message) => message.content)).toEqual([
      'u0', agentText, 'agent answer', '[DONE] Task completed',
    ]);

    await flushTrigger('queue.item_delivered', {
      type: 'queue.item_delivered', sessionId: 'A', queueItemIds: ['q-agent-late'],
      messages: [{ role: 'user', content: agentText,
        queueItemIds: ['q-agent-late'], deliveryKeys: ['task:q-agent-late'] }],
    });
    expect(useSessionStore.getState().currentMessages
      .filter((message) => message.content === agentText)).toHaveLength(1);
    expect(useSessionStore.getState().currentMessages.map((message) => message.content))
      .toEqual(['u0', agentText, 'agent answer', '[DONE] Task completed']);
  });

  it('retries when the first history snapshot races the injected message persistence', async () => {
    renderHook(() => useWebSocket());
    apiMock.fetchSessionHistory.mockResolvedValueOnce({
      // A stale prefix advances total/revision but still lacks the row this
      // source=report event is expected to inject.
      history: [msg('user', 'u0')],
      total: 1,
      hasMore: false,
      start: 0,
      historyEpoch: 'a-epoch',
      historyRevision: 1,
    });
    apiMock.fetchSessionHistory.mockResolvedValueOnce({
      history: [
        msg('user', 'u0'),
        msg('user', '@@@@by qq : group:42 | Chat | bot 100\nnew message'),
      ],
      total: 2,
      hasMore: false,
      start: 0,
      historyEpoch: 'a-epoch',
      historyRevision: 2,
    });

    await flushTrigger('worker.status', {
      type: 'worker.status',
      sessionId: 'A',
      workerId: 'w1',
      status: 'running',
      source: 'report',
    });
    expect(useSessionStore.getState().currentMessages.map((m) => m.content)).toEqual(['u0']);

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 70));
    });

    expect(apiMock.fetchSessionHistory).toHaveBeenCalledTimes(2);
    expect(useSessionStore.getState().currentMessages.map((m) => m.content)).toEqual([
      'u0',
      '@@@@by qq : group:42 | Chat | bot 100\nnew message',
    ]);
  });

  it('continues streaming system/report turns after a completed numbered task', async () => {
    renderHook(() => useWebSocket());
    const scope = { sessionId: 'A', workerId: 'w1', generation: 1 };
    await flushTrigger('worker.result', { type: 'worker.result', ...scope,
      taskSeq: 10, executionSeq: 1, resultCursor: 1, terminalKey: 'first',
      status: 'done', result: 'first answer' });
    for (const [executionSeq, notice] of [[2, '////by pan system\nJob completed'],
      [3, '@@@@by agent\nreport']] as const) {
      await flushTrigger('queue.item_delivered', { type: 'queue.item_delivered', ...scope,
        messages: [{ role: 'user', content: notice, deliveryKeys: [`report:${executionSeq}`] }] });
      apiMock.fetchSessionHistory.mockResolvedValueOnce({
        history: [msg('user', 'u0'), msg('assistant', 'first answer'), msg('user', notice)],
        total: 3, hasMore: false, start: 0,
      });
      await flushTrigger('worker.status', { type: 'worker.status', ...scope,
        executionSeq, taskSeq: null, source: 'report', status: 'running' });
      await flushTrigger('worker.stream', { type: 'worker.stream', ...scope,
        executionSeq, taskSeq: null,
        event: { type: 'assistant', content: `response ${executionSeq}` } });
      expect(useSessionStore.getState().currentMessages.some(m => m.content === `response ${executionSeq}`)).toBe(true);
      await flushTrigger('worker.result', { type: 'worker.result', ...scope,
        executionSeq, taskSeq: null, resultCursor: executionSeq, terminalKey: `report-${executionSeq}`,
        status: 'done', result: `response ${executionSeq}` });
    }
    await flushTrigger('worker.status', { type: 'worker.status', ...scope,
      executionSeq: 4, taskSeq: 11, status: 'running', source: 'user' });
    await flushTrigger('worker.stream', { type: 'worker.stream', ...scope,
      executionSeq: 2, event: { type: 'assistant', content: 'late report frame' } });
    await flushTrigger('worker.stream', { type: 'worker.stream', ...scope,
      executionSeq: 4, taskSeq: 11, event: { type: 'assistant', content: 'next queued answer' } });
    expect(useSessionStore.getState().currentMessages.some(m => m.content === 'late report frame')).toBe(false);
    expect(useSessionStore.getState().currentMessages.some(m => m.content === 'next queued answer')).toBe(true);
  });

  it('does not sync for user-originated tasks', async () => {
    renderHook(() => useWebSocket());

    await flushTrigger('worker.status', {
      type: 'worker.status',
      sessionId: 'A',
      workerId: 'w1',
      status: 'running',
      source: 'user',
    });

    expect(apiMock.fetchSessionHistory).not.toHaveBeenCalled();
    expect(useSessionStore.getState().currentMessages.map((m) => m.content)).toEqual(['u0']);
  });

  it('refreshes the durable queue when receipt transitions to running', async () => {
    renderHook(() => useWebSocket());
    apiMock.fetchSessionQueue.mockResolvedValueOnce([]);

    await flushTrigger('worker.status', {
      type: 'worker.status',
      sessionId: 'A',
      workerId: 'w1',
      status: 'running',
      source: 'user',
    });

    expect(apiMock.fetchSessionQueue).toHaveBeenCalledWith('A');
  });

  it('applies a consecutive external queue item without a redundant snapshot GET', async () => {
    apiMock.fetchSessionQueue.mockClear();
    const stale: unknown[] = [];
    Object.defineProperty(stale, 'queueRevision', { value: 3 });
    apiMock.fetchSessionQueue.mockResolvedValue(stale);
    useQueueStore.setState({
      queues: { A: [] },
      agentQueues: { A: [] },
      queueRevisions: { A: 3 },
      agentQueueLoadSeq: {},
    });
    renderHook(() => useWebSocket());

    await flushTrigger('queue.item_added', {
      type: 'queue.item_added',
      sessionId: 'A',
      queueRevision: 4,
      queueItemId: 'q-external',
      item: {
        type: 'task',
        kind: 'task',
        id: 'q-external',
        queueItemId: 'q-external',
        text: '外部入队消息',
        source: 'user',
        deliveryState: 'queued',
        revision: 1,
      },
    });

    expect(useQueueStore.getState().queues.A?.map((item) => item.text)).toEqual([
      '外部入队消息',
    ]);
    expect(useQueueStore.getState().queueRevisions.A).toBe(4);
    expect(apiMock.fetchSessionQueue).not.toHaveBeenCalled();
  });

  it('repairs a queue revision gap once and keeps legacy event reconciliation', async () => {
    apiMock.fetchSessionQueue.mockClear();
    useQueueStore.setState({ queues: { A: [] }, agentQueues: { A: [] }, queueRevisions: { A: 3 }, agentQueueLoadSeq: {} });
    renderHook(() => useWebSocket());
    await flushTrigger('queue.item_added', {
      type: 'queue.item_added', sessionId: 'A', queueRevision: 5,
      item: { id: 'q-gap', queueItemId: 'q-gap', type: 'task', kind: 'task', text: 'gap', deliveryState: 'queued' },
    });
    expect(apiMock.fetchSessionQueue).toHaveBeenCalledTimes(1);
    apiMock.fetchSessionQueue.mockClear();
    await flushTrigger('queue.item_removed', { type: 'queue.item_removed', sessionId: 'A', queueItemId: 'q-gap' });
    expect(apiMock.fetchSessionQueue).toHaveBeenCalledTimes(1);
  });

  it('uses a complete queue snapshot without a GET and repairs missing event payloads', async () => {
    apiMock.fetchSessionQueue.mockClear();
    useQueueStore.setState({ queues: { A: [] }, agentQueues: { A: [] }, queueRevisions: { A: 3 }, agentQueueLoadSeq: {} });
    renderHook(() => useWebSocket());
    await flushTrigger('queue.snapshot', { type: 'queue.snapshot', sessionId: 'A', queueRevision: 6, items: [] });
    expect(useQueueStore.getState().queueRevisions.A).toBe(6);
    expect(apiMock.fetchSessionQueue).not.toHaveBeenCalled();
    await flushTrigger('queue.item_added', { type: 'queue.item_added', sessionId: 'A', queueRevision: 7 });
    expect(apiMock.fetchSessionQueue).toHaveBeenCalledTimes(1);
  });

  it('renders a delivered queue message immediately and keeps it across a stale refresh', async () => {
    renderHook(() => useWebSocket());

    await flushTrigger('queue.item_delivered', {
      type: 'queue.item_delivered',
      sessionId: 'A',
      source: 'user',
      queueItemIds: ['q-delivered'],
      messages: [{
        role: 'user',
        content: 'sent by worker',
        queueItemIds: ['q-delivered'],
      }],
    });

    expect(useSessionStore.getState().currentMessages.map((m) => m.content)).toEqual([
      'u0',
      'sent by worker',
    ]);

    // A refresh can still race the history append and return the old prefix.
    // It must not make the just-delivered message disappear.
    apiMock.fetchSessionHistory.mockResolvedValueOnce({
      history: [msg('user', 'u0')],
      total: 1,
      hasMore: false,
      start: 0,
    });
    await act(async () => {
      await useSessionStore.getState().selectSession('A');
    });
    expect(useSessionStore.getState().currentMessages.map((m) => m.content)).toEqual([
      'u0',
      'sent by worker',
    ]);

    // Replayed/duplicated delivery notifications are idempotent.
    await flushTrigger('queue.item_delivered', {
      type: 'queue.item_delivered',
      sessionId: 'A',
      queueItemIds: ['q-delivered'],
      messages: [{
        role: 'user',
        content: 'sent by worker',
        queueItemIds: ['q-delivered'],
      }],
    });
    expect(useSessionStore.getState().currentMessages.map((m) => m.content)).toEqual([
      'u0',
      'sent by worker',
    ]);
  });

  it('syncs injected report history for a background Session without changing the selected Session', async () => {
    const injected = '////by agent : B | report\nnew request';
    useSessionStore.setState({
      sessions: [
        mk('A', 'A', { history: [msg('user', 'u0')], historyTotal: 1 }),
        mk('B', 'B', { history: [msg('user', 'u1')], historyTotal: 1, lastMessage: 'u1' }),
      ],
      currentSessionId: 'A',
      currentMessages: [msg('user', 'u0')],
      sessionTranscripts: {},
    });
    renderHook(() => useWebSocket());
    apiMock.fetchSessionHistory.mockResolvedValueOnce({
      history: [msg('user', 'u1'), msg('user', injected)],
      total: 2,
      hasMore: false,
      start: 0,
      historyEpoch: 'b-epoch',
      historyRevision: 2,
    });

    await flushTrigger('worker.status', {
      type: 'worker.status',
      sessionId: 'B',
      workerId: 'w1',
      status: 'running',
      source: 'agent',
    });

    expect(apiMock.fetchSessionHistory).toHaveBeenCalledTimes(1);
    expect(apiMock.fetchSessionHistory).toHaveBeenCalledWith('B', 0, 50);
    expect(useSessionStore.getState().sessionTranscripts.B?.window.rows.size).toBe(2);
    expect(useSessionStore.getState().sessions.find((session) => session.id === 'B')?.lastMessage).toBe(injected);
    expect(useSessionStore.getState().currentSessionId).toBe('A');
    expect(useSessionStore.getState().currentMessages.map((m) => m.content)).toEqual(['u0']);
  });

  it('keeps in-flight streamed blocks when the server snapshot lags (diverged tail)', async () => {
    // 本地已流式出 a1，但服务端尚未落盘 → 服务端历史 = [u0, agentMsg]。
    renderHook(() => useWebSocket());
    useSessionStore.setState({
      currentMessages: [msg('user', 'u0'), msg('assistant', 'a1')],
    });
    apiMock.fetchSessionHistory.mockResolvedValueOnce({
      history: [msg('user', 'u0'), msg('user', '////by agent : S | title\ninstruct')],
      total: 2,
      hasMore: false,
      start: 0,
    });

    await flushTrigger('worker.status', {
      type: 'worker.status',
      sessionId: 'A',
      workerId: 'w1',
      status: 'running',
      source: 'agent',
    });

    const msgs = useSessionStore.getState().currentMessages;
    expect(msgs.map((m) => m.content)).toEqual([
      'u0',
      '////by agent : S | title\ninstruct',
      'a1',
    ]);
  });

  it('does not duplicate streamed blocks already persisted on the server', async () => {
    // 本地 a1 已同时被服务端落盘 → 服务端历史 = [u0, agentMsg, a1]，合并不应双份 a1。
    renderHook(() => useWebSocket());
    useSessionStore.setState({
      currentMessages: [msg('user', 'u0'), msg('assistant', 'a1')],
    });
    apiMock.fetchSessionHistory.mockResolvedValueOnce({
      history: [
        msg('user', 'u0'),
        msg('user', '////by agent : S | title\ninstruct'),
        msg('assistant', 'a1'),
      ],
      total: 3,
      hasMore: false,
      start: 0,
    });

    await flushTrigger('worker.status', {
      type: 'worker.status',
      sessionId: 'A',
      workerId: 'w1',
      status: 'running',
      source: 'agent',
    });

    const msgs = useSessionStore.getState().currentMessages;
    expect(msgs.map((m) => m.content)).toEqual([
      'u0',
      '////by agent : S | title\ninstruct',
      'a1',
    ]);
  });

  it('is idempotent across repeated running events for the same task', async () => {
    renderHook(() => useWebSocket());
    apiMock.fetchSessionHistory.mockResolvedValueOnce({
      history: [
        msg('user', 'u0'),
        msg('user', '////by agent : S | title\ninstruct'),
      ],
      total: 2,
      hasMore: false,
      start: 0,
    });
    apiMock.fetchSessionHistory.mockResolvedValueOnce({
      history: [
        msg('user', 'u0'),
        msg('user', '////by agent : S | title\ninstruct'),
      ],
      total: 2,
      hasMore: false,
      start: 0,
    });

    await flushTrigger('worker.status', {
      type: 'worker.status',
      sessionId: 'A',
      workerId: 'w1',
      status: 'running',
      source: 'agent',
    });
    await flushTrigger('worker.status', {
      type: 'worker.status',
      sessionId: 'A',
      workerId: 'w1',
      status: 'running',
      source: 'agent',
    });

    const msgs = useSessionStore.getState().currentMessages;
    expect(msgs).toHaveLength(2);
    expect(msgs.map((m) => m.content)).toEqual([
      'u0',
      '////by agent : S | title\ninstruct',
    ]);
  });
});

describe('useWebSocket worker.stream lastMessage preview', () => {
  beforeEach(() => {
    for (const k of Object.keys(wsMock.handlers)) delete wsMock.handlers[k];
    useWorkerStore.setState({ workers: {}, currentWorkerId: null, currentWorker: null });
    apiMock.fetchSessions.mockReset().mockRejectedValue(new Error('not mocked'));
    useSessionStore.setState({
      sessions: [
        mk('B', 'B', { history: [msg('user', 'u1')], historyTotal: 1 }),
        mk('A', 'A', { history: [msg('user', 'u0')] }),
      ],
      currentSessionId: 'A',
      currentMessages: [],
      hasMoreMessages: false,
      historyLoading: false,
      initialLoading: false,
      sessionsLoading: false,
      historyLoadEnd: 0,
      sessionTranscripts: {},
      _loadSeq: 0,
      _sessionWsTouchedSeq: {},
      liveStreamBuffers: {},
      terminalWatermarks: {},
    });
    vi.useFakeTimers();
  });

  afterEach(() => {
    // Unmount while the same fake clock still owns the hook's timers.
    cleanup();
    vi.useRealTimers();
  });

  function streamText(sessionId: string, text: string): void {
    act(() => {
      wsMock.trigger('worker.stream', {
        type: 'worker.stream',
        sessionId,
        workerId: 'w1',
        event: {
          type: 'assistant',
          message: { content: [{ type: 'text', text }] },
        },
      });
    });
  }

  function lastMessageOf(id: string): string | undefined {
    return useSessionStore
      .getState()
      .sessions.find((x) => x.id === id)?.lastMessage;
  }

  it('updates a background session card lastMessage on stream text', () => {
    renderHook(() => useWebSocket());
    streamText('B', 'Hello world');

    expect(lastMessageOf('B')).toBe('Hello world');
    // 非当前 session 的流式事件不污染消息区
    expect(useSessionStore.getState().currentMessages).toEqual([]);
  });

  it('truncates the card preview to 200 chars', () => {
    renderHook(() => useWebSocket());
    const long = 'x'.repeat(500);
    streamText('B', long);
    expect(lastMessageOf('B')).toBe(long.slice(0, 200));
  });

  it('updates every accepted background preview synchronously without a timer', () => {
    renderHook(() => useWebSocket());
    streamText('B', 'a');
    expect(lastMessageOf('B')).toBe('a');
    streamText('B', 'ab');
    expect(lastMessageOf('B')).toBe('ab');
    streamText('B', 'abc');
    expect(lastMessageOf('B')).toBe('abc');
  });

  it('skips stream events without text content', () => {
    renderHook(() => useWebSocket());
    act(() => {
      wsMock.trigger('worker.stream', {
        type: 'worker.stream',
        sessionId: 'B',
        workerId: 'w1',
        event: {
          type: 'assistant',
          message: { content: [{ type: 'thinking', thinking: 'hmm' }] },
        },
      });
    });
    expect(lastMessageOf('B')).toBeUndefined();
  });

  it('result remains authoritative after earlier stream previews', () => {
    renderHook(() => useWebSocket());

    streamText('B', 'first');
    expect(lastMessageOf('B')).toBe('first');

    vi.advanceTimersByTime(100);
    streamText('B', 'pending-stream');

    act(() => {
      wsMock.trigger('worker.result', {
        type: 'worker.result',
        sessionId: 'B',
        workerId: 'w1',
        status: 'done',
        result: 'final-result',
      });
    });
    expect(lastMessageOf('B')).toBe('final-result');

    // Advancing time cannot resurrect an earlier stream preview.
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(lastMessageOf('B')).toBe('final-result');
  });

  it('keeps raw cumulative text across projected deltas, plain tails and final', () => {
    renderHook(() => useWebSocket());
    const emit = (event: object) => act(() => wsMock.trigger('worker.stream', {
      type: 'worker.stream', sessionId: 'A', workerId: 'w1', event,
    }));
    emit({ type: 'assistant', delta: true, item_id: 'raw-item',
      content: '[local](/api/attachments/editor/opaque)',
      rawEvent: { type: 'assistant', delta: true, content: '[local](notes.md)' } });
    emit({ type: 'assistant', delta: true, item_id: 'raw-item', content: ' tail' });
    expect(useSessionStore.getState().currentMessages[0]?.rawContent).toBe('[local](notes.md) tail');
    emit({ type: 'assistant', final: true, item_id: 'raw-item',
      content: '[local](/api/attachments/editor/opaque) tail',
      rawEvent: { type: 'assistant', content: '[local](notes.md) tail' } });
    expect(useSessionStore.getState().currentMessages[0]?.rawContent).toBe('[local](notes.md) tail');
  });

  it('merges native app-server deltas and replaces them with the final item', () => {
    renderHook(() => useWebSocket());

    act(() => {
      wsMock.trigger('worker.stream', {
        type: 'worker.stream',
        sessionId: 'A',
        workerId: 'w1',
        event: {
          type: 'content.part',
          role: 'assistant',
          delta: true,
          stream_text: 'Hel',
          part: { type: 'text', text: 'Hel' },
        },
      });
      wsMock.trigger('worker.stream', {
        type: 'worker.stream',
        sessionId: 'A',
        workerId: 'w1',
        event: {
          type: 'content.part',
          role: 'assistant',
          delta: true,
          stream_text: 'Hello',
          part: { type: 'text', text: 'lo' },
        },
      });
    });
    expect(useSessionStore.getState().currentMessages).toEqual([
      { role: 'assistant', content: 'Hello' },
    ]);

    act(() => {
      wsMock.trigger('worker.stream', {
        type: 'worker.stream',
        sessionId: 'A',
        workerId: 'w1',
        event: {
          type: 'assistant',
          final: true,
          message: { content: [{ type: 'text', text: 'Hello!' }] },
        },
      });
    });
    expect(useSessionStore.getState().currentMessages).toEqual([
      { role: 'assistant', content: 'Hello!' },
    ]);
  });

  it('keeps the same display identity across id-less streaming deltas', () => {
    renderHook(() => useWebSocket());

    act(() => {
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        event: {
          type: 'content.part', role: 'assistant', delta: true,
          part: { type: 'text', text: 'Hel' },
        },
      });
    });
    const first = useSessionStore.getState().currentMessages.at(-1)!;
    const firstIdentity = getMessageIdentity(first);

    act(() => {
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        event: {
          type: 'content.part', role: 'assistant', delta: true,
          part: { type: 'text', text: 'lo' },
        },
      });
    });
    const second = useSessionStore.getState().currentMessages.at(-1)!;
    expect(second.content).toBe('Hello');
    expect(getMessageIdentity(second)).toBe(firstIdentity);
  });

  it('gives separate display identities to blocks from one native item', () => {
    renderHook(() => useWebSocket());

    act(() => {
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        event: {
          type: 'assistant', item_id: 'compound-item',
          message: { content: [
            { type: 'thinking', thinking: 'plan' },
            { type: 'text', text: 'answer' },
            { type: 'tool_use', name: 'Command', input: { command: 'true' } },
          ] },
        },
      });
    });

    const messages = useSessionStore.getState().currentMessages;
    expect(messages).toHaveLength(3);
    expect(new Set(messages.map(getMessageIdentity)).size).toBe(3);
  });

  it('updates compound thinking/text/tool blocks by role without collapsing them', () => {
    renderHook(() => useWebSocket());

    const compound = (thinking: string, text: string, output: string) => ({
      type: 'assistant',
      delta: true,
      replace: true,
      item_id: 'compound-update',
      message: { content: [
        { type: 'thinking', thinking },
        { type: 'text', text },
        { type: 'tool_use', name: 'Command', input: { command: 'true', output } },
      ] },
    });
    act(() => {
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        event: compound('plan-1', 'answer-1', 'one'),
      });
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        event: compound('plan-2', 'answer-2', 'two'),
      });
    });

    expect(useSessionStore.getState().currentMessages.map((message) => message.content)).toEqual([
      'plan-2',
      'answer-2',
      'Command({"command":"true","output":"two"})',
    ]);
  });

  it('keeps old task deltas out of the new task watermark window', () => {
    renderHook(() => useWebSocket());

    const stream = (taskSeq: number, text: string) => {
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1', taskSeq,
        event: {
          type: 'content.part', role: 'assistant', delta: true,
          turn_id: `turn-${taskSeq}`, stream_text: text,
          part: { type: 'text', text },
        },
      });
    };
    act(() => {
      wsMock.trigger('worker.status', {
        type: 'worker.status', sessionId: 'A', workerId: 'w1',
        generation: 1, taskSeq: 1, status: 'running',
      });
      stream(1, 'old');
      wsMock.trigger('worker.status', {
        type: 'worker.status', sessionId: 'A', workerId: 'w1',
        generation: 1, taskSeq: 2, status: 'running',
      });
      stream(1, 'old-late');
      stream(2, 'new');
    });

    expect(useSessionStore.getState().getLiveStreamMessages('A')
      .map((message) => message.content)).toEqual(['new']);
    expect(useSessionStore.getState().currentMessages.filter((message) => message.role === 'assistant')
      .map((message) => message.content)).toEqual(['old', 'new']);
  });

  it('rejects a foreign taskId at the same taskSeq before native alias lookup', () => {
    renderHook(() => useWebSocket());

    act(() => {
      wsMock.trigger('worker.status', {
        type: 'worker.status', sessionId: 'A', workerId: 'w1',
        generation: 1, taskSeq: 7, taskId: 'task-a', status: 'running',
      });
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        taskSeq: 7, taskId: 'task-a',
        event: {
          type: 'content.part', role: 'assistant', delta: true,
          turn_id: 'shared-turn', item_id: 'native-a', stream_text: 'old',
          part: { type: 'text', text: 'old' },
        },
      });
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        taskSeq: 7, taskId: 'task-b',
        event: {
          type: 'content.part', role: 'assistant', delta: true,
          turn_id: 'shared-turn', item_id: 'native-b', stream_text: 'foreign',
          part: { type: 'text', text: 'foreign' },
        },
      });
    });

    expect(useSessionStore.getState().getLiveStreamMessages('A')
      .map((message) => message.content)).toEqual(['old']);
  });

  it('converges a delta that arrives after its turn item completed under another native id', () => {
    renderHook(() => useWebSocket());

    act(() => {
      // Some app-server deliveries expose the completed item before a later
      // delta for the same assistant turn. The two notifications can carry
      // different native item ids, but they are still one logical reply.
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        event: {
          type: 'assistant', final: true, turn_id: 'turn-late-delta',
          item_id: 'completed-item',
          message: { content: [{ type: 'text', text: 'completed' }] },
        },
      });
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        event: {
          type: 'content.part', role: 'assistant', delta: true,
          turn_id: 'turn-late-delta', item_id: 'delta-item',
          part: { type: 'text', text: ' tail' },
        },
      });
    });

    expect(useSessionStore.getState().currentMessages.filter((m) => m.role === 'assistant'))
      .toEqual([{
        role: 'assistant', content: 'completed tail', nativeItemId: 'completed-item', turnId: 'turn-late-delta',
    }]);
  });

  it('reconciles id-less Claude deltas with its multi-block final in canonical order', () => {
    renderHook(() => useWebSocket());
    const fullText = 'Claude streamed answer';

    act(() => {
      // Claude stream-json deltas have no item id. The final assistant event
      // repeats the text after adding the thinking and tool blocks.
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1', taskSeq: 1,
        event: {
          type: 'assistant', delta: true,
          message: { content: [{ type: 'text', text: 'Claude streamed ' }] },
        },
      });
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1', taskSeq: 1,
        event: {
          type: 'assistant', final: true,
          message: { content: [
            { type: 'thinking', thinking: 'considered the request' },
            { type: 'tool_use', name: 'Bash', input: { command: 'pwd' } },
            { type: 'text', text: fullText },
          ] },
        },
      });
    });

    const rows = useSessionStore.getState().currentMessages;
    expect(rows.map((row) => row.role)).toEqual(['thinking', 'tool', 'assistant']);
    expect(rows.filter((row) => row.role === 'assistant')).toEqual([
      { role: 'assistant', content: fullText },
    ]);

    act(() => {
      wsMock.trigger('worker.result', {
        type: 'worker.result', sessionId: 'A', workerId: 'w1', taskSeq: 1,
        status: 'done', result: fullText,
      });
    });
    expect(useSessionStore.getState().currentMessages.filter((row) => row.role !== 'system')
      .map((row) => row.role).slice(-3)).toEqual(['thinking', 'tool', 'assistant']);
    expect(useSessionStore.getState().currentMessages.filter((row) => row.role === 'assistant'))
      .toHaveLength(1);
  });

  it('does not reuse a transient turn alias after the worker is restarted', () => {
    renderHook(() => useWebSocket());

    act(() => {
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        event: { type: 'content.part', role: 'assistant', delta: true, turn_id: 'turn-restarted',
          item_id: 'old-item', part: { type: 'text', text: 'old reply' } },
      });
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        event: {
          type: 'assistant', final: true, turn_id: 'turn-restarted',
          item_id: 'old-item',
          message: { content: [{ type: 'text', text: 'old reply' }] },
        },
      });
      wsMock.trigger('worker.restarted', {
        type: 'worker.restarted', sessionId: 'A', workerId: 'w2',
      });
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w2',
        event: {
          type: 'content.part', role: 'assistant', delta: true,
          turn_id: 'turn-restarted', item_id: 'new-item',
          part: { type: 'text', text: 'new reply' },
        },
      });
    });

    expect(useSessionStore.getState().currentMessages.filter((m) => m.role === 'assistant'))
      .toEqual([
        { role: 'assistant', content: 'old reply', nativeItemId: 'old-item', turnId: 'turn-restarted' },
        { role: 'assistant', content: 'new reply', nativeItemId: 'new-item', turnId: 'turn-restarted' },
      ]);
  });

  it('does not retain an unfinished assistant prefix after restart and a later result', () => {
    renderHook(() => useWebSocket());
    act(() => {
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1', generation: 3, taskSeq: 132, executionSeq: 9,
        event: { type: 'content.part', role: 'assistant', delta: true, item_id: 'interrupted-item',
          part: { type: 'text', text: 'old prefix' } },
      });
      wsMock.trigger('worker.restarted', { type: 'worker.restarted', sessionId: 'A', workerId: 'w1', generation: 4 });
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1', generation: 4, taskSeq: 133, executionSeq: 10,
        event: { type: 'assistant', final: true, item_id: 'new-item', message: { content: [{ type: 'text', text: 'new reply' }] } },
      });
      wsMock.trigger('worker.result', { type: 'worker.result', sessionId: 'A', workerId: 'w1', generation: 4,
        taskSeq: 133, executionSeq: 10, status: 'done', result: 'new reply' });
    });
    expect(useSessionStore.getState().currentMessages.filter(row => row.role === 'assistant').map(row => row.content))
      .toEqual(['new reply']);
  });

  it.each([false, true])('does not carry missed-result items or aliases into the next execution (running=%s)', statusFirst => {
    renderHook(() => useWebSocket());
    const store = useSessionStore.getState;
    const first = { workerId: 'w1', generation: 1, taskSeq: 1, executionSeq: 1 };
    const next = { ...first, taskSeq: 2, executionSeq: 2 };
    act(() => {
      store().applyHistoryPage('A', { history: [{ role: 'user', content: 'question' }],
        total: 1, start: 0, hasMore: false, historyEpoch: 'missed-result', historyRevision: 1 });
      wsMock.trigger('worker.stream', { type: 'worker.stream', sessionId: 'A', ...first,
        event: { type: 'content.part', role: 'assistant', delta: true, item_id: 'old-prefix', turn_id: 'reused-turn',
          part: { type: 'text', text: 'unfinished old prefix' } } });
      if (statusFirst) wsMock.trigger('worker.status', { type: 'worker.status', sessionId: 'A', ...next, status: 'running' });
      wsMock.trigger('worker.stream', { type: 'worker.stream', sessionId: 'A', ...next,
        event: { type: 'assistant', final: true, item_id: 'new-final', turn_id: 'reused-turn',
          message: { content: [{ type: 'text', text: 'new final' }] } } });
      expect(store().getLiveStreamMessages('A').map(message => message.content)).toEqual(['new final']);
      wsMock.trigger('worker.stream', { type: 'worker.stream', sessionId: 'A', ...first,
        event: { type: 'content.part', role: 'assistant', delta: true, item_id: 'old-prefix',
          part: { type: 'text', text: 'late old echo' } } });
      wsMock.trigger('worker.result', { type: 'worker.result', sessionId: 'A', ...next,
        result: 'new final', status: 'done', terminalCoverage: { historyEpoch: 'missed-result', historyRevision: 4 } });
      store().applyHistoryPage('A', { history: [
        { role: 'user', content: 'question' },
        { role: 'assistant', content: 'old persisted final', nativeItemId: 'old-final' },
        { role: 'user', content: 'next question' },
        { role: 'assistant', content: 'new final', nativeItemId: 'new-final' },
      ], total: 4, start: 0, hasMore: false, historyEpoch: 'missed-result', historyRevision: 4 });
    });
    expect(store().currentMessages.filter(message => message.role !== 'system').map(message => message.content))
      .toEqual(['question', 'old persisted final', 'next question', 'new final']);
    expect(store().currentMessages.at(-1)?.role).toBe('system');
  });

  it('keeps separate completed assistant items with distinct native ids in one turn', () => {
    renderHook(() => useWebSocket());

    act(() => {
      const completed = (itemId: string, text: string) => ({
        type: 'assistant', final: true, turn_id: 'turn-multiple-completed',
        item_id: itemId, message: { content: [{ type: 'text', text }] },
      });
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        event: completed('first-completed', 'first reply'),
      });
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        event: completed('second-completed', 'second reply'),
      });
    });

    expect(useSessionStore.getState().currentMessages.filter((m) => m.role === 'assistant'))
      .toEqual([
        { role: 'assistant', content: 'first reply', nativeItemId: 'first-completed', turnId: 'turn-multiple-completed' },
        { role: 'assistant', content: 'second reply', nativeItemId: 'second-completed', turnId: 'turn-multiple-completed' },
      ]);
  });

  it('ignores a late cumulative echo without absorbing the next distinct item', () => {
    renderHook(() => useWebSocket());
    const stream = (event: Record<string, unknown>) => wsMock.trigger('worker.stream', {
      type: 'worker.stream', sessionId: 'A', workerId: 'w1',
      generation: 0, taskSeq: 1, event,
    });
    act(() => {
      stream({ type: 'assistant', final: true, turn_id: 'turn-echo',
        item_id: 'completed-item',
        message: { content: [{ type: 'text', text: 'completed answer' }] } });
      stream({ type: 'content.part', role: 'assistant', delta: true,
        turn_id: 'turn-echo', item_id: 'late-item',
        stream_text: 'completed', part: { type: 'text', text: 'completed' } });
    });
    expect(useSessionStore.getState().currentMessages.filter(m => m.role === 'assistant'))
      .toEqual([{ role: 'assistant', content: 'completed answer', nativeItemId: 'completed-item', turnId: 'turn-echo' }]);
    act(() => {
      stream({ type: 'content.part', role: 'assistant', delta: true,
        turn_id: 'turn-echo', item_id: 'late-item',
        stream_text: 'a new answer', part: { type: 'text', text: 'a new answer' } });
    });
    expect(useSessionStore.getState().currentMessages.filter(m => m.role === 'assistant'))
      .toEqual([
        { role: 'assistant', content: 'completed answer', nativeItemId: 'completed-item', turnId: 'turn-echo' },
        { role: 'assistant', content: 'a new answer', nativeItemId: 'late-item', turnId: 'turn-echo' },
      ]);
  });

  it('streams a new cumulative Codex body after a completed body and intervening tool', () => {
    renderHook(() => useWebSocket());
    const stream = (event: Record<string, unknown>) => wsMock.trigger('worker.stream', {
      type: 'worker.stream', sessionId: 'A', workerId: 'w1',
      generation: 0, taskSeq: 11, event,
    });
    const turn = 'turn-five-stories';
    act(() => {
      stream({ type: 'content.part', role: 'assistant', delta: true,
        turn_id: turn, item_id: 'story-1', stream_text: 'first story',
        part: { type: 'text', text: 'first story' } });
      stream({ type: 'assistant', final: true, turn_id: turn, item_id: 'story-1',
        message: { content: [{ type: 'text', text: 'first story' }] } });
    });
    const expected: Array<[string, string, string]> = [
      ['assistant', 'story-1', 'first story'],
    ];
    for (let story = 2; story <= 5; story += 1) {
      const prefix = `story ${story}`;
      const full = `${prefix} completed`;
      act(() => {
        stream({ type: 'assistant', final: true, turn_id: turn, item_id: `tool-${story}`,
          message: { content: [{ type: 'tool_use', name: 'Command', input: { command: `date-${story}` } }] } });
        stream({ type: 'content.part', role: 'assistant', delta: true,
          turn_id: turn, item_id: `story-${story}`, stream_text: prefix,
          part: { type: 'text', text: prefix } });
        stream({ type: 'content.part', role: 'assistant', delta: true,
          turn_id: turn, item_id: `story-${story}`, stream_text: full,
          part: { type: 'text', text: ' completed' } });
      });
      expected.push(
        ['tool', `tool-${story}`, `Command({"command":"date-${story}"})`],
        ['assistant', `story-${story}`, full],
      );
      expect(useSessionStore.getState().currentMessages.map((row) => [
        row.role, row.nativeItemId, row.content,
      ])).toEqual(expected);
      act(() => {
        stream({ type: 'assistant', final: true, turn_id: turn, item_id: `story-${story}`,
          message: { content: [{ type: 'text', text: full }] } });
      });
    }
  });

  it('keeps one selected-session assistant message across an interleaved turn, result, and history refresh', async () => {
    renderHook(() => useWebSocket());

    act(() => {
      // The native stream identifies the in-flight assistant item with one
      // id, while the completed item may be observed with another id. The
      // turn id is the stable identity for the one assistant reply.
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        event: {
          type: 'content.part', role: 'assistant', delta: true,
          turn_id: 'turn-1', item_id: 'delta-item',
          part: { type: 'text', text: '## Answer\n\n' },
        },
      });
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        event: {
          type: 'assistant', item_id: 'tool-item',
          message: {
            content: [{
              type: 'tool_use', name: 'Command', input: { command: 'true' },
            }],
          },
        },
      });
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        event: {
          type: 'assistant', final: true, turn_id: 'turn-1',
          item_id: 'completed-item',
          message: { content: [{ type: 'text', text: '## Answer\n\nbody' }] },
        },
      });
      wsMock.trigger('worker.result', {
        type: 'worker.result', sessionId: 'A', workerId: 'w1',
        status: 'done', result: '## Answer\n\nbody',
      });
    });

    const messages = useSessionStore.getState().currentMessages;
    expect(messages.filter((message) => message.role === 'assistant')).toEqual([
      { role: 'assistant', content: '## Answer\n\nbody', nativeItemId: 'delta-item', turnId: 'turn-1' },
    ]);
    expect(messages.filter((message) => message.role === 'tool')).toHaveLength(1);
    expect(messages.at(-1)?.role).toBe('system');

    // A browser refresh/re-entry rebuilds currentMessages from the persisted
    // history. That history is the canonical comparison: it contains one
    // assistant reply, not the transient stream item and the result separately.
    apiMock.fetchSessionHistory.mockResolvedValueOnce({
      history: [
        msg('user', 'u0'),
        msg('tool', 'Command({"command":"true"})'),
        msg('assistant', '## Answer\n\nbody'),
      ],
      total: 3,
      hasMore: false,
      start: 0,
    });
    await act(async () => {
      await useSessionStore.getState().selectSession('A');
    });
    expect(useSessionStore.getState().currentMessages.filter((message) => message.role === 'assistant'))
      .toEqual([msg('assistant', '## Answer\n\nbody')]);
  });

  it('renders each selected-session delta through Markdown and keeps the sidebar preview', () => {
    renderHook(() => useWebSocket());
    const chat = render(
      <MessageBubble message={{ role: 'assistant', content: '' }} />,
    );
    const sidebar = render(
      <SessionItem
        session={{
          ...useSessionStore.getState().sessions.find((s) => s.id === 'A')!,
          adapter: 'codex',
        }}
        isActive
      />,
    );

    act(() => {
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        event: {
          type: 'content.part', role: 'assistant', delta: true,
          turn_id: 'turn-render', stream_text: '## Answer\n\n',
          part: { type: 'text', text: '## Answer\n\n' },
        },
      });
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        event: {
          type: 'content.part', role: 'assistant', delta: true,
          turn_id: 'turn-render', stream_text: '## Answer\n\n**body**',
          part: { type: 'text', text: '**body**' },
        },
      });
    });

    expect(useSessionStore.getState().currentMessages.filter((m) => m.role === 'assistant'))
      .toHaveLength(1);
    expect(useSessionStore.getState().currentMessages.at(-1)?.content)
      .toBe('## Answer\n\n**body**');
    chat.rerender(
      <MessageBubble message={useSessionStore.getState().currentMessages.at(-1)!} />,
    );
    expect(chat.container.querySelectorAll('.msg.assistant')).toHaveLength(1);
    expect(sidebar.container.querySelector('.text-xs.text-text-tertiary')?.textContent).toBe('u0');

    act(() => {
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        event: {
          type: 'assistant', final: true, turn_id: 'turn-render',
          item_id: 'completed-item',
          message: { content: [{ type: 'text', text: '## Answer\n\n**body**' }] },
        },
      });
      wsMock.trigger('worker.result', {
        type: 'worker.result', sessionId: 'A', workerId: 'w1',
        status: 'done', result: '## Answer\n\n**body**',
      });
    });

    expect(useSessionStore.getState().currentMessages.filter((m) => m.role === 'assistant'))
      .toHaveLength(1);
    chat.rerender(
      <MessageBubble message={useSessionStore.getState().currentMessages.find((m) => m.role === 'assistant')!} />,
    );
    expect(chat.container.querySelectorAll('.msg.assistant')).toHaveLength(1);
  });

  it('keeps interleaved native items in event order while each item streams', () => {
    renderHook(() => useWebSocket());

    const itemEvent = (itemId: string, text: string, delta = true) => ({
      type: 'assistant', role: 'assistant', delta, item_id: itemId,
      turn_id: 'turn-order', message: { content: [{ type: 'text', text }] },
    });

    act(() => {
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        event: itemEvent('first', 'first'),
      });
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        event: itemEvent('second', 'second'),
      });
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        event: itemEvent('first', '-more'),
      });
    });

    expect(useSessionStore.getState().currentMessages.map((m) => m.content)).toEqual([
      'first-more', 'second',
    ]);

    act(() => {
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        event: {
          type: 'assistant', final: true, item_id: 'first',
          message: { content: [{ type: 'text', text: 'first-final' }] },
        },
      });
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1',
        event: {
          type: 'assistant', final: true, item_id: 'second',
          message: { content: [{ type: 'text', text: 'second-final' }] },
        },
      });
    });

    expect(useSessionStore.getState().currentMessages.map((m) => m.content)).toEqual([
      'first-final', 'second-final',
    ]);
  });

  it('keeps thinking, tools, and content in arrival order across interleaved stream updates', () => {
    renderHook(() => useWebSocket());

    const stream = (event: Record<string, unknown>) => {
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'A', workerId: 'w1', event,
      });
    };

    act(() => {
      // This is the shape emitted by the Codex app-server adapter: reasoning
      // and command items can be visible before the answer text exists.
      stream({
        type: 'content.part', role: 'thinking', delta: true,
        turn_id: 'turn-interleaved', item_id: 'thinking-1',
        part: { type: 'think', think: 'plan ' },
      });
      stream({
        type: 'assistant', role: 'assistant', delta: true,
        turn_id: 'turn-interleaved', item_id: 'tool-1',
        message: { content: [{ type: 'tool_use', name: 'Command', input: { command: 'one' } }] },
      });
      stream({
        type: 'content.part', role: 'thinking', delta: true,
        turn_id: 'turn-interleaved', item_id: 'thinking-2',
        part: { type: 'think', think: 'subplan ' },
      });
      stream({
        type: 'assistant', role: 'assistant', delta: true,
        turn_id: 'turn-interleaved', item_id: 'tool-2',
        message: { content: [{ type: 'tool_use', name: 'Command', input: { command: 'two' } }] },
      });
      stream({
        type: 'content.part', role: 'assistant', delta: true,
        turn_id: 'turn-interleaved', item_id: 'answer-1',
        part: { type: 'text', text: 'Answer ' },
      });
      stream({
        type: 'assistant', role: 'assistant', delta: true, replace: true,
        turn_id: 'turn-interleaved', item_id: 'tool-2',
        message: { content: [{ type: 'tool_use', name: 'Command', input: { command: 'two', output: 'done' } }] },
      });
      stream({
        type: 'content.part', role: 'thinking', delta: true,
        turn_id: 'turn-interleaved', item_id: 'thinking-1',
        part: { type: 'think', think: 'done' },
      });
      stream({
        type: 'content.part', role: 'assistant', delta: true,
        turn_id: 'turn-interleaved', item_id: 'answer-1',
        part: { type: 'text', text: 'body' },
      });
      stream({
        type: 'thinking', role: 'thinking', final: true,
        turn_id: 'turn-interleaved', item_id: 'thinking-2', content: 'subplan done',
      });
      stream({
        type: 'thinking', role: 'thinking', final: true,
        turn_id: 'turn-interleaved', item_id: 'thinking-1', content: 'plan done',
      });
      stream({
        type: 'assistant', role: 'assistant', delta: true, replace: true,
        turn_id: 'turn-interleaved', item_id: 'tool-1',
        message: { content: [{ type: 'tool_use', name: 'Command', input: { command: 'one', output: 'done' } }] },
      });
    });

    expect(useSessionStore.getState().currentMessages).toEqual([
      { role: 'thinking', content: 'plan done', nativeItemId: 'thinking-1', turnId: 'turn-interleaved' },
      { role: 'tool', content: 'Command({"command":"one","output":"done"})', nativeItemId: 'tool-1', turnId: 'turn-interleaved' },
      { role: 'thinking', content: 'subplan done', nativeItemId: 'thinking-2', turnId: 'turn-interleaved' },
      { role: 'tool', content: 'Command({"command":"two","output":"done"})', nativeItemId: 'tool-2', turnId: 'turn-interleaved' },
      { role: 'assistant', content: 'Answer body', nativeItemId: 'answer-1', turnId: 'turn-interleaved' },
    ]);
  });

  it('does not append background-session stream or result messages to the selected chat', () => {
    renderHook(() => useWebSocket());

    act(() => {
      wsMock.trigger('worker.stream', {
        type: 'worker.stream', sessionId: 'B', workerId: 'w1',
        event: {
          type: 'content.part', role: 'assistant', delta: true,
          turn_id: 'turn-background',
          part: { type: 'text', text: 'background' },
        },
      });
      wsMock.trigger('worker.result', {
        type: 'worker.result', sessionId: 'B', workerId: 'w1',
        status: 'done', result: 'background',
      });
    });

    expect(useSessionStore.getState().currentMessages).toEqual([]);
  });

  it('reloads persisted app settings when another client saves them', async () => {
    apiMock.fetchUiSettings.mockResolvedValue({
      notifications: { unreadRecording: ['none'] },
    });
    renderHook(() => useWebSocket());
    await act(async () => {
      wsMock.trigger('settings.uiUpdated', { type: 'settings.uiUpdated' });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(apiMock.fetchUiSettings).toHaveBeenCalled();
    expect(useAppSettingsStore.getState().notifications.unreadRecording).toEqual(['none']);
  });
});
