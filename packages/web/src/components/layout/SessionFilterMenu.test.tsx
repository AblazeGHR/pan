// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { SessionFilterMenu } from './SessionFilterMenu';
import { SessionList } from '@/components/session/SessionList';
import { useSessionStore } from '@/stores/sessionStore';
import { useUIStore } from '@/stores/uiStore';
import type { Session } from '@/types';

function mk(id: string, name: string, extra: Partial<Session> = {}): Session {
  return { id, name, alwaysThinkingEnabled: false, effort: '', history: [], ...extra };
}

const SESSIONS: Session[] = [
  mk('cbc-1', 'Cbc one', { adapter: 'cbc' }),
  mk('cbc-2', 'Cbc two', { adapter: 'cbc', workerStatus: 'running' }),
  mk('codex-1', 'Codex one', { adapter: 'codex' }),
  mk('kimi-1', 'Kimi one', { adapter: 'kimi' }),
  mk('none-1', 'No adapter'),
];

function resetStores() {
  localStorage.clear();
  useSessionStore.setState({
    sessions: SESSIONS,
    currentSessionId: null,
    multiSelectMode: false,
    selectedIds: new Set(),
  });
  useUIStore.setState({
    searchQuery: '',
    specialFilters: new Set(),
    adapterFilters: new Set(),
    hiddenSessionIds: new Set(),
    collapsedGroups: new Set(),
    activeWorkspaceId: 'all',
  });
}

function openMenu() {
  fireEvent.click(screen.getByTitle('Special filters'));
  return screen.getByTestId('session-filter-menu');
}

function groupHeader(menu: HTMLElement, group: 'adapter' | 'identity' | 'state' | 'queue') {
  return within(menu).getByTestId(`session-filter-group-${group}`);
}

function adapterCheckbox(menu: HTMLElement, adapter: string) {
  const item = within(menu)
    .getAllByRole('menuitemcheckbox')
    .find((node) => node.textContent === adapter);
  if (!item) throw new Error(`adapter checkbox ${adapter} not found`);
  return item.querySelector('input[type="checkbox"]') as HTMLInputElement;
}

function specialCheckbox(menu: HTMLElement, label: string) {
  const item = within(menu)
    .getAllByRole('menuitemcheckbox')
    .find((node) => node.textContent?.includes(label));
  if (!item) throw new Error(`special checkbox ${label} not found`);
  return item.querySelector('input[type="checkbox"]') as HTMLInputElement;
}

function groupOptionLabels(menu: HTMLElement, group: 'identity' | 'state' | 'queue') {
  return [
    ...menu.querySelectorAll(`#session-filter-${group}-items [role="menuitemcheckbox"]`),
  ].map((node) => node.textContent ?? '');
}

function visibleSessionNames(container: HTMLElement): string[] {
  return [...container.querySelectorAll('[data-session-card-id]')].map(
    (card) => card.getAttribute('data-session-card-id') ?? '',
  );
}

beforeEach(() => {
  resetStores();
});

afterEach(() => {
  cleanup();
});

