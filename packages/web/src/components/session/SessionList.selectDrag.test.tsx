// @vitest-environment jsdom
// Select-mode pointer interactions:
//   1. a press-and-drag sweep toggles each crossed Session once per gesture,
//   2. the dedicated drag gutter never selects,
//   3. dragging a selected Session drags the whole selection through the same
//      manage / order persistence path as a normal single drag, including the
//      existing cycle and cross-tree rejections.
// The real-backend API surface is mocked at the same boundary as
// SessionList.drag.realBackend.test.tsx so these assertions cover the
// production (non-mock) branch.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, fireEvent, act, cleanup, waitFor } from '@testing-library/react';
import { SessionList } from './SessionList';
import { useSessionStore } from '@/stores/sessionStore';
import { useUIStore } from '@/stores/uiStore';
import { useAppSettingsStore, DEFAULT_SETTINGS } from '@/stores/appSettingsStore';
import type { Session } from '@/types';

const apiMocks = vi.hoisted(() => ({
  claim: vi.fn(),
  unclaim: vi.fn(),
  reorder: vi.fn(),
  reorderPins: vi.fn(),
  fetchSessions: vi.fn(),
}));

vi.mock('@/services/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/api')>();
  return {
    ...actual,
    claimSession: apiMocks.claim,
    unclaimSession: apiMocks.unclaim,
    reorderSessions: apiMocks.reorder,
    reorderPinnedSessions: apiMocks.reorderPins,
    fetchSessions: apiMocks.fetchSessions,
  };
});

function mk(id: string, name: string, extra: Partial<Session> = {}): Session {
  return {
    id,
    name,
    alwaysThinkingEnabled: false,
    effort: '',
    history: [],
    updatedAt: new Date(Date.UTC(2026, 0, 1) - id.charCodeAt(0) * 60_000).toISOString(),
    ...extra,
  };
}

// ── Deterministic layout for hit-testing (jsdom has no real layout) ──
const CARD_H = 64;
let layout: Record<string, number> = { A: 0, B: 64, C: 128, D: 192 };
const NULL_RECT = {
  top: 0, bottom: 0, height: 0, width: 0, left: 0, right: 0, x: 0, y: 0,
  toJSON: () => {},
};
let rectSpy: ReturnType<typeof vi.spyOn> | null = null;

function stubCardRects(layoutMap: Record<string, number> = layout) {
  rectSpy = vi
    .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    .mockImplementation(function (this: HTMLElement) {
      const id = this.dataset?.sessionCardId;
      if (id && layoutMap[id] !== undefined) {
        return {
          ...NULL_RECT,
          top: layoutMap[id],
          bottom: layoutMap[id] + CARD_H,
          height: CARD_H,
          width: 300,
          right: 300,
          y: layoutMap[id],
        };
      }
      return { ...NULL_RECT };
    });
}

function pressCard(el: HTMLElement, x: number, y: number) {
  act(() => {
    el.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: x, clientY: y }),
    );
  });
}

function pointerMove(x: number, y: number) {
  act(() => {
    window.dispatchEvent(new MouseEvent('pointermove', { clientX: x, clientY: y, bubbles: true }));
  });
}

function pointerUp() {
  act(() => {
    window.dispatchEvent(new Event('pointerup', { bubbles: true }));
  });
}

async function flushAsync() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function card(container: HTMLElement, id: string): HTMLElement {
  return container.querySelector(`[data-session-card-id="${id}"]`) as HTMLElement;
}

function gutter(container: HTMLElement, id: string): HTMLElement {
  return container.querySelector(
    `[data-session-card-id="${id}"] [data-testid="drag-handle"]`,
  ) as HTMLElement;
}

function selected(): string[] {
  return [...useSessionStore.getState().selectedIds].sort();
}

