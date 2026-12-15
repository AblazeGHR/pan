import { beforeEach, expect, it, vi } from 'vitest';
import { useSessionStore, markCompletedLiveRows } from './sessionStore';
import type { Message, Session } from '@/types';

vi.mock('@/services/api', async (original) => ({
  ...(await original<typeof import('@/services/api')>()),
  fetchSessionHistory: vi.fn(() => new Promise(() => {})),
}));
const meta = { workerId: 'worker-a', generation: 1, taskSeq: 1 };
const row = (role: string, content: string, nativeItemId?: string): Message => ({
  role,
  content,
  ...(nativeItemId ? { nativeItemId } : {}),
});
const initial = [row('user', 'question')];
const final = [
  initial[0]!,
  row('tool', 'persisted tool', 'tool-persisted'),
  row('assistant', 'final answer', 'body'),
];
function page(history: Message[], revision = 3, epoch = 'epoch') {
  return {
    history,
    total: history.length,
    start: 0,
    hasMore: false,
    historyEpoch: epoch,
    historyRevision: revision,
  };
}
function finish(revision = 3, scope: typeof meta & { executionSeq?: number } = meta) {
  useSessionStore.getState().reconcileWorkerResult(
    'A',
    {
      result: 'final answer',
      status: 'done',
      terminalCoverage: { historyEpoch: 'epoch', historyRevision: revision },
    },
    scope,
  );
  useSessionStore
    .getState()
    .appendWorkerResultMarker('A', row('system', 'DONE', 'worker.result:one'), scope, {
      historyEpoch: 'epoch',
      historyRevision: revision,
    });
}
function stream() {
  useSessionStore
    .getState()
    .applyLiveStream(
      'A',
      [
        row('tool', 'persisted tool', 'tool-persisted'),
        row('assistant', 'final answer', 'body'),
        row('thinking', 'transient reasoning', 'think-transient'),
        row('tool', 'transient tool progress', 'tool-transient'),
      ],
      meta,
    );
}

it.each(['diff', 'plan'] as const)(
  'seals Codex aggregate %s at DONE even when old task history is outside the loaded page', kind => {
    const store = useSessionStore.getState;
    // A cold entry can observe running before knowing the history boundary.
    useSessionStore.setState({
      sessions: store().sessions.map(session => ({ ...session, history: [], historyTotal: 0 })),
      sessionTranscripts: {}, currentMessages: [],
    });
    store().applyWorkerStatus('A', 'running', meta);
    store().applyHistoryPage('A', {
      ...page(initial, 5001), total: 5001, start: 5000, hasMore: true,
    });
    const aggregate = row(kind === 'diff' ? 'tool' : 'thinking',
      kind === 'diff' ? 'CodexDiff({"diff":"+change"})' : '[x] Inspect', `${kind}:turn-1`);
    aggregate.nativeAggregate = kind;
    store().applyLiveStream('A', [
      row('tool', 'older unloaded tool', 'unloaded-tool'),
      row('assistant', 'final answer', 'body'), aggregate,
    ], meta);
    expect(store().currentMessages).toContainEqual(aggregate);
    finish(5003);
    store().applyHistoryPage('A', {
      ...page(final, 5003), total: 5003, start: 5000, hasMore: true,
    });
    expect(store().currentMessages.some(message => message.nativeItemId === `${kind}:turn-1`)).toBe(false);
    expect(store().currentMessages.some(message => message.nativeItemId === 'unloaded-tool')).toBe(true);
    expect(store().currentMessages.filter(message => message.content === 'final answer')).toHaveLength(1);
    expect(store().currentMessages.filter(message => message.content === 'DONE')).toHaveLength(1);
  },
);

it('removes interrupted live fragments on restart while preserving canonical rows and local input', () => {
  const store = useSessionStore.getState;
  store().applyLiveStream('A', [row('assistant', 'old prefix', 'interrupted-body')], meta);
  store().appendLocalMessage('A', row('user', 'queued while running'));
  store().clearLiveStream('A');
  expect(store().currentMessages.map(message => message.content)).toEqual(['question', 'queued while running']);
  expect(store().sessionTranscripts.A!.runtime.some(message => message.nativeItemId === 'interrupted-body')).toBe(false);
});