describe('SessionFilterMenu structure and a11y', () => {
  it('exposes the trigger as a collapsed menu button', () => {
    render(<SessionFilterMenu />);
    const trigger = screen.getByTitle('Special filters');
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('renders four collapsible second-level groups; special filters start expanded, Adapter collapsed', () => {
    render(<SessionFilterMenu />);
    const menu = openMenu();
    const adapter = groupHeader(menu, 'adapter');
    const identity = groupHeader(menu, 'identity');
    const state = groupHeader(menu, 'state');
    const queue = groupHeader(menu, 'queue');
    expect(adapter.getAttribute('aria-expanded')).toBe('false');
    expect(identity.getAttribute('aria-expanded')).toBe('true');
    expect(state.getAttribute('aria-expanded')).toBe('true');
    expect(queue.getAttribute('aria-expanded')).toBe('true');
    expect(adapter.textContent).toContain('Adapter');
    expect(identity.textContent).toContain('Identity');
    expect(state.textContent).toContain('State');
    expect(queue.textContent).toContain('Queuing & unread');
    // The pre-existing filters stay immediately available; no adapter item
    // shows until the Adapter group is expanded.
    expect(within(menu).getAllByRole('menuitemcheckbox')).toHaveLength(9);
    expect(within(menu).queryByText('cbc')).toBeNull();
  });

  it('group headers are native buttons and items are real checkboxes (keyboard operable)', () => {
    render(<SessionFilterMenu />);
    const menu = openMenu();
    const adapter = groupHeader(menu, 'adapter');
    expect(adapter.tagName).toBe('BUTTON');
    fireEvent.click(adapter);
    const checkbox = adapterCheckbox(menu, 'cbc');
    expect(checkbox.type).toBe('checkbox');
    expect(checkbox.getAttribute('role')).toBeNull(); // native checkbox role via input type
  });

  it('derives adapter options from the live session list (no hardcoded registry)', () => {
    render(<SessionFilterMenu />);
    const menu = openMenu();
    fireEvent.click(groupHeader(menu, 'adapter'));
    const options = [
      ...menu.querySelectorAll('#session-filter-adapter-items [role="menuitemcheckbox"]'),
    ].map((node) => node.textContent ?? '');
    expect(options).toEqual(['cbc', 'codex', 'kimi']);
  });

  it('shows a hint instead of options when no session carries an adapter', () => {
    useSessionStore.setState({ sessions: [mk('a', 'A')] });
    render(<SessionFilterMenu />);
    const menu = openMenu();
    fireEvent.click(groupHeader(menu, 'adapter'));
    expect(within(menu).getByText('No adapters in the session list')).toBeTruthy();
    expect(menu.querySelector('#session-filter-adapter-items [role="menuitemcheckbox"]')).toBeNull();
  });

  it('splits the existing special filters into Identity, State and Queuing & unread', () => {
    render(<SessionFilterMenu />);
    const menu = openMenu();
    expect(groupOptionLabels(menu, 'identity')).toEqual([
      'Has subagentSession manages at least one other session',
      'Is MetaAgentSession mounts the pan MCP server',
    ]);
    expect(groupOptionLabels(menu, 'state')).toEqual([
      'Running stateActual Worker runtime status is running',
      'Idle stateActual Worker runtime status is idle',
      'Held stateActual Worker runtime status is held',
      'Offline stateNo active Worker on the session',
      'Illegal stateLegal state is running, but actual Worker status is not',
    ]);
    expect(groupOptionLabels(menu, 'queue')).toEqual([
      'Has unreadUnread done count is greater than zero',
      'Has queued messagesPending queue count is greater than zero',
    ]);
  });

  it('State options reuse the Session card WorkerDot with the card colours', () => {
    render(<SessionFilterMenu />);
    const menu = openMenu();
    const expected = {
      running: 'bg-accent',
      idle: 'bg-success',
      held: 'bg-warning',
      offline: 'bg-text-tertiary',
      illegal: 'bg-danger',
    } as const;
    for (const [id, color] of Object.entries(expected)) {
      const dot = menu.querySelector(`[data-testid="session-filter-dot-${id}"] span`);
      expect(dot, `missing dot for ${id}`).toBeTruthy();
      expect(dot!.className).toContain('inline-block w-2 h-2 rounded-full');
      expect(dot!.className).toContain(color);
    }
    // Identity / queuing options have no worker state, so no status dot.
    for (const id of ['subagent', 'metaagent', 'unread', 'queue']) {
      expect(menu.querySelector(`[data-testid="session-filter-dot-${id}"]`)).toBeNull();
    }
  });

  it('per-group count badges only count their own group selections', () => {
    render(<SessionFilterMenu />);
    const menu = openMenu();
    fireEvent.click(specialCheckbox(menu, 'Has subagent'));
    fireEvent.click(specialCheckbox(menu, 'Running state'));
    fireEvent.click(specialCheckbox(menu, 'Has unread'));
    expect(groupHeader(menu, 'identity').textContent).toBe('Identity1');
    expect(groupHeader(menu, 'state').textContent).toBe('State1');
    expect(groupHeader(menu, 'queue').textContent).toBe('Queuing & unread1');
    expect(screen.getByTestId('session-filter-count').textContent).toBe('3');
  });
});

describe('SessionFilterMenu interaction contract', () => {
  it('checking an adapter keeps the menu open and updates the store', () => {
    render(<SessionFilterMenu />);
    const menu = openMenu();
    fireEvent.click(groupHeader(menu, 'adapter'));
    fireEvent.click(adapterCheckbox(menu, 'codex'));
    expect(screen.getByTestId('session-filter-menu')).toBeTruthy();
    expect([...useUIStore.getState().adapterFilters]).toEqual(['codex']);
    expect(screen.getByTestId('session-filter-count').textContent).toBe('1');
  });

  it('collapsing a group never clears its checkmarks', () => {
    render(<SessionFilterMenu />);
    const menu = openMenu();
    fireEvent.click(groupHeader(menu, 'adapter'));
    fireEvent.click(adapterCheckbox(menu, 'codex'));
    fireEvent.click(adapterCheckbox(menu, 'kimi'));

    // Collapse → items detach, selection survives in the store.
    fireEvent.click(groupHeader(menu, 'adapter'));
    expect(groupHeader(menu, 'adapter').getAttribute('aria-expanded')).toBe('false');
    expect([...useUIStore.getState().adapterFilters]).toEqual(['codex', 'kimi']);
    expect(screen.getByTestId('session-filter-count').textContent).toBe('2');

    // Re-expand → both checkmarks are still there.
    fireEvent.click(groupHeader(menu, 'adapter'));
    expect(adapterCheckbox(menu, 'codex').checked).toBe(true);
    expect(adapterCheckbox(menu, 'kimi').checked).toBe(true);
    expect(adapterCheckbox(menu, 'cbc').checked).toBe(false);
  });

  it('collapsing Identity / Queuing groups never clears their checkmarks', () => {
    render(<SessionFilterMenu />);
    const menu = openMenu();
    fireEvent.click(specialCheckbox(menu, 'Has subagent'));
    fireEvent.click(specialCheckbox(menu, 'Has queued messages'));

    fireEvent.click(groupHeader(menu, 'identity'));
    fireEvent.click(groupHeader(menu, 'queue'));
    expect(groupHeader(menu, 'identity').getAttribute('aria-expanded')).toBe('false');
    expect(groupHeader(menu, 'queue').getAttribute('aria-expanded')).toBe('false');
    expect([...useUIStore.getState().specialFilters]).toEqual(['subagent', 'queue']);

    fireEvent.click(groupHeader(menu, 'identity'));
    fireEvent.click(groupHeader(menu, 'queue'));
    expect(specialCheckbox(menu, 'Has subagent').checked).toBe(true);
    expect(specialCheckbox(menu, 'Has queued messages').checked).toBe(true);
    expect(specialCheckbox(menu, 'Is MetaAgent').checked).toBe(false);
    expect(specialCheckbox(menu, 'Has unread').checked).toBe(false);
  });

  it('keeps both groups independent with a combined count', () => {
    render(<SessionFilterMenu />);
    const menu = openMenu();
    fireEvent.click(groupHeader(menu, 'adapter'));
    fireEvent.click(adapterCheckbox(menu, 'codex'));
    fireEvent.click(specialCheckbox(menu, 'Running state'));
    expect(screen.getByTestId('session-filter-count').textContent).toBe('2');
    expect([...useUIStore.getState().specialFilters]).toEqual(['running']);
  });

  it('Clear filters appears only while something is active and clears both groups', () => {
    render(<SessionFilterMenu />);
    const menu = openMenu();
    expect(within(menu).queryByRole('button', { name: 'Clear filters' })).toBeNull();

    fireEvent.click(groupHeader(menu, 'adapter'));
    fireEvent.click(adapterCheckbox(menu, 'codex'));
    fireEvent.click(specialCheckbox(menu, 'Running state'));

    fireEvent.click(within(menu).getByRole('button', { name: 'Clear filters' }));
    expect(useUIStore.getState().adapterFilters.size).toBe(0);
    expect(useUIStore.getState().specialFilters.size).toBe(0);
    expect(screen.queryByTestId('session-filter-count')).toBeNull();
    // Clearing does not close the menu.
    expect(screen.getByTestId('session-filter-menu')).toBeTruthy();
  });

  it('Escape closes the menu and returns focus to the trigger', () => {
    render(<SessionFilterMenu />);
    openMenu();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(screen.getByTitle('Special filters'));
  });

  it('an outside click on the backdrop closes the menu', () => {
    render(<SessionFilterMenu />);
    openMenu();
    fireEvent.click(document.querySelector('div.fixed.inset-0.z-20')!);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('anchors the panel right edge to the trigger so the workspace nav rail stays clear', () => {
    // jsdom has no layout: pin a trigger rect near the sidebar's right edge.
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this.getAttribute('title') === 'Special filters') {
          return {
            left: 220, right: 300, top: 60, bottom: 100,
            width: 80, height: 40, x: 220, y: 60,
            toJSON: () => {},
          };
        }
        return {
          left: 0, right: 0, top: 0, bottom: 0,
          width: 0, height: 0, x: 0, y: 0,
          toJSON: () => {},
        };
      });
    try {
      render(<SessionFilterMenu />);
      const menu = openMenu();
      const left = Number.parseFloat(menu.style.left);
      const top = Number.parseFloat(menu.style.top);
      expect(left).toBe(300 - 256);
      // The panel never reaches past the trigger's right edge (= the nav rail).
      expect(left + 256).toBeLessThanOrEqual(300);
      expect(top).toBe(104);
    } finally {
      rectSpy.mockRestore();
    }
  });

  it('the trigger toggles the menu open and closed', () => {
    render(<SessionFilterMenu />);
    const trigger = screen.getByTitle('Special filters');
    fireEvent.click(trigger);
    expect(screen.getByRole('menu')).toBeTruthy();
    fireEvent.click(trigger);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('menu interactions never touch the persisted session-group collapse state', () => {
    localStorage.setItem('pan:collapsedGroups', JSON.stringify(['session-1']));
    render(<SessionFilterMenu />);
    const menu = openMenu();
    fireEvent.click(groupHeader(menu, 'adapter'));
    fireEvent.click(adapterCheckbox(menu, 'codex'));
    fireEvent.click(specialCheckbox(menu, 'Running state'));
    fireEvent.click(groupHeader(menu, 'adapter'));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(localStorage.getItem('pan:collapsedGroups')).toBe(JSON.stringify(['session-1']));
  });
});

describe('SessionFilterMenu drives the real session list', () => {
  function renderMenuAndList() {
    return render(
      <>
        <SessionFilterMenu />
        <SessionList />
      </>,
    );
  }

  it('no adapter selected filters nothing (default)', () => {
    const { container } = renderMenuAndList();
    const menu = openMenu();
    fireEvent.click(groupHeader(menu, 'adapter'));
    fireEvent.click(groupHeader(menu, 'adapter')); // expand + collapse, nothing checked
    expect(visibleSessionNames(container)).toEqual(['cbc-1', 'cbc-2', 'codex-1', 'kimi-1', 'none-1']);
  });

  it('a selected adapter narrows the list; unchecking restores it', () => {
    const { container } = renderMenuAndList();
    const menu = openMenu();
    fireEvent.click(groupHeader(menu, 'adapter'));
    fireEvent.click(adapterCheckbox(menu, 'codex'));
    expect(visibleSessionNames(container)).toEqual(['codex-1']);

    fireEvent.click(adapterCheckbox(menu, 'codex'));
    expect(visibleSessionNames(container)).toEqual(['cbc-1', 'cbc-2', 'codex-1', 'kimi-1', 'none-1']);
  });

  it('two adapters are OR-ed in the list', () => {
    const { container } = renderMenuAndList();
    const menu = openMenu();
    fireEvent.click(groupHeader(menu, 'adapter'));
    fireEvent.click(adapterCheckbox(menu, 'codex'));
    fireEvent.click(adapterCheckbox(menu, 'kimi'));
    expect(visibleSessionNames(container)).toEqual(['codex-1', 'kimi-1']);
  });

  it('adapter and State filters combine with AND across groups', () => {
    const { container } = renderMenuAndList();
    const menu = openMenu();
    fireEvent.click(groupHeader(menu, 'adapter'));
    fireEvent.click(adapterCheckbox(menu, 'cbc'));
    fireEvent.click(specialCheckbox(menu, 'Running state'));
    // Only the RUNNING cbc session survives the cross-group AND.
    expect(visibleSessionNames(container)).toEqual(['cbc-2']);
  });

  it('an impossible combination shows the no-match empty state, clearing restores', () => {
    const { container } = renderMenuAndList();
    const menu = openMenu();
    fireEvent.click(groupHeader(menu, 'adapter'));
    fireEvent.click(adapterCheckbox(menu, 'kimi'));
    fireEvent.click(specialCheckbox(menu, 'Running state'));
    expect(screen.getByText('No matching sessions')).toBeTruthy();
    expect(visibleSessionNames(container)).toEqual([]);

    fireEvent.click(within(menu).getByRole('button', { name: 'Clear filters' }));
    expect(visibleSessionNames(container)).toEqual(['cbc-1', 'cbc-2', 'codex-1', 'kimi-1', 'none-1']);
  });

  it('the Idle state checkbox filters the list, ANDs with the adapter group, and follows live state changes', () => {
    useSessionStore.setState({
      sessions: [
        mk('idle-cbc', 'Idle cbc', { adapter: 'cbc', workerStatus: 'idle' }),
        mk('run-cbc', 'Run cbc', { adapter: 'cbc', workerStatus: 'running' }),
        mk('idle-codex', 'Idle codex', { adapter: 'codex', workerStatus: 'idle' }),
        mk('none', 'No status', { adapter: 'codex' }),
      ],
    });
    const { container } = renderMenuAndList();
    const menu = openMenu();

    // Idle display: only the two idle sessions survive; running / no status drop out.
    fireEvent.click(specialCheckbox(menu, 'Idle state'));
    expect(visibleSessionNames(container)).toEqual(['idle-cbc', 'idle-codex']);

    // Combined: AND with the adapter group → only the idle cbc session.
    fireEvent.click(groupHeader(menu, 'adapter'));
    fireEvent.click(adapterCheckbox(menu, 'cbc'));
    expect(visibleSessionNames(container)).toEqual(['idle-cbc']);

    // Clear filters → everything is back (name order: the 'recent' tie-break).
    fireEvent.click(within(menu).getByRole('button', { name: 'Clear filters' }));
    expect(visibleSessionNames(container)).toEqual(['idle-cbc', 'idle-codex', 'none', 'run-cbc']);

    // State change: re-check Idle, then flip two worker statuses — the now-idle
    // session enters the list and the now-running one leaves it.
    fireEvent.click(specialCheckbox(menu, 'Idle state'));
    act(() => {
      useSessionStore.setState({
        sessions: [
          mk('idle-cbc', 'Idle cbc', { adapter: 'cbc', workerStatus: 'idle' }),
          mk('run-cbc', 'Run cbc', { adapter: 'cbc', workerStatus: 'idle' }),
          mk('idle-codex', 'Idle codex', { adapter: 'codex', workerStatus: 'running' }),
          mk('none', 'No status', { adapter: 'codex' }),
        ],
      });
    });
    expect(visibleSessionNames(container)).toEqual(['idle-cbc', 'run-cbc']);
  });

  it('the Held and Offline state checkboxes filter on the real worker projection', () => {
    useSessionStore.setState({
      sessions: [
        mk('future-1', 'Alpha future', { adapter: 'cbc', workerStatus: 'future-state', workerId: 'w-future' }),
        mk('held-1', 'Bravo held', { adapter: 'cbc', workerStatus: 'held', workerId: 'w-held' }),
        mk('idle-1', 'Charlie idle', { adapter: 'cbc', workerStatus: 'idle', workerId: 'w-idle' }),
        mk('gone-1', 'Delta gone', { adapter: 'cbc', workerStatus: null, workerId: null }),
        mk('offline-1', 'Echo offline', { adapter: 'cbc', workerStatus: 'offline', workerId: null }),
      ],
    });
    const { container } = renderMenuAndList();
    const menu = openMenu();

    // Held: strict match on the actual worker status — nothing else survives.
    fireEvent.click(specialCheckbox(menu, 'Held state'));
    expect(visibleSessionNames(container)).toEqual(['held-1']);

    // Offline: the absent-worker projection (status+id both null) and the
    // explicit offline status match; an unknown status is NOT offline.
    fireEvent.click(specialCheckbox(menu, 'Held state'));
    fireEvent.click(specialCheckbox(menu, 'Offline state'));
    expect(visibleSessionNames(container)).toEqual(['gone-1', 'offline-1']);

    // Combined: held + offline are mutually exclusive under AND.
    fireEvent.click(specialCheckbox(menu, 'Held state'));
    expect(screen.getByText('No matching sessions')).toBeTruthy();
    expect(visibleSessionNames(container)).toEqual([]);

    // Clear filters → everything is back (name order: the 'recent' tie-break).
    fireEvent.click(within(menu).getByRole('button', { name: 'Clear filters' }));
    expect(visibleSessionNames(container)).toEqual(['future-1', 'held-1', 'idle-1', 'gone-1', 'offline-1']);

    // Live state change: the held worker is released to idle and the idle one
    // loses its worker — the offline filter follows immediately.
    fireEvent.click(specialCheckbox(menu, 'Offline state'));
    act(() => {
      useSessionStore.setState({
        sessions: [
          mk('future-1', 'Alpha future', { adapter: 'cbc', workerStatus: 'future-state', workerId: 'w-future' }),
          mk('held-1', 'Bravo held', { adapter: 'cbc', workerStatus: 'idle', workerId: 'w-held' }),
          mk('idle-1', 'Charlie idle', { adapter: 'cbc', workerStatus: null, workerId: null }),
          mk('gone-1', 'Delta gone', { adapter: 'cbc', workerStatus: null, workerId: null }),
          mk('offline-1', 'Echo offline', { adapter: 'cbc', workerStatus: 'offline', workerId: null }),
        ],
      });
    });
    expect(visibleSessionNames(container)).toEqual(['idle-1', 'gone-1', 'offline-1']);
  });

  it('Identity and Queuing filters keep their original predicates and AND across groups', () => {
    useSessionStore.setState({
      sessions: [
        mk('parent', 'Alpha parent', { adapter: 'cbc', managed: ['child'] }),
        mk('child', 'Bravo child', { adapter: 'cbc', managedBy: 'parent' }),
        mk('unread', 'Charlie unread', { adapter: 'codex', unreadDoneCount: 2 }),
        mk('queued', 'Delta queued', { adapter: 'codex', queuePendingCount: 1 }),
      ],
    });
    const { container } = renderMenuAndList();
    const menu = openMenu();

    // Identity: only the manager survives; its managed child does not match.
    fireEvent.click(specialCheckbox(menu, 'Has subagent'));
    expect(visibleSessionNames(container)).toEqual(['parent']);
    expect([...useUIStore.getState().specialFilters]).toEqual(['subagent']);

    // Queuing & unread: the same ids and predicates as before the regrouping.
    fireEvent.click(specialCheckbox(menu, 'Has subagent'));
    fireEvent.click(specialCheckbox(menu, 'Has unread'));
    expect(visibleSessionNames(container)).toEqual(['unread']);
    expect([...useUIStore.getState().specialFilters]).toEqual(['unread']);

    fireEvent.click(specialCheckbox(menu, 'Has unread'));
    fireEvent.click(specialCheckbox(menu, 'Has queued messages'));
    expect(visibleSessionNames(container)).toEqual(['queued']);

    // Cross-group AND: Queuing & unread + Adapter (both groups' own semantics).
    fireEvent.click(groupHeader(menu, 'adapter'));
    fireEvent.click(adapterCheckbox(menu, 'codex'));
    expect(visibleSessionNames(container)).toEqual(['queued']);
    expect([...useUIStore.getState().specialFilters]).toEqual(['queue']);
    expect([...useUIStore.getState().adapterFilters]).toEqual(['codex']);

    fireEvent.click(within(menu).getByRole('button', { name: 'Clear filters' }));
    expect(visibleSessionNames(container)).toEqual(['parent', 'child', 'unread', 'queued']);
    expect(useUIStore.getState().specialFilters.size).toBe(0);
    expect(useUIStore.getState().adapterFilters.size).toBe(0);
  });

  it('select-mode select-all scope follows the adapter filter', () => {
    act(() => {
      useSessionStore.setState({ multiSelectMode: true });
    });
    const { container } = renderMenuAndList();
    const menu = openMenu();
    fireEvent.click(groupHeader(menu, 'adapter'));
    fireEvent.click(adapterCheckbox(menu, 'codex'));
    expect(visibleSessionNames(container)).toEqual(['codex-1']);
  });
});