describe('SessionList select-mode sweep selection', () => {
  beforeEach(() => {
    localStorage.clear();
    useAppSettingsStore.setState({ ...DEFAULT_SETTINGS, loaded: true, showGroupBy: true });
    layout = { A: 0, B: 64, C: 128, D: 192 };
    useSessionStore.setState({
      sessions: [
        mk('A', 'Alpha'),
        mk('B', 'Bravo'),
        mk('C', 'Charlie'),
        mk('D', 'Delta'),
      ],
      currentSessionId: null,
      multiSelectMode: true,
      selectedIds: new Set<string>(),
      sessionsLoading: false,
      currentMessages: [],
      hasMoreMessages: false,
      historyLoading: false,
      initialLoading: false,
      historyLoadEnd: 0,
      _loadSeq: 0,
      _sessionWsTouchedSeq: {},
    });
    useUIStore.setState({
      groupBy: 'none',
      sortBy: 'recent',
      customOrder: [],
      searchQuery: '',
      specialFilters: new Set(),
      hiddenSessionIds: new Set(),
      collapsedGroups: new Set(),
      toastQueue: [],
    });
    apiMocks.claim.mockReset();
    apiMocks.unclaim.mockReset();
    apiMocks.reorder.mockReset();
    apiMocks.reorderPins.mockReset();
    apiMocks.fetchSessions.mockReset();
    apiMocks.fetchSessions.mockImplementation(async () => []);
    stubCardRects();
  });

  afterEach(() => {
    rectSpy?.mockRestore();
    rectSpy = null;
  });

  it('a press-move across card bodies adds every crossed Session and never starts a sort drag', () => {
    const { container } = render(<SessionList />);

    pressCard(card(container, 'A'), 10, 20);
    pointerMove(10, 96); // Bravo
    pointerMove(10, 160); // Charlie
    pointerUp();

    expect(selected()).toEqual(['A', 'B', 'C']);
    expect(useSessionStore.getState().currentSessionId).toBeNull();
    // Sweep selection must stay strictly separate from the drag engine.
    expect(container.querySelector('[data-drag-ghost]')).toBeNull();
    expect(apiMocks.claim).not.toHaveBeenCalled();
    expect(apiMocks.reorder).not.toHaveBeenCalled();
  });

  it('mixed sweep toggles each hit once across reversals and resets for the next gesture', () => {
    useSessionStore.setState({ selectedIds: new Set(['A', 'C', 'D']) });
    const onSessionClick = vi.fn();
    const { container } = render(<SessionList onSessionClick={onSessionClick} />);

    pressCard(card(container, 'A'), 10, 20);
    pointerMove(10, 160);
    expect(selected()).toEqual(['B', 'D']);
    pointerMove(10, 20);
    pointerMove(10, 160);
    pointerMove(10, 20);
    expect(selected()).toEqual(['B', 'D']);
    pointerUp();
    fireEvent.click(card(container, 'A')); // Browser's release click is suppressed.
    expect(selected()).toEqual(['B', 'D']);
    expect(useSessionStore.getState().currentSessionId).toBeNull();
    expect(onSessionClick).not.toHaveBeenCalled();

    pressCard(card(container, 'A'), 10, 20);
    pointerMove(10, 160);
    pointerUp();
    fireEvent.click(card(container, 'C'));
    expect(selected()).toEqual(['A', 'C', 'D']);
    expect(onSessionClick).not.toHaveBeenCalled();
    expect(container.querySelector('[data-drag-ghost]')).toBeNull();
    expect(apiMocks.claim).not.toHaveBeenCalled();
    expect(apiMocks.reorder).not.toHaveBeenCalled();
  });

  it('normal-mode hold selects the origin once even when moving away and back', () => {
    vi.useFakeTimers();
    try {
      useSessionStore.setState({ multiSelectMode: false });
      const onSessionClick = vi.fn();
      const { container } = render(<SessionList onSessionClick={onSessionClick} />);
      const event = new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 10, clientY: 20 });
      Object.defineProperty(event, 'pointerType', { value: 'mouse' });
      fireEvent(card(container, 'A'), event);
      act(() => vi.advanceTimersByTime(500));
      expect(selected()).toEqual(['A']);
      pointerMove(10, 160);
      pointerMove(10, 20);
      pointerUp();
      fireEvent.click(card(container, 'A'));
      expect(selected()).toEqual(['A', 'B', 'C']);
      expect(onSessionClick).not.toHaveBeenCalled();
      expect(useSessionStore.getState().currentSessionId).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('pressing the drag gutter never starts a sweep or changes the selection', () => {
    const { container } = render(<SessionList />);

    pressCard(gutter(container, 'A'), 10, 20);
    // Crossing two cards while the press started on the gutter is a drag,
    // not a sweep.
    pointerMove(10, 96);
    pointerMove(10, 160);
    pointerUp();
    fireEvent.click(gutter(container, 'A'));

    expect(selected()).toEqual([]);
    expect(useSessionStore.getState().currentSessionId).toBeNull();
  });

  it('a plain click opens and selects, and a repeat click opens and deselects', () => {
    const { container } = render(<SessionList />);

    fireEvent.click(card(container, 'B'));
    expect(selected()).toEqual(['B']);
    expect(useSessionStore.getState().currentSessionId).toBe('B');

    fireEvent.click(card(container, 'B'));
    expect(selected()).toEqual([]);
    expect(useSessionStore.getState().currentSessionId).toBe('B');
  });
});

describe('SessionList select-mode selection drag', () => {
  let serverSessions: Session[];

  beforeEach(() => {
    localStorage.clear();
    useAppSettingsStore.setState({ ...DEFAULT_SETTINGS, loaded: true, showGroupBy: true });
    layout = { A: 0, B: 64, C: 128, D: 192 };
    const sessions = [mk('A', 'Alpha'), mk('B', 'Bravo'), mk('C', 'Charlie'), mk('D', 'Delta')];
    serverSessions = sessions.map((session) => ({ ...session }));
    useSessionStore.setState({
      sessions,
      currentSessionId: null,
      multiSelectMode: true,
      selectedIds: new Set<string>(),
      sessionsLoading: false,
      currentMessages: [],
      hasMoreMessages: false,
      historyLoading: false,
      initialLoading: false,
      historyLoadEnd: 0,
      _loadSeq: 0,
      _sessionWsTouchedSeq: {},
    });
    useUIStore.setState({
      groupBy: 'none',
      sortBy: 'recent',
      customOrder: [],
      searchQuery: '',
      specialFilters: new Set(),
      hiddenSessionIds: new Set(),
      collapsedGroups: new Set(),
      toastQueue: [],
    });
    apiMocks.claim.mockReset();
    apiMocks.unclaim.mockReset();
    apiMocks.reorder.mockReset();
    apiMocks.reorderPins.mockReset();
    apiMocks.fetchSessions.mockReset();
    apiMocks.fetchSessions.mockImplementation(async () =>
      JSON.parse(JSON.stringify(serverSessions)),
    );
    apiMocks.claim.mockImplementation(async (managerId: string, sessionId: string) => {
      const target = serverSessions.find((session) => session.id === sessionId);
      if (target) target.managedBy = managerId;
      return { ok: true };
    });
    apiMocks.unclaim.mockImplementation(async (managerId: string, sessionId: string) => {
      const target = serverSessions.find((session) => session.id === sessionId);
      if (target && target.managedBy === managerId) target.managedBy = null;
      return { ok: true };
    });
    apiMocks.reorder.mockImplementation(async (sessionIds: string[]) => {
      const byId = new Map(serverSessions.map((session) => [session.id, session]));
      const rest = serverSessions.filter((session) => !sessionIds.includes(session.id));
      serverSessions = [...sessionIds, ...rest.map((session) => session.id)]
        .map((id) => byId.get(id))
        .filter((session): session is Session => Boolean(session));
      return { ok: true, order: serverSessions.map((session) => session.id) };
    });
    stubCardRects();
  });

  afterEach(() => {
    rectSpy?.mockRestore();
    rectSpy = null;
  });

  it('dragging any selected Session drags the whole selection (center manage)', async () => {
    useSessionStore.setState({ selectedIds: new Set(['A', 'C']) });
    const { container } = render(<SessionList />);

    pressCard(gutter(container, 'A'), 10, 10);
    pointerMove(10, 96); // Bravo center band
    pointerUp();

    await waitFor(() => expect(apiMocks.claim).toHaveBeenCalledTimes(2));
    expect(apiMocks.claim).toHaveBeenCalledWith('B', 'A');
    expect(apiMocks.claim).toHaveBeenCalledWith('B', 'C');
    expect(apiMocks.reorder).not.toHaveBeenCalled();
    await flushAsync();

    expect(useSessionStore.getState().sessions.find((s) => s.id === 'A')!.managedBy).toBe('B');
    expect(useSessionStore.getState().sessions.find((s) => s.id === 'C')!.managedBy).toBe('B');
    expect(selected()).toEqual(['A', 'C']);
  });

  it('an edge drop reorders every selected member contiguously and keeps unselected order', async () => {
    useSessionStore.setState({ selectedIds: new Set(['A', 'C']) });
    const { container } = render(<SessionList />);

    pressCard(gutter(container, 'A'), 10, 10);
    pointerMove(10, 252); // Delta bottom edge → insert after Delta
    pointerUp();

    await waitFor(() => expect(apiMocks.reorder).toHaveBeenCalledTimes(1));
    expect(apiMocks.reorder).toHaveBeenCalledWith(['B', 'D', 'A', 'C']);
    expect(apiMocks.claim).not.toHaveBeenCalled();
    await flushAsync();

    expect(useUIStore.getState().sortBy).toBe('custom');
    expect(useUIStore.getState().customOrder).toEqual(['B', 'D', 'A', 'C']);
  });

  it('dragging a Session outside the selection drags only that Session', async () => {
    useSessionStore.setState({ selectedIds: new Set(['C']) });
    const { container } = render(<SessionList />);

    pressCard(gutter(container, 'A'), 10, 10);
    pointerMove(10, 96);
    pointerUp();

    await waitFor(() => expect(apiMocks.claim).toHaveBeenCalledTimes(1));
    expect(apiMocks.claim).toHaveBeenCalledWith('B', 'A');
    expect(apiMocks.claim).not.toHaveBeenCalledWith('B', 'C');
    await flushAsync();
    expect(useSessionStore.getState().sessions.find((s) => s.id === 'C')!.managedBy).toBeUndefined();
    expect(selected()).toEqual(['C']);
  });

  it('rejects a selection drop onto a descendant of one of its members', async () => {
    layout = { P: 0, C: 64, X: 128 };
    rectSpy?.mockRestore();
    stubCardRects(layout);
    const sessions = [
      mk('P', 'Parent'),
      mk('C', 'Child', { managedBy: 'P' }),
      mk('X', 'Other'),
    ];
    serverSessions = sessions.map((session) => ({ ...session }));
    useSessionStore.setState({ sessions, selectedIds: new Set(['P', 'X']) });
    const { container } = render(<SessionList />);

    pressCard(gutter(container, 'P'), 10, 10);
    pointerMove(10, 96); // Child center band: Child can never manage Parent
    pointerUp();

    await flushAsync();
    expect(apiMocks.claim).not.toHaveBeenCalled();
    expect(apiMocks.unclaim).not.toHaveBeenCalled();
    expect(apiMocks.reorder).not.toHaveBeenCalled();
    expect(
      useUIStore.getState().toastQueue.some((toast) => toast.message.includes('禁止')),
    ).toBe(true);
    expect(useSessionStore.getState().sessions.find((s) => s.id === 'P')!.managedBy).toBeUndefined();
    expect(selected()).toEqual(['P', 'X']);
  });

  it('keeps sweep and selection drag working in a narrow viewport', () => {
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query.includes('max-width: 767px'),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as typeof window.matchMedia;
    try {
      const { container } = render(<SessionList />);
      expect(container.querySelectorAll('[data-testid="drag-handle"]').length).toBe(4);

      pressCard(card(container, 'A'), 10, 20);
      pointerMove(10, 160);
      pointerUp();

      expect(selected()).toEqual(['A', 'B', 'C']);
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });
});

// Entering Select from a normal-mode hold re-renders the list (hidden
// Sessions appear, the checkbox + selection bar change the layout). The card
// that was pressed must end up under the pointer again at the same intra-card
// offset, by scrolling ONLY the list's own container — and a clamped
// correction must never let the following sweep toggle a row the pointer was
// merely left over.
describe('SessionList normal-mode hold re-parks the pressed Session', () => {
  // Deterministic geometry: Select reveals two hidden cards ABOVE the origin.
  const NORMAL_LAYOUT: Record<string, number> = { A: 0, B: 64, C: 128, D: 192 };
  const SELECT_LAYOUT: Record<string, number> = {
    H1: 0, H2: 64, A: 128, B: 192, C: 256, D: 320,
  };
  let scrollTop = 0;
  let scrollHeight = 384;
  let clientHeight = 300;

  function stubAnchoredRects() {
    rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        const id = this.dataset?.sessionCardId;
        if (!id) return { ...NULL_RECT };
        const map = useSessionStore.getState().multiSelectMode ? SELECT_LAYOUT : NORMAL_LAYOUT;
        const layoutTop = map[id];
        if (layoutTop === undefined) return { ...NULL_RECT };
        const top = layoutTop - scrollTop;
        return { ...NULL_RECT, top, bottom: top + CARD_H, height: CARD_H, width: 300, right: 300, y: top };
      });
  }

  function makeScrollable(container: HTMLElement) {
    container.style.overflowY = 'auto';
    Object.defineProperty(container, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });
    Object.defineProperty(container, 'scrollHeight', {
      configurable: true,
      get: () => scrollHeight,
    });
    Object.defineProperty(container, 'clientHeight', {
      configurable: true,
      get: () => clientHeight,
    });
  }

  function pressWithMouse(el: HTMLElement, x: number, y: number) {
    const event = new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: x, clientY: y });
    Object.defineProperty(event, 'pointerType', { value: 'mouse' });
    act(() => {
      el.dispatchEvent(event);
    });
  }

  beforeEach(() => {
    localStorage.clear();
    useAppSettingsStore.setState({ ...DEFAULT_SETTINGS, loaded: true, showGroupBy: true });
    scrollTop = 0;
    scrollHeight = 384;
    clientHeight = 300;
    useSessionStore.setState({
      sessions: [
        mk('H1', 'Hidden one', { updatedAt: '2026-01-06T00:00:00.000Z' }),
        mk('H2', 'Hidden two', { updatedAt: '2026-01-05T00:00:00.000Z' }),
        mk('A', 'Alpha', { updatedAt: '2026-01-04T00:00:00.000Z' }),
        mk('B', 'Bravo', { updatedAt: '2026-01-03T00:00:00.000Z' }),
        mk('C', 'Charlie', { updatedAt: '2026-01-02T00:00:00.000Z' }),
        mk('D', 'Delta', { updatedAt: '2026-01-01T00:00:00.000Z' }),
      ],
      currentSessionId: null,
      multiSelectMode: false,
      selectedIds: new Set<string>(),
      sessionsLoading: false,
      currentMessages: [],
      hasMoreMessages: false,
      historyLoading: false,
      initialLoading: false,
      historyLoadEnd: 0,
      _loadSeq: 0,
      _sessionWsTouchedSeq: {},
    });
    useUIStore.setState({
      groupBy: 'none',
      sortBy: 'recent',
      customOrder: [],
      searchQuery: '',
      specialFilters: new Set(),
      hiddenSessionIds: new Set(['H1', 'H2']),
      collapsedGroups: new Set(),
      toastQueue: [],
    });
    stubAnchoredRects();
  });

  afterEach(() => {
    // These tests keep a press alive across window-level listeners; unmount so
    // a later test's pointer events cannot reach a stale list instance.
    cleanup();
    rectSpy?.mockRestore();
    rectSpy = null;
  });

  it('scrolls only the list container to put the origin back under the same offset', () => {
    vi.useFakeTimers();
    try {
      // A list taller than the viewport, so the full 128px correction fits.
      scrollHeight = 600;
      const { container } = render(<SessionList />);
      makeScrollable(container);
      const scrollIntoView = 'scrollIntoView' in Element.prototype
        ? vi.spyOn(Element.prototype, 'scrollIntoView')
        : null;

      // B sits at 64..128 in normal mode; hold 36px into it.
      pressWithMouse(card(container, 'B'), 10, 100);
      act(() => vi.advanceTimersByTime(500));

      expect(useSessionStore.getState().multiSelectMode).toBe(true);
      expect(selected()).toEqual(['B']);
      // Hidden cards appearing above shift B by 128px; only the list scrolls.
      expect(scrollTop).toBe(128);
      expect(window.scrollY).toBe(0);
      expect(document.documentElement.scrollTop).toBe(0);
      expect(scrollIntoView?.mock.calls.length ?? 0).toBe(0);

      const parked = card(container, 'B').getBoundingClientRect();
      expect(parked.top + 36).toBe(100);

      // The sweep starts from the parked pointer: only rows it crosses toggle.
      pointerMove(10, 170);
      expect(selected()).toEqual(['B', 'C']);
      pointerUp();
      expect(scrollTop).toBe(128);
      scrollIntoView?.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it('clamps at the scroll boundary and never sweeps the row left under the pointer', () => {
    vi.useFakeTimers();
    try {
      // Fixed 300px viewport over 384px of cards: only 84px of scroll exists.
      scrollHeight = 384;
      clientHeight = 300;
      const { container } = render(<SessionList />);
      makeScrollable(container);

      // Hold 16px into B (64..128); the correction wants 128px of scroll.
      pressWithMouse(card(container, 'B'), 10, 80);
      act(() => vi.advanceTimersByTime(500));

      expect(selected()).toEqual(['B']);
      expect(scrollTop).toBe(84); // clamped, not thrown to an impossible offset
      // B is now at 108..172: the pointer (80) sits over A — the card above.
      expect(card(container, 'B').getBoundingClientRect().top).toBe(108);

      pointerMove(10, 90); // still over A: motion is ignored, A must not toggle
      expect(selected()).toEqual(['B']);

      pointerMove(10, 115); // back inside the origin card: guard released
      expect(selected()).toEqual(['B']);

      pointerMove(10, 175); // crosses Charlie normally from here on
      expect(selected()).toEqual(['B', 'C']);
      pointerUp();
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves toolbar / programmatic Select entry untouched', () => {
    const { container } = render(<SessionList />);
    makeScrollable(container);
    act(() => {
      useSessionStore.setState({ multiSelectMode: true, selectedIds: new Set(['A']) });
    });
    expect(scrollTop).toBe(0);
    expect(selected()).toEqual(['A']);
  });
});