it.each([false, true])('preserves persisted partial output at lifecycle replacement (terminal=%s)', terminal => {
  const store = useSessionStore.getState;
  const partial = row('assistant', 'persisted partial', 'partial-body');
  store().applyLiveStream('A', [partial, row('assistant', 'unpersisted prefix', 'orphan-body')], meta);
  store().applyHistoryPage('A', page([...initial, { ...partial, messageId: 'pan:persisted' }], 2));
  store().appendLocalMessage('A', row('user', 'keep input'));
  if (terminal) store().applyWorkerStatus('A', null, meta, true);
  else store().clearLiveStream('A');
  expect(store().currentMessages.map(message => message.content)).toEqual(['question', 'persisted partial', 'keep input']);
  store().applyWorkerStatus('A', 'running', { ...meta, generation: 2, taskSeq: 2 });
  store().applyLiveStream('A', [row('assistant', 'new body', 'new-body')], { ...meta, generation: 2, taskSeq: 2 });
  expect(store().currentMessages.some(message => message.nativeItemId === 'orphan-body')).toBe(false);
  expect(store().currentMessages.some(message => message.nativeItemId === 'new-body')).toBe(true);
});
beforeEach(() => {
  const session: Session = {
    id: 'A',
    name: 'A',
    adapter: 'codex',
    history: initial,
    historyTotal: 1,
    historyEpoch: 'epoch',
    historyRevision: 1,
    alwaysThinkingEnabled: false,
    effort: '',
    workerId: 'worker-a',
    workerStatus: 'running',
  };
  useSessionStore.setState({
    sessions: [session],
    currentSessionId: 'A',
    currentMessages: [],
    sessionTranscripts: {},
    liveStreamBuffers: {},
    terminalWatermarks: {},
    _historyRefreshSeq: {},
    serverEpoch: 'server',
  });
  useSessionStore.getState().applyHistoryPage('A', page(initial, 1));
});

it('keeps live text when the first server epoch snapshot trails a cold-start delta', () => {
  const store = useSessionStore.getState;
  useSessionStore.setState({ serverEpoch: null });
  store().applyLiveStream('A', [row('assistant', 'visible prefix', 'body')], {
    ...meta, serverEpoch: 'server',
  });
  expect(store().currentMessages.some(m => m.content === 'visible prefix')).toBe(true);
  store().acceptServerEpoch('server');
  expect(store().currentMessages.some(m => m.content === 'visible prefix')).toBe(true);
  store().applyHistoryPage('A', page(initial, 1));
  expect(store().currentMessages.some(m => m.content === 'visible prefix')).toBe(true);
  store().applyLiveStream('A', [row('assistant', 'visible prefix continues', 'body')], {
    ...meta, serverEpoch: 'server',
  });
  expect(store().currentMessages.filter(m => m.nativeItemId === 'body').map(m => m.content))
    .toEqual(['visible prefix continues']);
});

it('does not consume a same-content canonical sibling with a different native identity', () => {
  const store = useSessionStore.getState;
  store().applyLiveStream('A', [row('assistant', 'same body', 'live-one')], meta);
  store().applyHistoryPage('A', page([...initial, row('assistant', 'same body', 'durable-other')], 2));
  expect(store().currentMessages.filter(m => m.content === 'same body').map(m => m.nativeItemId))
    .toEqual(['durable-other', 'live-one']);
});

it.each(['matched', 'wrong-terminal', 'missing-anchor', 'stale'] as const)(
  'converges a cold task through its persisted terminal anchor only with complete proof (%s)', proof => {
    const store = useSessionStore.getState;
    useSessionStore.setState({ sessions: store().sessions.map(s => ({ ...s, history: [], historyTotal: 0 })),
      currentMessages: [], sessionTranscripts: {}, liveStreamBuffers: {} });
    store().applyWorkerStatus('A', 'running', meta);
    store().applyHistoryPage('A', { ...page(initial, 1), start: 5000, total: 5001, hasMore: true });
    const body = { ...row('assistant', 'final answer', 'body'), messageId: 'pan:body' };
    const reasoning = row('thinking', 'real reasoning', 'thought');
    const sameA = row('assistant', 'same body', 'same-a');
    const sameB = row('assistant', 'same body', 'same-b');
    const live = [row('assistant', 'prefix', 'body'), row('thinking', '', 'orphan'), reasoning, sameA, sameB];
    markCompletedLiveRows([sameA, sameB]);
    store().applyLiveStream('A', live, { ...meta, finalItemId: 'body' });
    store().reconcileWorkerResult('A', { result: 'final answer', status: 'done',
      historyTerminalId: proof === 'wrong-terminal' ? 'pan:other-terminal' : 'pan:terminal',
      terminalCoverage: { historyEpoch: 'epoch', historyRevision: 7 } }, meta);
    const terminal: Message = { role: 'system', content: '', kind: 'terminal', messageId: 'pan:terminal',
      terminal: { eventId: 'terminal-event', terminalKey: 'terminal-key', status: 'done',
        occurredAt: '2026-12-15T00:00:00Z', order: 1,
        anchorMessageId: proof === 'missing-anchor' ? 'pan:unloaded' : 'pan:body',
        taskSeq: 1, taskId: null, executionSeq: null, workerId: 'worker-a', generation: 1 } };
    const history = [...initial, reasoning, sameA, { ...sameA }, sameB, body, terminal];
    store().applyHistoryPage('A', { ...page(history, proof === 'stale' ? 6 : 7),
      start: 5000, total: 5007, hasMore: true });
    if (proof === 'matched') {
      expect(store().currentMessages.map(m => [m.role, m.content, m.nativeItemId]))
        .toEqual(history.map(m => [m.role, m.content, m.nativeItemId]));
      expect(store().sessionTranscripts.A!.completedRuns).toHaveLength(0);
      expect(store().sessionTranscripts.A!.runtime).toHaveLength(0);
    } else {
      expect(store().sessionTranscripts.A!.completedRuns).toHaveLength(1);
      expect(store().sessionTranscripts.A!.runtime.some(m => m.nativeItemId === 'orphan')).toBe(true);
    }
  },
);

it.each([false, true])(
  'removes non-durable blocks only after final task history is loaded (page before done=%s)',
  (beforeDone) => {
    stream();
    if (beforeDone) useSessionStore.getState().applyHistoryPage('A', page(final));
    finish();
    if (!beforeDone) useSessionStore.getState().applyHistoryPage('A', page(final));
    expect(useSessionStore.getState().currentMessages.map((message) => message.content)).toEqual([
      'question',
      'persisted tool',
      'final answer',
      'DONE',
    ]);
    expect(
      useSessionStore
        .getState()
        .sessionTranscripts.A!.runtime.some((message) => message.content.startsWith('transient')),
    ).toBe(false);
  },
);

it('retains transient rows while terminal history coverage is stale or incomplete', () => {
  stream();
  finish();
  useSessionStore.getState().applyHistoryPage('A', page(initial, 2));
  expect(
    useSessionStore
      .getState()
      .currentMessages.some((message) => message.content === 'transient reasoning'),
  ).toBe(true);
  useSessionStore
    .getState()
    .applyHistoryPage('A', { ...page([final[2]!]), total: 3, start: 2, hasMore: true });
  expect(
    useSessionStore
      .getState()
      .currentMessages.some((message) => message.content === 'transient reasoning'),
  ).toBe(true);
});

it('retains a completed scope when its loaded tail has no identifiable task boundary', () => {
  const tools = Array.from({ length: 60 }, (_, index) =>
    row('tool', `persisted tool ${index}`, `tool-${index}`));
  const history = [...initial, ...tools, row('assistant', 'final answer', 'body')];
  useSessionStore.getState().applyLiveStream('A', [
    ...tools, row('assistant', 'final answer', 'body'),
    row('thinking', 'transient old reasoning', 'old-reasoning'),
  ], meta);
  finish(history.length);
  useSessionStore.getState().applyHistoryPage('A', {
    ...page(history.slice(-50), history.length),
    total: history.length, start: history.length - 50, hasMore: true,
  });
  expect(useSessionStore.getState().currentMessages.map(message => message.content))
    .toContain('transient old reasoning');
});

it.each([false, true, 'later-completed'])('converges a task whose running status arrived before its history boundary was loaded (new task=%s)', (newTask) => {
  const scope = { ...meta, executionSeq: 2 };
  useSessionStore.setState({
    sessions: useSessionStore.getState().sessions.map(session => ({
      ...session, history: [], historyTotal: 0,
    })),
    sessionTranscripts: {}, currentMessages: [],
  });
  useSessionStore.getState().applyWorkerStatus('A', 'running', scope);
  useSessionStore.getState().applyHistoryPage('A', {
    ...page(initial, 5001), total: 5001, start: 5000, hasMore: true,
  });
  useSessionStore.getState().applyLiveStream('A', [
    row('tool', 'persisted tool', 'tool-persisted'),
    row('assistant', 'final answer', 'body'),
    row('thinking', '', 'old-reasoning'),
  ], scope);
  expect(useSessionStore.getState().liveStreamBuffers.A!.historyStartOffset).toBe(0);
  finish(5003, scope);
  if (newTask) {
    const next = { ...scope, taskSeq: 2, executionSeq: 3 };
    useSessionStore.getState().applyWorkerStatus('A', 'running', next);
    useSessionStore.getState().applyLiveStream('A', [
      row('thinking', 'new task reasoning', 'new-reasoning'),
    ], next);
  }
  const laterRows = newTask === 'later-completed' ? [
    row('user', 'later completed question'),
    row('assistant', 'later completed answer', 'later-body'),
  ] : [];
  useSessionStore.getState().applyHistoryPage('A', {
    ...page([...final, ...laterRows], 5003 + laterRows.length),
    total: 5003 + laterRows.length, start: 5000, hasMore: true,
  });
  expect(useSessionStore.getState().currentMessages.some(message =>
    message.nativeItemId === 'old-reasoning')).toBe(false);
  expect(useSessionStore.getState().currentMessages.map(message => message.content))
    .toEqual(['question', 'persisted tool', 'final answer', 'DONE',
      ...laterRows.map(message => message.content),
      ...(newTask ? ['new task reasoning'] : [])]);
});

it('keeps canonical thinking and tools even when their final text differs from live progress', () => {
  stream();
  finish(4);
  useSessionStore
    .getState()
    .applyHistoryPage(
      'A',
      page(
        [...final.slice(0, 2), row('thinking', 'durable reasoning', 'think-transient'), final[2]!],
        4,
      ),
    );
  const contents = useSessionStore.getState().currentMessages.map((message) => message.content);
  expect(contents).toContain('durable reasoning');
  expect(contents).toContain('persisted tool');
  expect(contents).not.toContain('transient reasoning');
  expect(contents).not.toContain('transient tool progress');
});

it('clears the empty orphan without discarding nonempty runtime outside the loaded task region', () => {
  useSessionStore.setState({
    sessions: useSessionStore.getState().sessions.map(session => ({
      ...session, history: [], historyTotal: 0,
    })),
    sessionTranscripts: {}, currentMessages: [],
  });
  useSessionStore.getState().applyWorkerStatus('A', 'running', meta);
  useSessionStore.getState().applyHistoryPage('A', {
    ...page(initial, 5001), total: 5001, start: 5000, hasMore: true,
  });
  useSessionStore.getState().applyLiveStream('A', [
    row('tool', 'older unloaded tool', 'unloaded-tool'),
    row('assistant', 'final answer', 'body'),
    row('thinking', '', 'empty-orphan'),
  ], meta);
  finish(5003);
  useSessionStore.getState().applyHistoryPage('A', {
    ...page(final, 5003), total: 5003, start: 5000, hasMore: true,
  });
  const contents = useSessionStore.getState().currentMessages.map(message => message.content);
  expect(contents).toContain('older unloaded tool');
  expect(useSessionStore.getState().currentMessages.some(message =>
    message.nativeItemId === 'empty-orphan')).toBe(false);
  expect(useSessionStore.getState().sessionTranscripts.A!.completedRuns).toHaveLength(1);
});

it('does not discard live progress for a legacy result without authoritative coverage', () => {
  stream();
  useSessionStore.getState().reconcileWorkerResult('A', { result: 'final answer' }, meta);
  useSessionStore.getState().applyHistoryPage('A', page(final));
  expect(
    useSessionStore
      .getState()
      .currentMessages.some((message) => message.content === 'transient reasoning'),
  ).toBe(true);
});

it('preserves a newer running task while converging the completed task', () => {
  stream();
  finish();
  const next = { ...meta, taskSeq: 2 };
  useSessionStore.getState().applyWorkerStatus('A', 'running', next);
  useSessionStore
    .getState()
    .applyLiveStream('A', [row('thinking', 'new task reasoning', 'new-think')], next);
  useSessionStore.getState().applyHistoryPage('A', page(final));
  const contents = useSessionStore.getState().currentMessages.map((message) => message.content);
  expect(contents).not.toContain('transient reasoning');
  expect(contents).toContain('new task reasoning');
  expect(contents).toContain('DONE');
});

it('converges consecutive completed tasks even when the first history response was delayed', () => {
  stream();
  finish();
  const next = { ...meta, taskSeq: 2 };
  useSessionStore.getState().applyWorkerStatus('A', 'running', next);
  useSessionStore
    .getState()
    .applyLiveStream(
      'A',
      [
        row('assistant', 'second answer', 'second-body'),
        row('tool', 'second transient', 'second-tool'),
      ],
      next,
    );
  useSessionStore
    .getState()
    .reconcileWorkerResult(
      'A',
      { result: 'second answer', terminalCoverage: { historyEpoch: 'epoch', historyRevision: 5 } },
      next,
    );
  useSessionStore
    .getState()
    .applyHistoryPage(
      'A',
      page(
        [
          ...final,
          row('user', 'second question'),
          row('assistant', 'second answer', 'second-body'),
        ],
        5,
      ),
    );
  const contents = useSessionStore.getState().currentMessages.map((message) => message.content);
  expect(contents).not.toContain('transient reasoning');
  expect(contents).not.toContain('second transient');
  expect(contents.filter((content) => content === 'second answer')).toHaveLength(1);
});

it.each(['thinking', 'tool', 'assistant'].flatMap(role => [false, true].flatMap(statusFirst =>
  [false, true].map(historyFirst => ({ role, statusFirst, historyFirst })))))(
  'converges missed-result leftovers ($role, running=$statusFirst, history=$historyFirst)', ({ role, statusFirst, historyFirst }) => {
    const store = useSessionStore.getState;
    const old = { ...meta, executionSeq: 1 };
    store().applyLiveStream('A', [
      row('assistant', 'final answer', 'body'), row(role, 'orphan-progress', 'orphan'),
    ], old);
    if (historyFirst) store().applyHistoryPage('A', page(final));
    const next = { ...meta, taskSeq: 2, executionSeq: 2 };
    if (statusFirst) store().applyWorkerStatus('A', 'running', next);
    store().applyLiveStream('A', [row('assistant', 'next answer', 'next-body')], next);
    const history = [...final, row('user', 'next prompt'), row('assistant', 'next answer', 'next-body')];
    store().reconcileWorkerResult('A', { result: 'next answer', terminalCoverage: {
      historyEpoch: 'epoch', historyRevision: 5,
    } }, next);
    store().appendWorkerResultMarker('A', row('system', 'DONE', 'worker.result:next'), next, {
      historyEpoch: 'epoch', historyRevision: 5,
    });
    store().applyHistoryPage('A', page(history, 5));
    expect(store().currentMessages.filter(message => message.role !== 'system').map(message => message.content))
      .toEqual(history.map(message => message.content));
  },
);

it('keeps missed-result provisional rows until newer history covers their whole region', () => {
  const store = useSessionStore.getState;
  const old = { ...meta, executionSeq: 1 };
  store().applyLiveStream('A', [row('assistant', 'pending', 'old-pending')], old);
  store().applyWorkerStatus('A', 'running', { ...meta, taskSeq: 2, executionSeq: 2 });
  store().applyHistoryPage('A', page(initial, 1));
  expect(store().currentMessages.some(row => row.nativeItemId === 'old-pending')).toBe(true);
  store().applyHistoryPage('A', { ...page([final[2]!], 3), start: 2, total: 3, hasMore: true });
  expect(store().currentMessages.some(row => row.nativeItemId === 'old-pending')).toBe(true);
  store().applyHistoryPage('A', page(final, 3));
  expect(store().currentMessages.some(row => row.nativeItemId === 'old-pending')).toBe(false);
});

it('does not retire same-execution Steer when taskSeq changes', () => {
  const store = useSessionStore.getState;
  const execution = { ...meta, executionSeq: 7 };
  const body = row('assistant', 'still running', 'same-execution');
  store().applyLiveStream('A', [body], execution);
  expect(store().getLiveStreamMessages('A', { ...execution, taskSeq: 2 })).toEqual([body]);
  store().applyLiveStream('A', [{ ...body, content: 'still running after steer' }], { ...execution, taskSeq: 2 });
  expect(store().sessionTranscripts.A!.retiredRuns).toBeUndefined();
});

it('converges a background superseded task without touching the selected Session', () => {
  const store = useSessionStore.getState;
  store().applyLiveStream('A', [row('assistant', 'old prefix', 'background-orphan')], { ...meta, executionSeq: 1 });
  const selected: Message[] = [row('user', 'B visible')];
  useSessionStore.setState(state => ({ currentSessionId: 'B', currentMessages: selected,
    sessions: [...state.sessions, { ...state.sessions[0]!, id: 'B', history: selected }] }));
  const next = { ...meta, taskSeq: 2, executionSeq: 2 };
  store().applyLiveStream('A', [row('assistant', 'next', 'new')], next);
  store().applyHistoryPage('A', page(final, 3));
  expect(store().currentMessages).toBe(selected);
  expect(store().sessionTranscripts.A!.runtime.some(row => row.nativeItemId === 'background-orphan')).toBe(false);
  expect(store().sessionTranscripts.A!.runtime.some(row => row.nativeItemId === 'new')).toBe(true);
});
