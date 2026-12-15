// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRef } from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { render, act, fireEvent, cleanup, screen } from '@testing-library/react';
import { ChatMessages, SCROLL_BOTTOM_THRESHOLD, type ChatMessagesHandle } from './ChatMessages';
import { formatMessageTs, groupMessages, getItemRole } from './MessageBubble';
import { useSessionStore } from '@/stores/sessionStore';
import { DEFAULT_SETTINGS, useAppSettingsStore } from '@/stores/appSettingsStore';
import type { Message } from '@/types';
import { markDurableRow } from '@/stores/messageOrdering';
import { useGlobalShortcuts } from '@/shortcuts/useGlobalShortcuts';
import {
  hasChatScrollToBottomHandler,
  requestChatScrollToBottom,
} from '@/shortcuts/chatScrollBridge';

// ── Mock @tanstack/react-virtual ──
// The real virtualizer needs real layout / ResizeObserver, which jsdom does not
// provide. We stub it with a fake whose total size the test controls, so we can
// simulate: (a) history arriving after a session switch, (b) the virtualizer
// re-measuring items and growing/shrinking the total size.
const m = vi.hoisted(() => {
  const state: {
    totalSize: number;
    virtualItems: Array<{ index: number; start: number; size: number }>;
    options: {
      count?: number;
      getItemKey?: (index: number) => string | number;
      estimateSize?: (index: number) => number;
    } | null;
    nestedOptions: {
      count?: number;
      getItemKey?: (index: number) => string | number;
      estimateSize?: (index: number) => number;
      gap?: number;
    } | null;
    /** Simulated measured row heights, in item order. */
    sizes: number[];
    /** Every scrollToIndex the component asked the virtualizer for. */
    scrollToIndexCalls: Array<{ index: number; align?: string }>;
    dynamicMeasurements: boolean;
    measuredByKey: Map<string, number>;
    rerender?: () => void;
  } = {
    totalSize: 0,
    virtualItems: [],
    options: null,
    nestedOptions: null,
    sizes: [],
    scrollToIndexCalls: [],
    dynamicMeasurements: false,
    measuredByKey: new Map(),
  };
  const rowHeight = (element: HTMLElement) =>
    element.querySelector('[data-testid="non-body-group-window"]') ? 320 :
      element.querySelector('button[aria-expanded]') ? 48 : 80;
  const measureMountedRows = (options = state.options) => {
    if (!options?.getItemKey) return;
    for (const element of document.querySelectorAll<HTMLElement>('[data-scroll-anchor-key][data-index]')) {
      state.measuredByKey.set(String(options.getItemKey(Number(element.dataset.index))), rowHeight(element));
    }
  };
  return {
    state,
    setTotalSize: (n: number) => {
      state.totalSize = n;
    },
    setVirtualItems: (items: Array<{ index: number; start: number; size: number }>) => {
      state.virtualItems = items;
    },
    /** What the real virtualizer would report after measuring the rendered rows. */
    setMeasuredSizes: (sizes: number[]) => {
      state.sizes = sizes;
    },
    measureMountedRows,
    getTotalSize: () => {
      if (!state.dynamicMeasurements || !state.options) return state.totalSize;
      return Array.from({ length: state.options.count ?? 0 }, (_, index) =>
        state.measuredByKey.get(String(state.options!.getItemKey?.(index) ?? index)) ??
          state.options!.estimateSize?.(index) ?? 80,
      ).reduce((total, size) => total + size, 0);
    },
  };
});

vi.mock('@tanstack/react-virtual', async () => {
  const { useReducer } = await import('react');
  return {
  useVirtualizer: (options: {
    count?: number;
    getItemKey?: (index: number) => string | number;
    estimateSize?: (index: number) => number;
    gap?: number;
    overscan?: number;
    getScrollElement?: () => HTMLElement | null;
  }) => {
    const [, rerender] = useReducer((value: number) => value + 1, 0);
    const isNested = options.gap === 8;
    if (isNested) m.state.nestedOptions = options;
    else {
      m.state.options = options;
      m.state.rerender = rerender;
    }
    return {
      getTotalSize: () => isNested
        ? (options.count ?? 0) * (options.estimateSize?.(0) ?? 48) + Math.max(0, (options.count ?? 0) - 1) * 8
        : m.getTotalSize(),
      getVirtualItems: () => (isNested
        ? Array.from({ length: options.count ?? 0 }, (_, index) => ({
          index,
          start: index * ((options.estimateSize?.(index) ?? 48) + 8),
          size: options.estimateSize?.(index) ?? 48,
        }))
        : m.state.virtualItems).map((item) => ({
          ...item,
          key: options.getItemKey?.(item.index) ?? item.index,
        })),
      // ResizeObserver delivery is explicit in this mock. Merely attaching a
      // switched row must not silently overwrite a prior cached measurement.
      measureElement: () => {},
      measure: () => {
        if (m.state.dynamicMeasurements) {
          // TanStack measurements are keyed and may outlive a session's
          // current render window. Keep off-session keys until that row is
          // measured again, which exposes stale per-session row geometry.
          m.measureMountedRows(options);
        }
        rerender();
      },
      scrollToIndex: (index: number, options?: { align?: string }) => {
        m.state.scrollToIndexCalls.push({ index, align: options?.align });
      },
      measurementsCache: m.state.sizes.map((size, index) => ({
        key: options.getItemKey?.(index) ?? index,
        size,
      })).concat([...m.state.measuredByKey].map(([key, size]) => ({ key, size }))),
    };
  },
  };
});

// ── jsdom has no layout engine. Give the chat scroll container a realistic
// scrollHeight (the explicit height ChatMessages sets on the inner virtualizer
// div) and a fixed clientHeight, so the bottom-zone / scrollToBottom() make
// decisions from real numbers. ──
function mockScrollMetrics() {
  const clientHeight = () => mockClientHeight;
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get(this: HTMLElement) {
      const child = this.firstElementChild as HTMLElement | null;
      const h = child?.style?.height || child?.style?.minHeight;
      if (h) {
        const px = parseFloat(h);
        if (!Number.isNaN(px)) return px;
      }
      return this.clientHeight;
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) {
      if (this.classList?.contains('overflow-auto')) return clientHeight();
      return 0;
    },
  });
}

function userScroll(element: HTMLElement, top: number) {
  const previousTop = element.scrollTop;
  element.scrollTop = top;
  // A scroll event has no source information by itself. The component uses a
  // preceding wheel/touch/key gesture to distinguish user movement from a
  // measurement/virtualizer correction.
  fireEvent.wheel(element, { deltaY: top < previousTop ? -100 : top > previousTop ? 100 : 0 });
  fireEvent.scroll(element);
}

function programmaticScroll(element: HTMLElement) {
  fireEvent.scroll(element);
}

function pointerMove(element: HTMLElement, pointerType: 'mouse' | 'pen', buttons: number) {
  const event = new Event('pointermove', { bubbles: true });
  Object.defineProperties(event, {
    pointerType: { configurable: true, value: pointerType },
    buttons: { configurable: true, value: buttons },
  });
  element.dispatchEvent(event);
}

const chatMessagesSource = readFileSync(
  resolve(process.cwd(), 'src/components/chat/ChatMessages.tsx'),
  'utf8',
);
const chatStylesSource = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8');

const msgs = (n: number, prefix = 'm') =>
  Array.from({ length: n }, (_, i) => ({
    role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
    content: `${prefix}-${i}`,
  }));

let rafId = 0;
const rafTimers = new Map<number, ReturnType<typeof setTimeout>>();
let mockClientHeight = 400;
let resizeObserverCallback: ResizeObserverCallback | null = null;

class TestResizeObserver {
  constructor(callback: ResizeObserverCallback) {
    resizeObserverCallback = callback;
  }

  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeEach(() => {
  mockClientHeight = 400;
  resizeObserverCallback = null;
  rafTimers.clear();
  vi.stubGlobal('ResizeObserver', TestResizeObserver);
  mockScrollMetrics();
  // jsdom may or may not ship requestAnimationFrame — polyfill to be safe.
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    const id = ++rafId;
    const timer = setTimeout(() => {
      rafTimers.delete(id);
      cb(Date.now());
    }, 0);
    rafTimers.set(id, timer);
    return id;
  }) as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = ((id: number) => {
    const timer = rafTimers.get(id);
    if (timer !== undefined) clearTimeout(timer);
    rafTimers.delete(id);
  }) as typeof cancelAnimationFrame;

  m.setTotalSize(0);
  m.setVirtualItems([]);
  m.state.options = null;
  m.state.nestedOptions = null;
  m.state.rerender = undefined;
  m.state.dynamicMeasurements = false;
  m.state.measuredByKey.clear();
  useSessionStore.setState({
    currentSessionId: null,
    currentMessages: [],
    sessions: [],
    hasMoreMessages: false,
    historyLoading: false,
    initialLoading: false,
    historyLoadEnd: 0,
  });
  useAppSettingsStore.setState({ ...DEFAULT_SETTINGS, loaded: true });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  cleanup();
});

it('keeps an explicit navigation jump when cold-row measurement changes total size without a wheel gesture', () => {
  vi.useFakeTimers();
  const messages = msgs(20, 'navigation-cold');
  useSessionStore.setState({ currentSessionId: 'navigation-cold', currentMessages: messages });
  m.setTotalSize(2000);
  m.setVirtualItems(messages.map((_, index) => ({ index, start: index * 100, size: 100 })));
  const ref = createRef<ChatMessagesHandle>();
  const view = render(<ChatMessages ref={ref} />);
  act(() => { vi.advanceTimersByTime(10); });
  const scroller = view.container.querySelector<HTMLElement>('.overflow-auto')!;
  act(() => {
    expect(ref.current!.scrollToMessage(messages[4]!)).toBe(true);
    // The mock virtualizer records scrollToIndex without performing layout.
    // Supply its navigation offset; no wheel input accompanies a rail click.
    scroller.scrollTop = 400;
    programmaticScroll(scroller);
  });
  m.setTotalSize(3500);
  view.rerender(<ChatMessages ref={ref} />);
  act(() => { vi.advanceTimersByTime(10); });
  expect(scroller.scrollTop).toBe(400);
});

it('groups only adjacent thinking blocks and keeps semantic boundaries', () => {
  const messages: Message[] = [
    { role: 'thinking', content: 'thought 1' },
    { role: 'thinking', content: 'thought 2' },
    { role: 'assistant', content: 'visible answer' },
    { role: 'thinking', content: 'thought 3' },
    { role: 'tool', content: 'Run({})' },
    { role: 'thinking', content: 'thought 4' },
    { role: 'user', content: 'next request' },
  ];
  const grouped = groupMessages(messages);

  expect(grouped.map((item) => 'type' in item ? item.type : item.role)).toEqual([
    'thinking_group', 'assistant', 'thinking_group', 'tool_group', 'thinking_group', 'user',
  ]);
  expect(grouped.map((item) => getItemRole(item))).toEqual([
    'thinking', 'assistant', 'thinking', 'tool', 'thinking', 'user',
  ]);
  expect(grouped[0]).toMatchObject({ type: 'thinking_group', items: messages.slice(0, 2) });
});

it('keeps a search-selected QQ body row visible and block-highlighted until the target clears', () => {
  const hiddenQqMessage: Message = {
    role: 'user',
    content: '@@@@by qq: needle from QQ history',
    messageId: 'qq-message-1',
  };
  const visibleMessage: Message = { role: 'assistant', content: 'other row', messageId: 'assistant-1' };
  useAppSettingsStore.setState({ showQQ: false });
  useSessionStore.setState({ currentSessionId: 's1', currentMessages: [hiddenQqMessage, visibleMessage] });
  m.setVirtualItems([{ index: 0, start: 0, size: 100 }]);

  const view = render(<ChatMessages searchTargetMessageId="qq-message-1" />);
  expect(view.container.querySelector('[data-search-target="true"]')?.textContent)
    .toContain('needle from QQ history');

  view.rerender(<ChatMessages searchTargetMessageId={null} />);
  expect(view.container.textContent).not.toContain('needle from QQ history');
  expect(view.container.querySelector('.chat-message-search-target')).toBeNull();
});

it('scopes a global search highlight to its target Session', () => {
  const target: Message = { role: 'assistant', content: 'needle target', messageId: 'same-id' };
  useAppSettingsStore.setState({ showQQ: true });
  useSessionStore.setState({ currentSessionId: 's1', currentMessages: [target] });
  m.setVirtualItems([{ index: 0, start: 0, size: 100 }]);

  const view = render(
    <ChatMessages searchTarget={{ sessionId: 's2', messageId: 'same-id' }} />,
  );
  expect(view.container.querySelector('[data-search-target="true"]')).toBeNull();

  view.rerender(<ChatMessages searchTarget={{ sessionId: 's1', messageId: 'same-id' }} />);
  expect(view.container.querySelector('[data-search-target="true"]')?.textContent).toContain('needle target');
});

it('removes the navigation flash immediately when search unmounts', () => {
  const target: Message = { role: 'assistant', content: 'needle target', messageId: 'target' };
  useSessionStore.setState({ currentSessionId: 's1', currentMessages: [target] });
  m.setVirtualItems([{ index: 0, start: 0, size: 100 }]);
  const handle = createRef<ChatMessagesHandle>();
  const view = render(<ChatMessages ref={handle} searchTarget={{ sessionId: 's1', messageId: 'target', query: 'needle' }} />);
  act(() => { expect(handle.current?.scrollToMessage(target, 0)).toBe(true); });
  view.rerender(<ChatMessages ref={handle} searchTarget={null} />);
  expect(view.container.querySelector('.chat-message-search-target, .chat-message-jump-highlight')).toBeNull();
});

it('merges each adjacent tool/thinking run only when the preference is enabled', () => {
  const messages: Message[] = [
    { role: 'thinking', content: 'thought 1' },
    { role: 'thinking', content: 'thought 2' },
    { role: 'tool', content: 'Run({})' },
    { role: 'tool', content: 'Read({})' },
    { role: 'assistant', content: 'visible answer' },
    { role: 'tool', content: 'Write({})' },
    { role: 'thinking', content: 'thought 3' },
    { role: 'system', content: 'system notice' },
    { role: 'thinking', content: 'thought 4' },
  ];

  const merged = groupMessages(messages, true);
  expect(merged.map((item) => 'type' in item ? item.type : item.role)).toEqual([
    'non_body_group', 'assistant', 'non_body_group', 'system', 'non_body_group',
  ]);
  expect(merged[0]).toMatchObject({ type: 'non_body_group', items: messages.slice(0, 4) });
  expect(merged[2]).toMatchObject({ type: 'non_body_group', items: messages.slice(5, 7) });
  expect(merged[0] && 'type' in merged[0] ? merged[0].items.map((item) => item.role) : []).toEqual([
    'thinking', 'thinking', 'tool', 'tool',
  ]);
  expect(merged.map((item) => getItemRole(item))).toEqual([
    'tool', 'assistant', 'thinking', 'system', 'thinking',
  ]);

  // Default and explicit off mode retain the established independent groups.
  expect(groupMessages(messages).map((item) => 'type' in item ? item.type : item.role))
    .toEqual(groupMessages(messages, false).map((item) => 'type' in item ? item.type : item.role));
  expect(groupMessages(messages, false).map((item) => 'type' in item ? item.type : item.role)).toEqual([
    'thinking_group', 'tool_group', 'assistant', 'tool_group', 'thinking_group', 'system', 'thinking_group',
  ]);
  expect(groupMessages(messages, false).filter((item) => 'type' in item && item.type === 'tool_group')[0])
    .toMatchObject({ items: messages.slice(2, 4) });
});

describe('block timestamps', () => {
  const firstTs = '2026-09-26T03:00:00.000Z';
  const newestTs = '2026-09-26T03:02:00.000Z';

  it('keeps the last valid block time and omits groups without a valid time', () => {
    const messages: Message[] = [
      { role: 'tool', content: 'Run({})', messageId: 'tool-1', ts: firstTs },
      { role: 'tool', content: 'Read({})', messageId: 'tool-2', ts: 'invalid timestamp' },
      { role: 'tool', content: 'Write({})', messageId: 'tool-3', ts: newestTs },
      { role: 'tool', content: 'Patch({})', messageId: 'tool-4', ts: '' },
    ];
    const [tools] = groupMessages(messages);
    const [merged] = groupMessages(messages, true);

    expect(tools).toMatchObject({ type: 'tool_group', latestTs: newestTs });
    expect(merged).toMatchObject({ type: 'non_body_group', latestTs: newestTs });
    expect(formatMessageTs('invalid timestamp')).toBe('');
    const untimedGroup = groupMessages([
      { role: 'thinking', content: 'legacy' },
      { role: 'thinking', content: 'bad date', ts: 'invalid timestamp' },
    ])[0];
    expect(untimedGroup).toMatchObject({ type: 'thinking_group' });
    expect(untimedGroup && 'type' in untimedGroup ? untimedGroup : {}).not.toHaveProperty('latestTs');
  });

  it('shows each tool timestamp after opening a multi-tool group', () => {
    const messages: Message[] = [
      { role: 'tool', content: 'Run({})', messageId: 'tool-time-1', ts: firstTs },
      { role: 'tool', content: 'Read({})', messageId: 'tool-time-2', ts: newestTs },
      { role: 'tool', content: 'Write({})', messageId: 'tool-time-3' },
    ];
    useSessionStore.setState({ currentSessionId: 's1', currentMessages: messages });
    m.setVirtualItems([{ index: 0, start: 0, size: 100 }]);
    const { container } = render(<ChatMessages />);

    const header = container.querySelector('.tool-group-header') as HTMLButtonElement;
    expect(header.querySelector('time')?.getAttribute('datetime')).toBe(newestTs);
    fireEvent.click(header);

    expect([...container.querySelectorAll('.msg.tool time')].map((time) => time.getAttribute('datetime')))
      .toEqual([firstTs, newestTs]);
  });

  it('shows every expanded thinking block time and keeps the group header time', () => {
    const messages: Message[] = [
      { role: 'thinking', content: 'first thought', messageId: 'think-time-1', ts: firstTs },
      { role: 'thinking', content: 'second thought', messageId: 'think-time-2', ts: newestTs },
    ];
    useSessionStore.setState({ currentSessionId: 's1', currentMessages: messages });
    m.setVirtualItems([{ index: 0, start: 0, size: 100 }]);
    const { container } = render(<ChatMessages />);

    const header = container.querySelector('.thinking > button') as HTMLButtonElement;
    expect(header.querySelector('time')?.getAttribute('datetime')).toBe(newestTs);
    fireEvent.click(header);

    expect([...container.querySelectorAll('[data-testid="thinking-group-message"] time')]
      .map((time) => time.getAttribute('datetime'))).toEqual([firstTs, newestTs]);
  });

  it('flashes only after a timestamped tail append to the current group', () => {
    const first: Message = {
      role: 'tool', content: 'Run({})', messageId: 'append-tool-1', ts: firstTs,
    };
    const appended: Message = {
      role: 'tool', content: 'Read({})', messageId: 'append-tool-2', ts: newestTs,
    };
    useSessionStore.setState({ currentSessionId: 's1', currentMessages: [first] });
    m.setVirtualItems([{ index: 0, start: 0, size: 100 }]);
    const { container } = render(<ChatMessages />);

    const header = container.querySelector('.tool-group-header') as HTMLButtonElement;
    expect(header.querySelector('time')?.className).not.toContain('message-timestamp-flash');
    act(() => useSessionStore.setState({ currentMessages: [first, appended] }));

    const timestamp = container.querySelector('.tool-group-header time');
    expect(timestamp?.getAttribute('datetime')).toBe(newestTs);
    expect(timestamp?.className).toContain('message-timestamp-flash');
    expect(chatStylesSource).toContain('message-timestamp-flash 650ms ease-in-out 3');
    expect(chatStylesSource).toContain('prefers-reduced-motion: reduce');
  });

  it('consumes a batched append as one pulse for its group header', () => {
    const first: Message = {
      role: 'tool', content: 'Run({})', messageId: 'batch-tool-1', ts: firstTs,
    };
    const appendedOne: Message = {
      role: 'tool', content: 'Read({})', messageId: 'batch-tool-2', ts: newestTs,
    };
    const appendedTwo: Message = {
      role: 'tool', content: 'Write({})', messageId: 'batch-tool-3', ts: '2026-09-26T03:04:00.000Z',
    };
    useSessionStore.setState({ currentSessionId: 's1', currentMessages: [first] });
    m.setVirtualItems([{ index: 0, start: 0, size: 100 }]);
    const { container } = render(<ChatMessages />);

    act(() => useSessionStore.setState({ currentMessages: [first, appendedOne, appendedTwo] }));
    const timestamp = container.querySelector('.tool-group-header time') as HTMLElement;
    expect(timestamp.getAttribute('datetime')).toBe(appendedTwo.ts);
    expect(timestamp.className).toContain('message-timestamp-flash');

    fireEvent.animationStart(timestamp);
    fireEvent.animationEnd(timestamp);
    expect(container.querySelector('.tool-group-header time')?.className)
      .not.toContain('message-timestamp-flash');
  });

  it('does not flash when the initial history fetch replaces a summary tail', () => {
    const summaryTail: Message = {
      role: 'tool', content: 'Read({})', messageId: 'initial-summary-tail', ts: firstTs,
    };
    const fetchedTail: Message = {
      role: 'tool', content: 'Write({})', messageId: 'initial-history-tail', ts: newestTs,
    };
    useSessionStore.setState({
      currentSessionId: 's1',
      currentMessages: [summaryTail],
      initialLoading: true,
    });
    m.setVirtualItems([{ index: 0, start: 0, size: 100 }]);
    const { container } = render(<ChatMessages />);

    act(() => useSessionStore.setState({
      currentMessages: [summaryTail, fetchedTail],
      initialLoading: false,
    }));

    expect(container.querySelector('.tool-group-header time')?.getAttribute('datetime')).toBe(newestTs);
    expect(container.querySelector('.tool-group-header time')?.className).not.toContain('message-timestamp-flash');
  });

  it('does not flash for missing or invalid appended times or content updates', () => {
    const first: Message = {
      role: 'tool', content: 'Run({})', messageId: 'append-invalid-1', ts: firstTs,
    };
    const { container } = (() => {
      useSessionStore.setState({ currentSessionId: 's1', currentMessages: [first] });
      m.setVirtualItems([{ index: 0, start: 0, size: 100 }]);
      return render(<ChatMessages />);
    })();

    act(() => useSessionStore.setState({ currentMessages: [first, {
      role: 'tool', content: 'Read({})', messageId: 'append-invalid-2', ts: 'not a date',
    }] }));
    expect(container.querySelector('.tool-group-header time')?.getAttribute('datetime')).toBe(firstTs);
    expect(container.querySelector('.tool-group-header time')?.className).not.toContain('message-timestamp-flash');

    act(() => useSessionStore.setState({ currentMessages: [first] }));
    act(() => useSessionStore.setState({ currentMessages: [first, {
      role: 'tool', content: 'Read({})', messageId: 'append-invalid-2',
    }] }));
    expect(container.querySelector('.tool-group-header time')?.className).not.toContain('message-timestamp-flash');

    act(() => useSessionStore.setState({ currentMessages: [first] }));
    const updatedFirst = { ...first, content: 'Run({"stream":"updated"})' };
    act(() => useSessionStore.setState({ currentMessages: [updatedFirst] }));
    expect(container.querySelector('.tool-group-header time')?.className).not.toContain('message-timestamp-flash');
  });

  it('flashes only the outer NonBody header for an appended nested block', () => {
    useAppSettingsStore.setState({ mergeConsecutiveNonBodyBlocks: true });
    const first: Message = {
      role: 'thinking', content: 'first thought', messageId: 'nested-think-1', ts: firstTs,
    };
    const appended: Message = {
      role: 'thinking', content: 'second thought', messageId: 'nested-think-2', ts: newestTs,
    };
    useSessionStore.setState({ currentSessionId: 's1', currentMessages: [first] });
    m.setVirtualItems([{ index: 0, start: 0, size: 100 }]);
    const { container } = render(<ChatMessages />);

    act(() => useSessionStore.setState({ currentMessages: [first, appended] }));
    const outer = container.querySelector('.non-body-group > button') as HTMLButtonElement;
    expect(outer.querySelector('time')?.getAttribute('datetime')).toBe(newestTs);
    expect(outer.querySelector('time')?.className).toContain('message-timestamp-flash');
    fireEvent.click(outer);

    const inner = container.querySelector('.non-body-group .thinking > button time');
    expect(inner?.getAttribute('datetime')).toBe(newestTs);
    expect(inner?.className).not.toContain('message-timestamp-flash');
  });

  it('does not flash on initial history, prepend, session switch, or filter/layout changes', () => {
    const first: Message = {
      role: 'tool', content: 'Run({})', messageId: 'nonflash-1', ts: firstTs,
    };
    const taskReport: Message = {
      role: 'assistant', content: '@@@@by agent : ses_worker | Worker\nfinished',
      messageId: 'nonflash-task', ts: newestTs,
    };
    useAppSettingsStore.setState({ showTaskAgent: true });
    useSessionStore.setState({ currentSessionId: 's1', currentMessages: [first, taskReport] });
    m.setVirtualItems([{ index: 0, start: 0, size: 100 }, { index: 1, start: 100, size: 100 }]);
    const { container } = render(<ChatMessages />);

    const headerTime = () => container.querySelector('.tool-group-header time');
    expect(headerTime()?.className).not.toContain('message-timestamp-flash');
    fireEvent.click(container.querySelector('.tool-group-header')!);
    fireEvent.click(container.querySelector('.tool-group-header')!);
    expect(headerTime()?.className).not.toContain('message-timestamp-flash');

    act(() => useAppSettingsStore.setState({ showTaskAgent: false, mergeConsecutiveNonBodyBlocks: true }));
    expect(container.querySelector('.non-body-group > button time')?.className)
      .not.toContain('message-timestamp-flash');

    const older: Message = { role: 'tool', content: 'Old({})', messageId: 'nonflash-old', ts: '2026-09-26T02:00:00.000Z' };
    act(() => useSessionStore.setState({ currentMessages: [older, first] }));
    expect(container.querySelector('.non-body-group > button time')?.className)
      .not.toContain('message-timestamp-flash');

    const switched: Message = { role: 'tool', content: 'Other({})', messageId: 'nonflash-s2', ts: newestTs };
    act(() => useSessionStore.setState({ currentSessionId: 's2', currentMessages: [switched] }));
    expect(container.querySelector('.non-body-group > button time')?.className)
      .not.toContain('message-timestamp-flash');
  });
});

describe('worker report message treatment', () => {
  it('labels only task-agent reports in the message body', () => {
    const messages = [
      { role: 'assistant' as const, content: '@@@@by agent : ses_1 | Worker\nfinished' },
      { role: 'assistant' as const, content: '////by agent : ses_2 | Meta\nplan' },
      { role: 'assistant' as const, content: '@@@@by qq : user:1 | Nick\nhello' },
      { role: 'assistant' as const, content: 'ordinary reply' },
    ];
    useSessionStore.setState({ currentSessionId: 's1', currentMessages: messages });
    m.setTotalSize(400);
    m.setVirtualItems(messages.map((_, index) => ({ index, start: index * 100, size: 100 })));

    const { container } = render(<ChatMessages />);

    expect(container.querySelectorAll('.worker-report-label')).toHaveLength(1);
    expect(container.querySelector('.message-row-worker-report')?.textContent).toContain('finished');
    expect(container.querySelector('.message-row-worker-report')?.textContent).toContain('TA report');
  });
});

// ── TUI (default) vs Bubble view ──
// The two presentations are separated by the `.bubble-mode` class on the scroll
// container: only the Bubble view mounts it, and every bubble/alignment rule in
// index.css is scoped to it. The shared row classes and the worker-report
// treatment must exist in both views.
describe('view mode layering', () => {
  const viewMessages: Message[] = [
    { role: 'user', content: 'plain user request' },
    { role: 'assistant', content: '@@@@by agent : ses_1 | Worker\nfinished' },
  ];

  function renderView() {
    useSessionStore.setState({ currentSessionId: 's1', currentMessages: viewMessages });
    m.setTotalSize(200);
    m.setVirtualItems(viewMessages.map((_, index) => ({ index, start: index * 100, size: 100 })));
    const { container } = render(<ChatMessages />);
    return { container, scroller: container.querySelector('.overflow-auto') };
  }

  it('mounts bubble-mode only in the Bubble view while keeping the shared row classes', () => {
    useAppSettingsStore.setState({ chatViewStyle: 'tui' });
    const tui = renderView();
    expect(tui.scroller).not.toBeNull();
    expect(tui.scroller?.className).not.toContain('bubble-mode');
    expect(tui.container.querySelector('.message-row.message-row-user')).not.toBeNull();
    expect(tui.container.querySelector('.message-row.message-row-assistant')).not.toBeNull();
    cleanup();

    useAppSettingsStore.setState({ chatViewStyle: 'bubble' });
    const bubble = renderView();
    expect(bubble.scroller?.className).toContain('bubble-mode');
    expect(bubble.container.querySelector('.message-row.message-row-user')).not.toBeNull();
    expect(bubble.container.querySelector('.message-row.message-row-assistant')).not.toBeNull();
  });

  it('keeps the worker-report label and row marker in both views', () => {
    for (const chatViewStyle of ['tui', 'bubble'] as const) {
      useAppSettingsStore.setState({ chatViewStyle });
      const { container } = renderView();

      expect(container.querySelectorAll('.worker-report-label')).toHaveLength(1);
      const row = container.querySelector('.message-row-worker-report');
      expect(row).not.toBeNull();
      expect(row?.classList.contains('message-row-assistant')).toBe(true);
      expect(row?.textContent).toContain('TA report');

      cleanup();
    }
  });
});

describe('ChatMessages scroll positioning', () => {
  it('scrolls to the bottom when history finishes loading after entering a session', () => {
    // Refresh: no session selected, no messages → empty state, no scroll element.
    const { container } = render(<ChatMessages />);
    expect(container.querySelector('.overflow-auto')).toBeNull();

    // selectSession(): currentSessionId is set synchronously, but the summary=1
    // snapshot carries no history → messages still empty.
    act(() => {
      useSessionStore.setState({ currentSessionId: 's1', currentMessages: [] });
    });
    expect(container.querySelector('.overflow-auto')).toBeNull();

    // The async fresh-history fetch resolves → messages arrive. This is the
    // bug scenario: the fresh container mounts with scrollTop = 0 and tall
    // content; we must still land at the bottom.
    m.setTotalSize(2000);
    act(() => {
      useSessionStore.setState({ currentMessages: msgs(5) });
    });

    const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;
    expect(scrollEl).not.toBeNull();
    expect(scrollEl.scrollTop).toBe(2000);
  });

  it('binds user scroll tracking when async history mounts the first virtual rows', () => {
    useSessionStore.setState({ currentSessionId: 's1', currentMessages: [] });
    const { container } = render(<ChatMessages />);
    expect(container.querySelector('.overflow-auto')).toBeNull();

    m.setTotalSize(2000);
    act(() => {
      useSessionStore.setState({ currentMessages: msgs(4) });
    });
    const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;
    expect(scrollEl.scrollTop).toBe(2000);

    userScroll(scrollEl, 500);
    m.setTotalSize(2600);
    act(() => {
      useSessionStore.setState({ currentMessages: [...msgs(3), { role: 'assistant', content: 'streamed after user scroll' }] });
    });
    expect(scrollEl.scrollTop).toBe(500);
  });

  it('re-scrolls to the true bottom when the virtualizer measures the real item heights', () => {
    useSessionStore.setState({ currentSessionId: 's1' });
    const { container } = render(<ChatMessages />);

    m.setTotalSize(1000);
    act(() => {
      useSessionStore.setState({ currentMessages: msgs(3) });
    });
    const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;
    expect(scrollEl.scrollTop).toBe(1000);

    // Items get measured → total size changes while still pinned at the bottom.
    m.setTotalSize(1600);
    act(() => {
      useSessionStore.setState({ currentMessages: msgs(3) });
    });
    expect(scrollEl.scrollTop).toBe(1600);
  });

  it('switching sessions also lands on the latest messages', () => {
    useSessionStore.setState({ currentSessionId: 's1', currentMessages: msgs(4) });
    const { container } = render(<ChatMessages />);
    const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;

    // Simulate selectSession('s2'): the target session's history arrives async
    // after the id switch, like the refresh case.
    m.setTotalSize(3000);
    act(() => {
      useSessionStore.setState({ currentSessionId: 's2', currentMessages: msgs(6) });
    });
    expect(scrollEl.scrollTop).toBe(3000);
  });

  it('auto-scrolls on new messages while pinned at the bottom', () => {
    useSessionStore.setState({ currentSessionId: 's1', currentMessages: msgs(4) });
    const { container } = render(<ChatMessages />);
    const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;
    expect(scrollEl.scrollTop).toBe(0); // empty before history arrives

    m.setTotalSize(2000);
    act(() => {
      useSessionStore.setState({ currentMessages: msgs(4) });
    });
    expect(scrollEl.scrollTop).toBe(2000);

    m.setTotalSize(2600);
    act(() => {
      useSessionStore.setState({ currentMessages: [...msgs(4), ...msgs(1, 'new')] });
    });
    expect(scrollEl.scrollTop).toBe(2600);
  });

  it('stops following the bottom after a history-result jump', () => {
    const initial = msgs(5).map((message, index) => ({ ...message, messageId: `history-${index}` }));
    useSessionStore.setState({ currentSessionId: 's1', currentMessages: initial });
    m.setTotalSize(2000);
    const ref = createRef<ChatMessagesHandle>();
    const { container } = render(<ChatMessages ref={ref} />);
    const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;
    expect(scrollEl.scrollTop).toBe(2000);

    act(() => {
      expect(ref.current?.scrollToMessage(initial[0]!, 0)).toBe(true);
      // Model the programmatic scroll produced by the real virtualizer when it
      // brings an older search result into view.
      scrollEl.scrollTop = 0;
      fireEvent.scroll(scrollEl);
    });

    m.setTotalSize(2400);
    act(() => {
      useSessionStore.setState({
        currentMessages: [...initial, { role: 'assistant', content: 'later history row', messageId: 'history-5' }],
      });
    });

    expect(scrollEl.scrollTop).toBe(0);
  });

  it('keeps following through measurement scrolls, stream growth, final, result, and DONE', () => {
    const initial = msgs(4);
    useSessionStore.setState({ currentSessionId: 's1', currentMessages: initial });
    m.setTotalSize(1400);
    const { container } = render(<ChatMessages />);
    const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;
    expect(scrollEl.scrollTop).toBe(1400);

    const applyStep = (totalSize: number, currentMessages: Message[]) => {
      // Simulate the browser/virtualizer emitting a layout scroll while the
      // old scrollTop is still at the previous bottom. There is no user
      // gesture in this sequence.
      m.setTotalSize(totalSize);
      programmaticScroll(scrollEl);
      act(() => {
        useSessionStore.setState({ currentMessages });
      });
      expect(scrollEl.scrollTop).toBe(totalSize);
    };

    applyStep(1800, [
      ...initial.slice(0, 3),
      { role: 'assistant', content: 'stream delta 1', nativeItemId: 'turn-1' },
    ]);
    applyStep(2200, [
      ...initial.slice(0, 3),
      {
        role: 'assistant',
        content: Array.from({ length: 40 }, (_, index) => `stream line ${index}`).join('\n'),
        nativeItemId: 'turn-1',
      },
    ]);
    applyStep(2400, [
      ...initial.slice(0, 3),
      { role: 'assistant', content: 'final answer', nativeItemId: 'turn-1' },
    ]);
    applyStep(2500, [
      ...initial.slice(0, 3),
      { role: 'assistant', content: 'final answer', messageId: 'canonical-1' },
      { role: 'system', content: '[DONE] Task completed', nativeItemId: 'done-1' },
    ]);
    applyStep(2600, [
      ...initial.slice(0, 3),
      { role: 'assistant', content: 'final answer refreshed', messageId: 'canonical-1' },
      { role: 'system', content: '[DONE] Task completed', nativeItemId: 'done-1' },
    ]);
  });

  it('does not restore a stale reading anchor after streaming suppresses the wheel scroll event', () => {
    vi.useFakeTimers();
    const restoreGeometry = installRowGeometry();
    try {
      const messages = msgs(22).map((message, index) => ({ ...message, messageId: `stable-${index}` }));
      useSessionStore.setState({ currentSessionId: 'stream-anchor-expiry', currentMessages: messages.slice(0, 20) });
      m.setTotalSize(2000);
      m.setVirtualItems(rowWindow([9, 10, 11, 12, 13, 14]));
      const { container } = render(<ChatMessages />);
      const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;
      act(() => { vi.advanceTimersByTime(100); });
      userScroll(scrollEl, 1000);
      act(() => { vi.advanceTimersByTime(100); });
      fireEvent.wheel(scrollEl, { deltaY: -300 });
      // A queued layout scroll at the old position precedes actual wheel
      // movement. It must not recreate the anchor the gesture just discarded.
      fireEvent.scroll(scrollEl);
      // A streaming render lands between wheel input and its scroll event.
      m.setTotalSize(2100);
      act(() => { useSessionStore.setState({ currentMessages: messages.slice(0, 21) }); });
      scrollEl.scrollTop = 700;
      fireEvent.scroll(scrollEl);
      fireEvent(scrollEl, new Event('scrollend'));
      act(() => { vi.advanceTimersByTime(350); });
      // Once the input quiet period ends, another delta must not revive the
      // anchor from before the gesture and pull the reader down by 300px.
      m.setTotalSize(2200);
      act(() => { useSessionStore.setState({ currentMessages: messages }); });
      act(() => { vi.advanceTimersByTime(50); });
      expect(scrollEl.scrollTop).toBe(700);
    } finally {
      restoreGeometry();
    }
  });

  it('keeps upward intent when a layout scroll arrives before the wheel movement', () => {
    vi.useFakeTimers();
    useSessionStore.setState({ currentSessionId: 's1', currentMessages: msgs(4) });
    m.setTotalSize(2000);
    const { container } = render(<ChatMessages />);
    const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;
    fireEvent.wheel(scrollEl, { deltaY: -700 });
    // A queued browser anchoring correction reaches the old bottom before
    // the upward wheel's actual scroll. It must not re-enable tail follow.
    scrollEl.scrollTop = 2020;
    fireEvent.scroll(scrollEl);
    act(() => useSessionStore.setState({ currentMessages: [...msgs(4)] }));
    scrollEl.scrollTop = 1300;
    fireEvent.scroll(scrollEl);
    act(() => vi.advanceTimersByTime(1000));
    m.setTotalSize(2400);
    act(() => useSessionStore.setState({ currentMessages: [...msgs(4)] }));
    expect(scrollEl.scrollTop).toBe(1300);
  });

  it.each(['wheel', 'touchstart'] as const)(
    'keeps a %s gesture active across delayed multi-frame inertia scrolls',
    (inputType) => {
      vi.useFakeTimers();
      useSessionStore.setState({ currentSessionId: 's1', currentMessages: msgs(4) });
      m.setTotalSize(2000);
      const { container } = render(<ChatMessages />);
      const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;
      expect(scrollEl.scrollTop).toBe(2000);

      // The first input does not have to produce a scroll event immediately.
      // Inertia/smooth scrolling can deliver the actual movement several
      // animation frames later. The old one-rAF intent marker expires here.
      if (inputType === 'wheel') fireEvent.wheel(scrollEl, { deltaY: -700 });
      else fireEvent.touchStart(scrollEl);
      vi.advanceTimersByTime(64);

      scrollEl.scrollTop = 700;
      fireEvent.scroll(scrollEl);
      vi.advanceTimersByTime(48);
      scrollEl.scrollTop = 500;
      fireEvent.scroll(scrollEl);

      m.setTotalSize(2600);
      act(() => {
        useSessionStore.setState({
          currentMessages: [...msgs(4), { role: 'assistant', content: 'late stream delta' }],
        });
      });

      expect(scrollEl.scrollTop).toBe(500);
      expect(container.querySelector('[title="Scroll to bottom"]')).not.toBeNull();
    },
  );

  it('does not opt out of follow mode for a trusted scroll without user input intent', () => {
    // jsdom cannot manufacture a trusted Event: its isTrusted property is a
    // non-configurable UA-owned getter. Guard the stronger source contract
    // here, then exercise the same no-input programmatic-scroll path below.
    expect(chatMessagesSource).not.toMatch(/isTrusted/);
    useSessionStore.setState({ currentSessionId: 's1', currentMessages: msgs(4) });
    m.setTotalSize(2000);
    const { container } = render(<ChatMessages />);
    const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;
    expect(scrollEl.scrollTop).toBe(2000);

    // A browser/virtualizer correction can deliver a trusted scroll while no
    // wheel, touch, pointer, or keyboard input preceded it.
    scrollEl.scrollTop = 700;
    programmaticScroll(scrollEl);
    m.setTotalSize(2400);
    act(() => {
      useSessionStore.setState({ currentMessages: [...msgs(4)] });
    });

    expect(scrollEl.scrollTop).toBe(2400);
  });

  it('does not treat a pure mouse hover pointermove as scroll intent', () => {
    vi.useFakeTimers();
    useSessionStore.setState({ currentSessionId: 's1', currentMessages: msgs(4) });
    m.setTotalSize(2000);
    const { container } = render(<ChatMessages />);
    const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;
    expect(scrollEl.scrollTop).toBe(2000);

    // Hover movement has no pressed button and must not open user-scroll
    // activity before a delayed virtualizer/measurement correction.
    pointerMove(scrollEl, 'mouse', 0);
    vi.advanceTimersByTime(64);
    scrollEl.scrollTop = 700;
    programmaticScroll(scrollEl);
    vi.advanceTimersByTime(64);

    m.setTotalSize(2400);
    act(() => {
      useSessionStore.setState({ currentMessages: [...msgs(4)] });
    });

    expect(scrollEl.scrollTop).toBe(2400);
  });

  it.each([[995, 600], [500, 2400]])('handles native scrollbar press at x=%i without treating body clicks as scrolling', (clientX, expectedTop) => {
    useSessionStore.setState({ currentSessionId: 'scrollbar-input', currentMessages: msgs(4) });
    m.setTotalSize(2000);
    const { container } = render(<ChatMessages />);
    const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;
    Object.defineProperties(scrollEl, {
      offsetWidth: { configurable: true, value: 1000 },
      clientWidth: { configurable: true, value: 983 },
      clientLeft: { configurable: true, value: 0 },
    });
    vi.spyOn(scrollEl, 'getBoundingClientRect').mockReturnValue({ left: 0, right: 1000, top: 0, bottom: 400, width: 1000, height: 400, x: 0, y: 0, toJSON: () => ({}) });
    fireEvent.mouseDown(scrollEl, { button: 0, clientX });
    scrollEl.scrollTop = 600;
    fireEvent.scroll(scrollEl);
    m.setTotalSize(2400);
    act(() => { useSessionStore.setState({ currentMessages: [...msgs(4), { role: 'assistant', content: 'tail update' }] }); });
    expect(scrollEl.scrollTop).toBe(expectedTop);
  });

  it('lets a pressed mouse pointer drag opt out of follow mode', () => {
    useSessionStore.setState({ currentSessionId: 's1', currentMessages: msgs(4) });
    m.setTotalSize(2000);
    const { container } = render(<ChatMessages />);
    const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;
    expect(scrollEl.scrollTop).toBe(2000);

    fireEvent.pointerDown(scrollEl, { pointerType: 'mouse', buttons: 1 });
    pointerMove(scrollEl, 'mouse', 1);
    scrollEl.scrollTop = 600;
    fireEvent.scroll(scrollEl);

    m.setTotalSize(2400);
    act(() => {
      useSessionStore.setState({
        currentMessages: [...msgs(4), { role: 'assistant', content: 'dragged away' }],
      });
    });

    expect(scrollEl.scrollTop).toBe(600);
    expect(container.querySelector('[title="Scroll to bottom"]')).not.toBeNull();
  });

  it('lets a real user scroll opt out after the programmatic layout window ends', () => {
    vi.useFakeTimers();
    useSessionStore.setState({ currentSessionId: 's1', currentMessages: msgs(4) });
    m.setTotalSize(2000);
    const { container } = render(<ChatMessages />);
    const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;
    expect(scrollEl.scrollTop).toBe(2000);

    // Finish a measurement/resize generation before the next user gesture.
    m.setTotalSize(2200);
    act(() => {
      useSessionStore.setState({ currentMessages: [...msgs(4)] });
      vi.advanceTimersByTime(1000);
    });

    userScroll(scrollEl, 600);
    m.setTotalSize(2600);
    act(() => {
      useSessionStore.setState({
        currentMessages: [...msgs(4), { role: 'assistant', content: 'must not pull user down' }],
      });
    });

    expect(scrollEl.scrollTop).toBe(600);
  });

  it('keeps follow mode after button recovery and a later UA scroll correction', () => {
    useSessionStore.setState({ currentSessionId: 's1', currentMessages: msgs(4) });
    m.setTotalSize(2000);
    const { container } = render(<ChatMessages />);
    const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;

    userScroll(scrollEl, 600);
    const button = container.querySelector('[title="Scroll to bottom"]') as HTMLButtonElement;
    expect(button).not.toBeNull();
    fireEvent.click(button);
    expect(scrollEl.scrollTop).toBe(2000);

    scrollEl.scrollTop = 1600;
    programmaticScroll(scrollEl);
    m.setTotalSize(2400);
    act(() => {
      useSessionStore.setState({
        currentMessages: [...msgs(4), { role: 'assistant', content: 'after correction' }],
      });
    });

    expect(scrollEl.scrollTop).toBe(2400);
  });

  it('keeps follow mode through a programmatic viewport resize', () => {
    vi.useFakeTimers();
    useSessionStore.setState({ currentSessionId: 's1', currentMessages: msgs(4) });
    m.setTotalSize(2000);
    const { container } = render(<ChatMessages />);
    const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;
    expect(scrollEl.scrollTop).toBe(2000);

    mockClientHeight = 360;
    act(() => {
      resizeObserverCallback?.([], {} as ResizeObserver);
      vi.runOnlyPendingTimers();
    });
    expect(scrollEl.scrollTop).toBe(2000);

    m.setTotalSize(2400);
    act(() => {
      useSessionStore.setState({ currentMessages: msgs(4) });
    });
    act(() => {
      resizeObserverCallback?.([], {} as ResizeObserver);
      vi.runOnlyPendingTimers();
    });
    expect(scrollEl.scrollTop).toBe(2400);
  });

  it('hides the button and follows new messages within the bottom threshold', () => {
    useSessionStore.setState({ currentSessionId: 's1', currentMessages: msgs(4) });
    m.setTotalSize(2000);
    const { container } = render(<ChatMessages />);
    const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;
    expect(scrollEl.scrollTop).toBe(2000);
    expect(container.querySelector('[title="Scroll to bottom"]')).toBeNull();

    // 2000 - (2000 - 400 - threshold) - 400 = threshold.
    userScroll(scrollEl, 2000 - 400 - SCROLL_BOTTOM_THRESHOLD);
    expect(container.querySelector('[title="Scroll to bottom"]')).toBeNull();

    m.setTotalSize(2200);
    act(() => {
      useSessionStore.setState({ currentMessages: [...msgs(4), ...msgs(1, 'new')] });
    });

    expect(scrollEl.scrollTop).toBe(2200);
    expect(container.querySelector('[title="Scroll to bottom"]')).toBeNull();
  });

  it('shows the button and does not follow when the user is beyond the threshold', () => {
    useSessionStore.setState({ currentSessionId: 's1', currentMessages: msgs(4) });
    m.setTotalSize(2000);
    const { container } = render(<ChatMessages />);
    const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;

    // One pixel beyond the follow zone must opt out.
    userScroll(scrollEl, 2000 - 400 - SCROLL_BOTTOM_THRESHOLD - 1);
    expect(container.querySelector('[title="Scroll to bottom"]')).not.toBeNull();
    m.setTotalSize(2600);
    act(() => {
      useSessionStore.setState({ currentMessages: [...msgs(4), ...msgs(1, 'new')] });
    });

    expect(scrollEl.scrollTop).toBe(2000 - 400 - SCROLL_BOTTOM_THRESHOLD - 1);
    expect(container.querySelector('[title="Scroll to bottom"]')).not.toBeNull();
  });

  it('temporarily hides the bottom button without changing its near-bottom state', () => {
    useSessionStore.setState({ currentSessionId: 's1', currentMessages: msgs(4) });
    m.setTotalSize(2000);
    const view = render(<ChatMessages />);
    const scrollEl = view.container.querySelector('.overflow-auto') as HTMLElement;
    userScroll(scrollEl, 2000 - 400 - SCROLL_BOTTOM_THRESHOLD - 1);
    expect(view.container.querySelector('[title="Scroll to bottom"]')).not.toBeNull();

    view.rerender(<ChatMessages hideScrollToBottom />);
    expect(view.container.querySelector('[title="Scroll to bottom"]')).toBeNull();

    view.rerender(<ChatMessages hideScrollToBottom={false} />);
    expect(view.container.querySelector('[title="Scroll to bottom"]')).not.toBeNull();
  });

  it('does not pull an away-from-bottom user down on measurement changes', () => {
    useSessionStore.setState({ currentSessionId: 's1', currentMessages: msgs(4) });
    m.setTotalSize(2000);
    const { container } = render(<ChatMessages />);
    const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;
    expect(scrollEl.scrollTop).toBe(2000);

    // A real user movement is explicitly marked before the layout change.
    userScroll(scrollEl, 700);
    m.setTotalSize(2400);
    act(() => {
      useSessionStore.setState({ currentMessages: [...msgs(4)] });
    });

    expect(scrollEl.scrollTop).toBe(700);
  });

  it('does NOT yank the user to the bottom when older messages are prepended while scrolled up', () => {
    useSessionStore.setState({ currentSessionId: 's1', currentMessages: msgs(4) });
    m.setTotalSize(2000);
    const { container } = render(<ChatMessages />);
    const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;

    // Land at the bottom on entry, then the user scrolls up to the top.
    expect(scrollEl.scrollTop).toBe(2000);
    userScroll(scrollEl, 0);
    expect(scrollEl.scrollTop).toBe(0);

    // loadOlderMessages prepends messages → total size grows.
    m.setTotalSize(3000);
    act(() => {
      useSessionStore.setState({
        currentMessages: [...msgs(2, 'old'), ...msgs(4)],
      });
    });
    // Scroll position is preserved at the top — NOT pulled back to the bottom.
    expect(scrollEl.scrollTop).toBe(0);
  });

  it('does NOT force-scroll on new messages when the user has scrolled up', () => {
    useSessionStore.setState({ currentSessionId: 's1', currentMessages: msgs(4) });
    m.setTotalSize(2000);
    const { container } = render(<ChatMessages />);
    const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;

    userScroll(scrollEl, 0); // user scrolls away → unpinned

    m.setTotalSize(2600);
    act(() => {
      useSessionStore.setState({ currentMessages: [...msgs(4), ...msgs(1, 'new')] });
    });
    expect(scrollEl.scrollTop).toBe(0);
  });

  it('keeps the user position during streaming deltas to the current message', () => {
    useSessionStore.setState({ currentSessionId: 's1', currentMessages: msgs(4) });
    m.setTotalSize(2000);
    const { container } = render(<ChatMessages />);
    const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;

    userScroll(scrollEl, 700);

    // A streaming update changes the same assistant message and its measured
    // height, rather than appending a new message.
    m.setTotalSize(2600);
    act(() => {
      useSessionStore.setState({
        currentMessages: [...msgs(3), { role: 'assistant', content: 'm-3\nmore streamed text' }],
      });
    });

    expect(scrollEl.scrollTop).toBe(700);
  });

  it('hides the button and resumes following after the user returns near the bottom', () => {
    useSessionStore.setState({ currentSessionId: 's1', currentMessages: msgs(4) });
    m.setTotalSize(2000);
    const { container } = render(<ChatMessages />);
    const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;

    userScroll(scrollEl, 500);
    expect(container.querySelector('[title="Scroll to bottom"]')).not.toBeNull();
    m.setTotalSize(2200);
    act(() => {
      useSessionStore.setState({ currentMessages: [...msgs(4), ...msgs(1, 'paused')] });
    });
    expect(scrollEl.scrollTop).toBe(500);

    // Returning within the threshold re-enables follow mode and hides the
    // button before the next message arrives.
    userScroll(scrollEl, 2200 - 400 - SCROLL_BOTTOM_THRESHOLD);
    expect(container.querySelector('[title="Scroll to bottom"]')).toBeNull();
    m.setTotalSize(2800);
    act(() => {
      useSessionStore.setState({ currentMessages: [...msgs(4), ...msgs(2, 'follow')] });
    });
    expect(scrollEl.scrollTop).toBe(2800);
    expect(container.querySelector('[title="Scroll to bottom"]')).toBeNull();
  });

  it('resets follow mode when switching sessions and returning to the first session', () => {
    useSessionStore.setState({ currentSessionId: 's1', currentMessages: msgs(4, 'A') });
    m.setTotalSize(1800);
    const { container } = render(<ChatMessages />);
    const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;

    userScroll(scrollEl, 500);
    expect(container.querySelector('[title="Scroll to bottom"]')).not.toBeNull();

    m.setTotalSize(1200);
    act(() => {
      useSessionStore.setState({ currentSessionId: 's2', currentMessages: msgs(3, 'B') });
    });
    expect(scrollEl.scrollTop).toBe(1200);

    userScroll(scrollEl, 400);
    m.setTotalSize(2100);
    act(() => {
      useSessionStore.setState({ currentSessionId: 's1', currentMessages: msgs(6, 'A-return') });
    });
    expect(scrollEl.scrollTop).toBe(2100);
    expect(container.querySelector('[title="Scroll to bottom"]')).toBeNull();
  });

  it('preserves the viewport anchor when older history is loaded above it', async () => {
    vi.useFakeTimers();
    const loadOlderMessages = vi.fn(async () => {
      // Simulate the store update caused by the async history response.
      m.setTotalSize(3000);
      useSessionStore.setState({
        currentMessages: [...msgs(2, 'old'), ...msgs(4)],
        historyLoading: false,
      });
    });
    useSessionStore.setState({
      currentSessionId: 's1',
      currentMessages: msgs(4),
      hasMoreMessages: true,
      historyLoading: false,
      loadOlderMessages,
    });
    m.setTotalSize(2000);
    const { container } = render(<ChatMessages />);
    const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;
    act(() => {
      vi.runOnlyPendingTimers();
    });

    // Pagination is triggered near the top, but not at the exact top.
    userScroll(scrollEl, 100);
    act(() => {
      vi.advanceTimersByTime(150);
    });
    await act(async () => {
      await Promise.resolve();
      vi.runOnlyPendingTimers();
    });

    expect(loadOlderMessages).toHaveBeenCalledOnce();
    expect(scrollEl.scrollTop).toBe(1100);
  });

  it('offers older history when a long folded non-body run leaves no scroll range', () => {
    const loadOlderMessages = vi.fn(async () => {});
    useAppSettingsStore.setState({ mergeConsecutiveNonBodyBlocks: true });
    useSessionStore.setState({
      currentSessionId: 'underfilled-run',
      currentMessages: Array.from({ length: 101 }, (_, index) => ({
        role: index % 2 === 0 ? 'thinking' : 'tool',
        content: `block ${index}`,
        blockId: `underfilled-${index}`,
      })),
      hasMoreMessages: true,
      historyLoading: false,
      loadOlderMessages,
    });
    m.setTotalSize(48);
    m.setVirtualItems([{ index: 0, start: 0, size: 48 }]);

    const { container } = render(<ChatMessages />);
    const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;
    expect(scrollEl.scrollHeight).toBeLessThan(scrollEl.clientHeight);
    expect(screen.getByRole('button', { name: 'Load older messages' })).toBeTruthy();

    // jsdom does not clamp scrollTop when content is shorter than the viewport.
    scrollEl.scrollTop = 0;
    fireEvent.wheel(scrollEl, { deltaY: -100 });
    expect(loadOlderMessages).toHaveBeenCalledOnce();
  });

  it('loads an underfilled history page from the visible fallback button', () => {
    const loadOlderMessages = vi.fn(async () => {});
    useAppSettingsStore.setState({ mergeConsecutiveNonBodyBlocks: true });
    useSessionStore.setState({
      currentSessionId: 'underfilled-button',
      currentMessages: [{ role: 'thinking', content: 'latest', blockId: 'latest' }],
      hasMoreMessages: true,
      historyLoading: false,
      loadOlderMessages,
    });
    m.setTotalSize(48);
    m.setVirtualItems([{ index: 0, start: 0, size: 48 }]);

    render(<ChatMessages />);
    fireEvent.click(screen.getByRole('button', { name: 'Load older messages' }));
    expect(loadOlderMessages).toHaveBeenCalledOnce();
  });

  it('loads from an upward wheel at the top without needing another scroll event', () => {
    vi.useFakeTimers();
    const loadOlderMessages = vi.fn(async () => {});
    useSessionStore.setState({ currentSessionId: 'wheel-at-top', currentMessages: msgs(4),
      hasMoreMessages: true, historyLoading: false, loadOlderMessages });
    m.setTotalSize(2000);
    const { container } = render(<ChatMessages />);
    const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;
    scrollEl.scrollTop = 0;
    for (let index = 0; index < 20; index += 1) fireEvent.wheel(scrollEl, { deltaY: -700 });
    act(() => vi.advanceTimersByTime(150));
    expect(loadOlderMessages).toHaveBeenCalledOnce();
    act(() => vi.advanceTimersByTime(1000));
    expect(loadOlderMessages).toHaveBeenCalledOnce();
  });

  it.each([[false, -700], [true, -700], [false, 700], [true, 700]] as const)(
    'serializes pending input with cached=%s and direction=%s', async (cached, deltaY) => {
    vi.useFakeTimers();
    const originalPrefetchCheck = useSessionStore.getState().hasPrefetchedOlderMessages;
    try {
      let release!: () => void;
      const loadOlderMessages = vi.fn(() => {
        useSessionStore.setState({ historyLoading: true });
        return new Promise<void>(resolve => { release = () => {
          useSessionStore.setState({ historyLoading: false,
            currentMessages: [...msgs(2, 'older'), ...useSessionStore.getState().currentMessages] }); resolve();
        }; });
      });
      useSessionStore.setState({ currentSessionId: 'pending-wheel', currentMessages: msgs(4),
        hasMoreMessages: true, historyLoading: false, loadOlderMessages,
        hasPrefetchedOlderMessages: () => cached });
      m.setTotalSize(2000);
      const { container } = render(<ChatMessages />);
      const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;
      userScroll(scrollEl, 0);
      act(() => vi.advanceTimersByTime(150));
      expect(loadOlderMessages).toHaveBeenCalledOnce();
      fireEvent.wheel(scrollEl, { deltaY });
      act(() => vi.advanceTimersByTime(50));
      expect(loadOlderMessages).toHaveBeenCalledOnce();
      await act(async () => { release(); await Promise.resolve(); });
      act(() => vi.advanceTimersByTime(150));
      expect(loadOlderMessages).toHaveBeenCalledTimes(deltaY < 0 ? 2 : 1);
    } finally {
      useSessionStore.setState({ hasPrefetchedOlderMessages: originalPrefetchCheck });
    }
  });

  it('does not postpone an upward request indefinitely across streaming renders', () => {
    vi.useFakeTimers();
    // Unlike the default zero-delay rAF shim, browser frames can still be
    // settling when the next stream row arrives and renews layout suppression.
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) =>
      window.setTimeout(() => cb(Date.now()), 16));
    vi.stubGlobal('cancelAnimationFrame', (id: number) => window.clearTimeout(id));
    const loadOlderMessages = vi.fn(async () => {});
    useSessionStore.setState({ currentSessionId: 'streaming-top', currentMessages: msgs(4),
      hasMoreMessages: true, historyLoading: false, loadOlderMessages });
    m.setTotalSize(2000);
    const { container } = render(<ChatMessages />);
    const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;
    scrollEl.scrollTop = 0;
    fireEvent.wheel(scrollEl, { deltaY: -700 });
    for (let index = 0; index < 5; index += 1) {
      act(() => vi.advanceTimersByTime(30));
      act(() => useSessionStore.setState({ currentMessages: msgs(5 + index) }));
    }
    expect(loadOlderMessages).toHaveBeenCalledOnce();
  });

  it('releases an obsolete page request after reselecting the same Session', async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const loadOlderMessages = vi.fn(() => new Promise<void>(resolve => { release = resolve; }));
    useSessionStore.setState({ currentSessionId: 'reselected-page', currentMessages: msgs(4),
      hasMoreMessages: true, historyLoading: false, loadOlderMessages,
      _selectionSeq: { 'reselected-page': 1 } });
    m.setTotalSize(2000);
    const { container } = render(<ChatMessages />);
    const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;
    userScroll(scrollEl, 0);
    act(() => vi.advanceTimersByTime(150));
    expect(loadOlderMessages).toHaveBeenCalledOnce();
    act(() => useSessionStore.setState({ _selectionSeq: { 'reselected-page': 2 } }));
    await act(async () => { release(); await Promise.resolve(); });
    fireEvent.wheel(scrollEl, { deltaY: -700 });
    act(() => vi.advanceTimersByTime(150));
    expect(loadOlderMessages).toHaveBeenCalledTimes(2);
  });

  it('lets a new upward gesture cancel the prior page anchor and load another page', async () => {
    vi.useFakeTimers();
    let page = 0;
    const loadOlderMessages = vi.fn(async () => {
      page += 1;
      m.setTotalSize(m.state.totalSize + 1000);
      useSessionStore.setState({
        currentMessages: [...msgs(2, `older-${page}`),
          ...useSessionStore.getState().currentMessages],
        historyLoading: false,
      });
    });
    useSessionStore.setState({
      currentSessionId: 's1',
      currentMessages: msgs(4),
      hasMoreMessages: true,
      historyLoading: false,
      loadOlderMessages,
    });
    m.setTotalSize(2000);
    const { container } = render(<ChatMessages />);
    const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;
    act(() => {
      vi.runOnlyPendingTimers();
    });

    userScroll(scrollEl, 100);
    act(() => {
      vi.advanceTimersByTime(150);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(loadOlderMessages).toHaveBeenCalledOnce();
    expect(scrollEl.scrollTop).toBe(1100);

    // The first prepend's anchor correction is still queued in requestAnimationFrame.
    // A second explicit upward gesture must take control before that correction runs.
    userScroll(scrollEl, 0);
    act(() => {
      vi.advanceTimersByTime(150);
    });

    expect(loadOlderMessages).toHaveBeenCalledTimes(2);
  });

  it('does not request another history page after a prepend restore without a new upward gesture', async () => {
    vi.useFakeTimers();
    let page = 0;
    const loadOlderMessages = vi.fn(async () => {
      page += 1;
      const current = useSessionStore.getState().currentMessages;
      m.setTotalSize(2000 + page * 1000);
      m.setVirtualItems(rowWindow([0, 1, 2, 3, 4, 5]));
      useSessionStore.setState({
        currentMessages: [...msgs(2, `page-${page}`), ...current],
        historyLoading: false,
      });
    });
    useSessionStore.setState({
      currentSessionId: 'no-auto-page',
      currentMessages: msgs(4),
      hasMoreMessages: true,
      historyLoading: false,
      loadOlderMessages,
    });
    m.setTotalSize(2000);
    m.setVirtualItems(rowWindow([0, 1, 2, 3]));
    const { container } = render(<ChatMessages />);
    const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;
    act(() => {
      vi.runOnlyPendingTimers();
    });

    userScroll(scrollEl, 100);
    await act(async () => {
      vi.advanceTimersByTime(180);
      await Promise.resolve();
    });
    expect(loadOlderMessages).toHaveBeenCalledOnce();

    // Let the virtualizer correction frames and their programmatic scroll
    // events settle. They must not be interpreted as another user request.
    act(() => {
      vi.advanceTimersByTime(1400);
    });
    expect(loadOlderMessages).toHaveBeenCalledOnce();
  });

  it('does not paginate from programmatic scroll or a downward wheel at the top', () => {
    vi.useFakeTimers();
    const loadOlderMessages = vi.fn(async () => {});
    useSessionStore.setState({
      currentSessionId: 'programmatic-no-page',
      currentMessages: msgs(6),
      hasMoreMessages: true,
      historyLoading: false,
      loadOlderMessages,
    });
    m.setTotalSize(1200);
    const { container } = render(<ChatMessages />);
    const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;
    scrollEl.scrollTop = 100;
    programmaticScroll(scrollEl);
    fireEvent.wheel(scrollEl, { deltaY: 100 });
    fireEvent.scroll(scrollEl);
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(loadOlderMessages).not.toHaveBeenCalled();
  });

  it('keeps the same logical row and viewport offset through a prepended page', async () => {
    vi.useFakeTimers();
    const restoreGeometry = installRowGeometry();
    try {
      const initial = msgs(4, 'page-anchor');
      const loadOlderMessages = vi.fn(async () => {
        m.setTotalSize(600);
        m.setVirtualItems(rowWindow([0, 1, 2, 3, 4, 5]));
        useSessionStore.setState({
          currentMessages: [...msgs(2, 'prepended'), ...initial],
          historyLoading: false,
        });
      });
      useSessionStore.setState({
        currentSessionId: 'row-anchor-prepend',
        currentMessages: initial,
        hasMoreMessages: true,
        historyLoading: false,
        loadOlderMessages,
      });
      m.setTotalSize(400);
      m.setVirtualItems(rowWindow([0, 1, 2, 3]));
      const { container } = render(<ChatMessages />);
      const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;
      act(() => {
        vi.runOnlyPendingTimers();
      });
      const beforeKey = m.state.options!.getItemKey!(1);
      userScroll(scrollEl, 100);
      const beforeRow = [...container.querySelectorAll<HTMLElement>('[data-scroll-anchor-key]')]
        .find((row) => row.dataset.scrollAnchorKey === beforeKey)!;
      const beforeOffset = beforeRow.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top;

      await act(async () => {
        vi.advanceTimersByTime(180);
        await Promise.resolve();
      });

      const afterRow = [...container.querySelectorAll<HTMLElement>('[data-scroll-anchor-key]')]
        .find((row) => row.dataset.scrollAnchorKey === beforeKey)!;
      expect(loadOlderMessages).toHaveBeenCalledOnce();
      expect(afterRow).toBeTruthy();
      expect(afterRow.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top).toBe(beforeOffset);
      expect(scrollEl.scrollTop).toBe(300);
    } finally {
      restoreGeometry();
    }
  });

  it.each([false, true])('re-resolves a grouped pagination anchor when prepended history changes the group key (cached=%s)', async (cached) => {
    vi.useFakeTimers();
    const restoreGeometry = installToolGroupRowGeometry();
    const originalPrefetchCheck = useSessionStore.getState().hasPrefetchedOlderMessages;
    try {
      useAppSettingsStore.setState({ mergeConsecutiveNonBodyBlocks: false });
      const initial: Message[] = [
        { role: 'tool', content: 'older tool one', blockId: 'group-anchor-old-one' },
        { role: 'tool', content: 'older tool two', blockId: 'group-anchor-old-two' },
        { role: 'assistant', content: 'middle answer', blockId: 'group-anchor-answer' },
        { role: 'user', content: 'newer question', blockId: 'group-anchor-question' },
        { role: 'assistant', content: 'latest answer', blockId: 'group-anchor-latest' },
      ];
      const olderPage: Message[] = [
        { role: 'user', content: 'history boundary', blockId: 'group-anchor-boundary' },
        { role: 'tool', content: 'tool joining the visible group', blockId: 'group-anchor-prepended-tool' },
      ];
      const loadOlderMessages = vi.fn(async () => {
        m.setTotalSize(800);
        m.setVirtualItems(rowWindow([0, 1, 2, 3, 4]));
        useSessionStore.setState({
          currentMessages: [...olderPage, ...initial],
          historyLoading: false,
        });
      });
      useSessionStore.setState({
        currentSessionId: 'group-anchor-prepend',
        currentMessages: initial,
        hasMoreMessages: true,
        historyLoading: false,
        loadOlderMessages,
        hasPrefetchedOlderMessages: () => cached,
      });
      m.setTotalSize(700);
      m.setVirtualItems(rowWindow([0, 1, 2, 3]));
      const { container } = render(<ChatMessages />);
      const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;
      act(() => {
        vi.runOnlyPendingTimers();
      });

      userScroll(scrollEl, 250);
      userScroll(scrollEl, 100);
      const beforeRow = [...container.querySelectorAll<HTMLElement>('[data-scroll-anchor-key]')]
        .find((row) => row.dataset.messageIdentity?.includes('group-anchor-old-one'))!;
      expect(beforeRow).toBeTruthy();
      const beforeKey = beforeRow.dataset.scrollAnchorKey;
      const beforeOffset = beforeRow.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top;

      await act(async () => {
        vi.advanceTimersByTime(cached ? 40 : 180);
        await Promise.resolve();
      });

      const afterRow = [...container.querySelectorAll<HTMLElement>('[data-scroll-anchor-key]')]
        .find((row) => row.dataset.messageIdentity?.includes('group-anchor-prepended-tool'))!;
      expect(loadOlderMessages).toHaveBeenCalledOnce();
      expect(afterRow).toBeTruthy();
      expect(afterRow.dataset.scrollAnchorKey).not.toBe(beforeKey);
      expect(afterRow.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top).toBe(beforeOffset);
      expect(scrollEl.scrollTop).toBe(200);
    } finally {
      useSessionStore.setState({ hasPrefetchedOlderMessages: originalPrefetchCheck });
      restoreGeometry();
    }
  });

  it('shows a spinner instead of the empty state while history is loading, then the empty state after', () => {
    // Enter a session whose snapshot has no history: messages empty + the
    // fresh-history fetch in flight (initialLoading=true) → spinner, no empty
    // state text.
    useSessionStore.setState({
      currentSessionId: 's1',
      currentMessages: [],
      initialLoading: true,
    });
    const { container, queryByText } = render(<ChatMessages />);
    expect(container.querySelector('.animate-spin')).not.toBeNull();
    expect(queryByText('No messages yet. Start a conversation.')).toBeNull();
    expect(container.querySelector('.overflow-auto')).toBeNull();

    // Fetch resolves and the session is genuinely empty → empty state appears.
    act(() => {
      useSessionStore.setState({ initialLoading: false });
    });
    expect(container.querySelector('.animate-spin')).toBeNull();
    expect(container.textContent).toContain('No messages yet. Start a conversation.');
  });

  it('keeps virtual item identity and DOM order when a preceding stream block appears', () => {
    const thinking = {
      role: 'thinking' as const,
      content: 'planning',
      nativeItemId: 'thinking-1',
    };
    const tool = {
      role: 'tool' as const,
      content: 'Command({"command":"true"})',
      nativeItemId: 'tool-1',
    };
    const answer = {
      role: 'assistant' as const,
      content: 'answer',
      nativeItemId: 'answer-1',
    };

    useSessionStore.setState({ currentSessionId: 's1', currentMessages: [tool, answer] });
    m.setVirtualItems([
      { index: 0, start: 0, size: 120 },
      { index: 1, start: 120, size: 120 },
    ]);
    const { container } = render(<ChatMessages />);

    const initialGetItemKey = m.state.options?.getItemKey;
    expect(initialGetItemKey).toBeTypeOf('function');
    const toolKey = initialGetItemKey!(0);
    const answerKey = initialGetItemKey!(1);

    // A late thinking block is a normal history/stream update. The existing
    // tool and answer must retain their identities after their indexes shift.
    m.setVirtualItems([
      { index: 0, start: 0, size: 120 },
      { index: 1, start: 120, size: 120 },
      { index: 2, start: 240, size: 120 },
    ]);
    act(() => {
      useSessionStore.setState({ currentMessages: [thinking, tool, answer] });
    });

    const nextGetItemKey = m.state.options?.getItemKey;
    expect(nextGetItemKey).toBeTypeOf('function');
    expect(nextGetItemKey!(1)).toBe(toolKey);
    expect(nextGetItemKey!(2)).toBe(answerKey);
    expect(
      [...container.querySelectorAll('[data-index]')].map((node) =>
        node.getAttribute('data-index'),
      ),
    ).toEqual(['0', '1', '2']);
    const rows = [...container.querySelectorAll('[data-index]')] as HTMLElement[];
    expect(rows.map((row) => row.style.position)).toEqual(['', '', '']);
    expect(rows.map((row) => row.style.marginTop)).toEqual(['0px', '0px', '0px']);

    // A stale measurement can report a later start before the preceding row's
    // actual streamed height. The flow offset is clamped, so the browser's
    // normal layout, rather than an absolute transform, keeps rows disjoint.
    m.setVirtualItems([
      { index: 0, start: 0, size: 240 },
      { index: 1, start: 120, size: 120 },
      { index: 2, start: 240, size: 120 },
    ]);
    act(() => {
      useSessionStore.setState({ currentMessages: [thinking, tool, answer] });
    });
    const overlappedRows = [...container.querySelectorAll('[data-index]')] as HTMLElement[];
    expect(overlappedRows.map((row) => row.style.marginTop)).toEqual(['0px', '0px', '0px']);
  });

  it('keeps the virtual key when a provisional tool delta changes role', () => {
    const provisional: Message = {
      role: 'assistant',
      content: 'running command',
      nativeItemId: 'tool-transition-1',
    };
    useSessionStore.setState({ currentSessionId: 's1', currentMessages: [provisional] });
    m.setVirtualItems([{ index: 0, start: 0, size: 120 }]);
    const { container } = render(<ChatMessages />);

    const getItemKey = m.state.options?.getItemKey;
    expect(getItemKey).toBeTypeOf('function');
    const provisionalKey = getItemKey!(0);
    expect(groupMessages([provisional])[0]).toEqual(provisional);

    // appendEventToMessages preserves the Message identity when the provider
    // finalizes the same native item as a tool. Reusing the logical display
    // key prevents a virtual row remount during a neighboring delta resize.
    provisional.role = 'tool';
    act(() => {
      useSessionStore.setState({ currentMessages: [provisional] });
    });

    expect(getItemKey!(0)).toBe(provisionalKey);
    expect([...container.querySelectorAll('[data-index]')].map((row) => row.getAttribute('data-index')))
      .toEqual(['0']);
  });

  it('hides empty thinking placeholders but renders their later content without removing store identities', () => {
    const empty: Message = { role: 'thinking', content: '', nativeItemId: 'empty-to-real' };
    useSessionStore.setState({ currentSessionId: 's1', currentMessages: [empty] });
    m.setVirtualItems([{ index: 0, start: 0, size: 120 }]);
    render(<ChatMessages />);
    expect(screen.queryByRole('button', { name: 'thinking' })).toBeNull();
    expect(useSessionStore.getState().currentMessages).toEqual([empty]);
    act(() => useSessionStore.setState({ currentMessages: [{ ...empty, content: 'real reasoning' }] }));
    fireEvent.click(screen.getByRole('button', { name: 'thinking' }));
    expect(screen.getByText('real reasoning')).toBeTruthy();
  });

  it('keeps an expanded thinking group and its virtual row while adjacent thinking streams in', () => {
    const first: Message = {
      role: 'thinking',
      content: 'streamed first thought',
      blockId: 'stream-group-first',
    };
    useSessionStore.setState({ currentSessionId: 's1', currentMessages: [first] });
    m.setVirtualItems([{ index: 0, start: 0, size: 120 }]);
    const { container } = render(<ChatMessages />);
    const getItemKey = m.state.options?.getItemKey;
    const initialKey = getItemKey?.(0);
    const firstDisclosure = screen.getByRole('button', { name: 'thinking' });
    fireEvent.click(firstDisclosure);
    expect(firstDisclosure.getAttribute('aria-expanded')).toBe('true');

    act(() => {
      useSessionStore.setState({
        currentMessages: [
          first,
          { role: 'thinking', content: 'streamed second thought', blockId: 'stream-group-second' },
        ],
      });
    });

    const updatedDisclosure = screen.getByRole('button', { name: '2 thinking blocks' });
    expect(getItemKey?.(0)).toBe(initialKey);
    expect(updatedDisclosure.getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('streamed first thought');
    expect(container.textContent).toContain('streamed second thought');
  });

  it('scopes virtual rows and expanded thinking-group state to the selected Session', () => {
    const thinking: Message[] = [
      { role: 'thinking', content: 'session-scoped plan', messageId: 'same-message-id' },
      { role: 'thinking', content: 'session-scoped detail', blockId: 'same-thinking-block' },
    ];
    useSessionStore.setState({ currentSessionId: 's1', currentMessages: thinking });
    m.setVirtualItems([{ index: 0, start: 0, size: 120 }]);
    const { container } = render(<ChatMessages />);

    const firstKey = m.state.options?.getItemKey?.(0);
    const disclosure = container.querySelector('.thinking button')!;
    fireEvent.click(disclosure);
    expect(disclosure.getAttribute('aria-expanded')).toBe('true');

    act(() => {
      useSessionStore.setState({ currentSessionId: 's2', currentMessages: thinking.map((item) => ({ ...item })) });
    });

    expect(m.state.options?.getItemKey?.(0)).not.toBe(firstKey);
    expect(container.querySelector('.thinking button')?.getAttribute('aria-expanded')).toBe('false');
  });

  it('keeps an expanded non-body parent across stream appends and resets it on Session change', () => {
    useAppSettingsStore.setState({ mergeConsecutiveNonBodyBlocks: true });
    const first: Message = {
      role: 'thinking',
      content: 'session-scoped plan '.repeat(1_300),
      blockId: 'non-body-stream-first',
    };
    const second: Message = {
      role: 'tool',
      content: 'Command({"command":"true"})',
      blockId: 'non-body-stream-second',
    };
    useSessionStore.setState({ currentSessionId: 's1', currentMessages: [first] });
    m.setVirtualItems([{ index: 0, start: 0, size: 120 }]);
    const { container } = render(<ChatMessages />);

    const parent = screen.getByRole('button', { name: /1 non-body blocks/ });
    const firstKey = m.state.options?.getItemKey?.(0);
    fireEvent.click(parent);
    expect(parent.getAttribute('aria-expanded')).toBe('true');
    const thinkingDisclosure = screen.getByRole('button', { name: 'thinking' });
    fireEvent.click(thinkingDisclosure);
    expect(thinkingDisclosure.getAttribute('aria-expanded')).toBe('true');

    act(() => {
      useSessionStore.setState({ currentMessages: [first, second] });
    });
    const streamedParent = screen.getByRole('button', { name: /2 non-body blocks/ });
    expect(m.state.options?.getItemKey?.(0)).toBe(firstKey);
    expect(streamedParent.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('button', { name: 'thinking' }).getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('session-scoped plan');
    expect(screen.getByRole('button', { name: '1 tools' })).toBeTruthy();

    const streamedKey = m.state.options?.getItemKey?.(0);
    act(() => {
      useSessionStore.setState({
        currentSessionId: 's2',
        currentMessages: [first, second].map((item) => ({ ...item })),
      });
    });

    expect(m.state.options?.getItemKey?.(0)).not.toBe(streamedKey);
    expect(screen.getByRole('button', { name: /2 non-body blocks/ }).getAttribute('aria-expanded'))
      .toBe('false');
    expect(screen.queryByRole('button', { name: '1 tools' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /2 non-body blocks/ }));
    expect(screen.getByRole('button', { name: 'thinking' }).getAttribute('aria-expanded'))
      .toBe('false');
  });

  it('keeps a tall streamed block in document flow while preserving a scrolled-up viewport', () => {
    const messages = [
      { role: 'thinking', content: 'planning', nativeItemId: 'thinking-1' },
      { role: 'tool', content: 'Command({"command":"true"})', nativeItemId: 'tool-1' },
      { role: 'assistant', content: 'short answer', nativeItemId: 'answer-1' },
    ];
    useSessionStore.setState({ currentSessionId: 's1', currentMessages: messages });
    m.setTotalSize(1800);
    m.setVirtualItems([
      { index: 0, start: 0, size: 100 },
      { index: 1, start: 100, size: 100 },
      { index: 2, start: 200, size: 100 },
    ]);
    const { container } = render(<ChatMessages />);
    const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;
    expect(scrollEl.scrollTop).toBe(1800);

    // The user scrolls away from the bottom while the answer is still
    // streaming. A later, much taller content delta must not auto-scroll or
    // use an old absolute position to cover the tool/thinking rows.
    userScroll(scrollEl, 500);
    const tallAnswer = Array.from({ length: 100 }, (_, index) => `line ${index}`).join('\n');
    m.setTotalSize(2400);
    act(() => {
      useSessionStore.setState({
        currentMessages: [
          messages[0]!,
          messages[1]!,
          { ...messages[2]!, content: tallAnswer },
        ],
      });
    });

    expect(scrollEl.scrollTop).toBe(500);
    expect(container.textContent).toContain('line 99');
    const rows = [...container.querySelectorAll('[data-index]')] as HTMLElement[];
    expect(rows.map((row) => row.getAttribute('data-index'))).toEqual(['0', '1', '2']);
    // jsdom has no layout engine, so this verifies the structural guarantee:
    // rows are normal-flow elements and there is no transform/absolute
    // positioning that could paint the stale virtual coordinates on top of a
    // newly expanded row. Browser geometry still needs a real-browser check.
    expect(rows.every((row) => row.style.position === '' && !row.style.transform)).toBe(true);
  });
});

// ── Session-switch scroll memory (Appearance: "Keep reading position per session") ──
// jsdom reports zero-size rects, which leaves the snapshot code inert (it needs
// a rendered row intersecting the viewport). Model a fixed-row layout so the
// real snapshot/restore path runs and the resulting scrollTop is deterministic:
// a row's viewport top is `index * 100 - scrollTop`, the scroll container is the
// viewport (top 0, height clientHeight), and every row is 100px tall.
function installRowGeometry() {
  const makeRect = (top: number, height: number, width: number): DOMRect => ({
    top,
    bottom: top + height,
    left: 0,
    right: width,
    width,
    height,
    x: 0,
    y: top,
    toJSON: () => ({}),
  }) as DOMRect;
  const original = HTMLElement.prototype.getBoundingClientRect;
  Object.defineProperty(HTMLElement.prototype, 'getBoundingClientRect', {
    configurable: true,
    value(this: HTMLElement) {
      if (this.classList?.contains('overflow-auto')) {
        return makeRect(0, this.clientHeight, 800);
      }
      const index = Number(this.dataset?.index);
      if (!Number.isNaN(index)) {
        const scroller = this.closest('.overflow-auto') as HTMLElement | null;
        return makeRect(index * 100 - (scroller?.scrollTop ?? 0), 100, 800);
      }
      return makeRect(0, 0, 800);
    },
  });
  return () => {
    Object.defineProperty(HTMLElement.prototype, 'getBoundingClientRect', {
      configurable: true,
      value: original,
    });
  };
}

function installToolGroupRowGeometry() {
  const makeRect = (top: number, height: number): DOMRect => ({
    top,
    bottom: top + height,
    left: 0,
    right: 800,
    width: 800,
    height,
    x: 0,
    y: top,
    toJSON: () => ({}),
  }) as DOMRect;
  const original = HTMLElement.prototype.getBoundingClientRect;
  Object.defineProperty(HTMLElement.prototype, 'getBoundingClientRect', {
    configurable: true,
    value(this: HTMLElement) {
      if (this.classList?.contains('overflow-auto')) {
        return makeRect(0, this.clientHeight);
      }
      const index = Number(this.dataset?.index);
      if (!Number.isNaN(index)) {
        const scroller = this.closest('.overflow-auto') as HTMLElement | null;
        const height = this.querySelector('.tool-group') ? 400 : 100;
        return makeRect(index * 100 - (scroller?.scrollTop ?? 0), height);
      }
      return makeRect(0, 0);
    },
  });
  return () => {
    Object.defineProperty(HTMLElement.prototype, 'getBoundingClientRect', {
      configurable: true,
      value: original,
    });
  };
}

const rowWindow = (indices: number[]) =>
  indices.map((index) => ({ index, start: index * 100, size: 100 }));

describe('session-switch scroll memory switch', () => {
  // Content is deliberately much taller than the mocked 400px viewport: the
  // remembered row must be plainly outside the follow-bottom threshold, so a
  // restore cannot be mistaken for "already at the bottom".
  const tallMessages = (prefix: string) => msgs(20, prefix);
  const tallWindow = rowWindow([0, 1, 2, 3, 4, 5]);
  const TALL_SIZE = 2000;
  const SHORT_SIZE = 300;

  it('opens a session without a saved position at the latest message, even when the switch is on', () => {
    const restoreGeometry = installRowGeometry();
    try {
      useAppSettingsStore.setState({ keepScrollOnSessionSwitch: true, loaded: true });
      useSessionStore.setState({
        currentSessionId: 'first-open-without-position',
        currentMessages: tallMessages('first-open'),
        historyLoading: false,
      });
      m.setTotalSize(TALL_SIZE);
      m.setVirtualItems(tallWindow);

      const { container } = render(<ChatMessages />);
      const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;

      expect(scrollEl.scrollTop).toBe(TALL_SIZE);
    } finally {
      restoreGeometry();
    }
  });

  it('keeps the reading position on switch-back while the switch is on', () => {
    const restoreGeometry = installRowGeometry();
    try {
      useAppSettingsStore.setState({ keepScrollOnSessionSwitch: true });
      const first = tallMessages('K1');
      useSessionStore.setState({ currentSessionId: 'k1', currentMessages: first });
      m.setTotalSize(TALL_SIZE);
      m.setVirtualItems(tallWindow);
      const { container } = render(<ChatMessages />);
      const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;

      // Read in the middle of session k1 → the component snapshots that row.
      userScroll(scrollEl, 200);
      expect(scrollEl.scrollTop).toBe(200);

      // Leaving for another session still shows that session's newest message.
      m.setTotalSize(SHORT_SIZE);
      m.setVirtualItems(rowWindow([0, 1, 2]));
      act(() => {
        useSessionStore.setState({ currentSessionId: 'k2', currentMessages: msgs(3, 'K2') });
      });
      expect(scrollEl.scrollTop).toBe(SHORT_SIZE);

      // Coming back restores the remembered row instead of jumping to the end.
      m.setTotalSize(TALL_SIZE);
      m.setVirtualItems(tallWindow);
      act(() => {
        useSessionStore.setState({ currentSessionId: 'k1', currentMessages: first });
      });
      expect(scrollEl.scrollTop).toBe(200);
    } finally {
      restoreGeometry();
    }
  });

  it('keeps separate saved anchors for each session', () => {
    const restoreGeometry = installRowGeometry();
    try {
      useAppSettingsStore.setState({ keepScrollOnSessionSwitch: true, loaded: true });
      const first = tallMessages('multi-A');
      const second = tallMessages('multi-B');
      useSessionStore.setState({ currentSessionId: 'multi-a', currentMessages: first });
      m.setTotalSize(TALL_SIZE);
      m.setVirtualItems(tallWindow);
      const { container } = render(<ChatMessages />);
      const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;

      userScroll(scrollEl, 200);
      m.setVirtualItems(tallWindow);
      act(() => {
        useSessionStore.setState({ currentSessionId: 'multi-b', currentMessages: second });
      });
      userScroll(scrollEl, 100);
      m.setVirtualItems(tallWindow);
      act(() => {
        useSessionStore.setState({ currentSessionId: 'multi-a', currentMessages: first });
      });
      expect(scrollEl.scrollTop).toBe(200);

      m.setVirtualItems(tallWindow);
      act(() => {
        useSessionStore.setState({ currentSessionId: 'multi-b', currentMessages: second });
      });
      expect(scrollEl.scrollTop).toBe(100);
    } finally {
      restoreGeometry();
    }
  });

  it('waits for settings hydration before deciding how a fast session round-trip positions', () => {
    const restoreGeometry = installRowGeometry();
    try {
      useAppSettingsStore.setState({ keepScrollOnSessionSwitch: true, loaded: false });
      const first = tallMessages('hydrate-A');
      useSessionStore.setState({ currentSessionId: 'hydrate-a', currentMessages: first });
      m.setTotalSize(TALL_SIZE);
      m.setVirtualItems(tallWindow);
      const { container } = render(<ChatMessages />);
      const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;
      userScroll(scrollEl, 200);

      m.setTotalSize(SHORT_SIZE);
      m.setVirtualItems(rowWindow([0, 1, 2]));
      act(() => {
        useSessionStore.setState({ currentSessionId: 'hydrate-b', currentMessages: msgs(3, 'hydrate-B') });
      });
      m.setTotalSize(TALL_SIZE);
      m.setVirtualItems(tallWindow);
      act(() => {
        useSessionStore.setState({ currentSessionId: 'hydrate-a', currentMessages: first });
      });

      act(() => {
        useAppSettingsStore.setState({ keepScrollOnSessionSwitch: true, loaded: true });
      });
      expect(scrollEl.scrollTop).toBe(200);
    } finally {
      restoreGeometry();
    }
  });

  it('defaults to off: switching back lands on the newest message', () => {
    const restoreGeometry = installRowGeometry();
    try {
      // Default value, set explicitly so the assertion cannot be masked.
      useAppSettingsStore.setState({ keepScrollOnSessionSwitch: false });
      const first = tallMessages('D1');
      useSessionStore.setState({ currentSessionId: 'd1', currentMessages: first });
      m.setTotalSize(TALL_SIZE);
      m.setVirtualItems(tallWindow);
      const { container } = render(<ChatMessages />);
      const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;

      userScroll(scrollEl, 200);

      m.setTotalSize(SHORT_SIZE);
      m.setVirtualItems(rowWindow([0, 1, 2]));
      act(() => {
        useSessionStore.setState({ currentSessionId: 'd2', currentMessages: msgs(3, 'D2') });
      });
      expect(scrollEl.scrollTop).toBe(SHORT_SIZE);

      m.setTotalSize(TALL_SIZE);
      m.setVirtualItems(tallWindow);
      act(() => {
        useSessionStore.setState({ currentSessionId: 'd1', currentMessages: first });
      });
      expect(scrollEl.scrollTop).toBe(TALL_SIZE);
    } finally {
      restoreGeometry();
    }
  });

  it('applies a toggle made while the session is open to the next switch, without a reload', () => {
    const restoreGeometry = installRowGeometry();
    try {
      const first = tallMessages('T1');
      useSessionStore.setState({ currentSessionId: 't1', currentMessages: first });
      m.setTotalSize(TALL_SIZE);
      m.setVirtualItems(tallWindow);
      const { container } = render(<ChatMessages />);
      const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;

      // Start with the switch on and build a snapshot for t1…
      useAppSettingsStore.setState({ keepScrollOnSessionSwitch: true });
      userScroll(scrollEl, 200);

      // …then turn it off; the very next switch must use the new value.
      act(() => {
        useAppSettingsStore.setState({ keepScrollOnSessionSwitch: false });
      });

      m.setTotalSize(TALL_SIZE);
      m.setVirtualItems(tallWindow);
      act(() => {
        useSessionStore.setState({ currentSessionId: 't2', currentMessages: msgs(3, 'T2') });
      });
      m.setTotalSize(TALL_SIZE);
      act(() => {
        useSessionStore.setState({ currentSessionId: 't1', currentMessages: first });
      });
      expect(scrollEl.scrollTop).toBe(TALL_SIZE);
    } finally {
      restoreGeometry();
    }
  });

  it.each([true, false])(
    'restores a route round-trip regardless of the session-switch switch (switch on = %s)',
    (enabled) => {
      const restoreGeometry = installRowGeometry();
      try {
        useAppSettingsStore.setState({ keepScrollOnSessionSwitch: enabled });
        const messages = tallMessages('R1');
        useSessionStore.setState({ currentSessionId: 'route1', currentMessages: messages });
        m.setTotalSize(TALL_SIZE);
        m.setVirtualItems(tallWindow);
        const first = render(<ChatMessages />);
        const scrollEl = first.container.querySelector('.overflow-auto') as HTMLElement;
        userScroll(scrollEl, 200);
        expect(scrollEl.scrollTop).toBe(200);

        // Leave the Chat route (Editor / Manage / …) and come back: the same
        // session with the same message objects, a freshly mounted component.
        first.unmount();
        m.setTotalSize(TALL_SIZE);
        m.setVirtualItems(tallWindow);
        const second = render(<ChatMessages />);
        const backEl = second.container.querySelector('.overflow-auto') as HTMLElement;

        // Restored to the remembered row, never dragged to the newest message.
        expect(backEl.scrollTop).toBe(200);
      } finally {
        restoreGeometry();
      }
    },
  );
});

// ── Measured row-height cache ──
// The virtualizer's item key and the cache key must be the same expression: the
// write side stores `measurementsCache[].key` (produced by `getItemKey`), so a
// bare `getDisplayItemKey` on the read side can never hit.
//
// The cache is only consulted while a restore is in flight: a remount without a
// session snapshot takes the "genuine session switch" path, which deletes the
// cached heights by design. Real layout always produces a snapshot (scroll
// events / the unmount safety net), so this test installs row geometry and
// scrolls first, like the route round-trip case.
describe('measured row height cache', () => {
  it('reuses the measured heights for a remount instead of falling back to the 100px estimate', () => {
    const restoreGeometry = installRowGeometry();
    try {
      const sessionId = 'heights-cache';
      // The same message objects across both mounts: the cache key contains the
      // display identity, which is per Message object.
      const messages = msgs(6);
      const rows = rowWindow([0, 1, 2, 3, 4, 5]);
      useSessionStore.setState({ currentSessionId: sessionId, currentMessages: messages });
      m.setTotalSize(2000);
      m.setVirtualItems(rows);
      // Deliberately far from the flat 100px estimate, so a miss is unmistakable.
      m.setMeasuredSizes([320, 140, 460, 90, 260, 180]);

      const first = render(<ChatMessages />);
      expect(m.state.options?.estimateSize?.(0)).toBe(100); // nothing cached yet
      const scrollEl = first.container.querySelector('.overflow-auto') as HTMLElement;
      userScroll(scrollEl, 200); // writes this session's scroll snapshot
      first.unmount(); // …and the measured heights for the next mount

      m.setTotalSize(2000);
      m.setVirtualItems(rows);
      render(<ChatMessages />);

      const estimateSize = m.state.options?.estimateSize;
      expect(estimateSize).toBeDefined();
      expect([0, 1, 2, 3, 4, 5].map((index) => estimateSize!(index)))
        .toEqual([320, 140, 460, 90, 260, 180]);
    } finally {
      restoreGeometry();
    }
  });
});

describe('measured row height attribution across a same-tick switch + unmount', () => {
  it('attributes the heights to the session whose rows were on screen', () => {
    const restoreGeometry = installRowGeometry();
    try {
      const aMessages = msgs(6, 'SAME-A');
      const rows = rowWindow([0, 1, 2, 3, 4, 5]);
      const sizes = [300, 120, 440, 90, 250, 170]; // far from the 100px estimate

      useSessionStore.setState({ currentSessionId: 'same-a', currentMessages: aMessages });
      m.setTotalSize(2000);
      m.setVirtualItems(rows);
      m.setMeasuredSizes(sizes);
      const view = render(<ChatMessages />);
      const scrollEl = view.container.querySelector('.overflow-auto') as HTMLElement;
      userScroll(scrollEl, 200); // session A keeps a scroll snapshot

      // Switch the session and unmount in one tick. React discards the pending
      // session update, so the rows on screen stay A's: A must own the heights.
      // This pins "attribute to the render that produced the rows" rather than
      // "read the session store when the cleanup finally runs".
      act(() => {
        useSessionStore.setState({ currentSessionId: 'same-b', currentMessages: msgs(6, 'SAME-B') });
        view.unmount();
      });

      // Session B never rendered those rows, so it must NOT inherit them: no
      // snapshot exists for it, and the session-change effect drops its cache.
      m.setTotalSize(2000);
      m.setVirtualItems(rows);
      m.setMeasuredSizes(sizes);
      render(<ChatMessages />);
      const bEstimate = m.state.options?.estimateSize;
      expect(bEstimate).toBeDefined();
      expect([0, 1, 2, 3, 4, 5].map((index) => bEstimate!(index))).toEqual([100, 100, 100, 100, 100, 100]);
      cleanup();

      // Session A adopts its snapshot on the next mount, and with it its heights.
      useSessionStore.setState({ currentSessionId: 'same-a', currentMessages: aMessages });
      m.setTotalSize(2000);
      m.setVirtualItems(rows);
      m.setMeasuredSizes(sizes);
      render(<ChatMessages />);
      const aEstimate = m.state.options?.estimateSize;
      expect(aEstimate).toBeDefined();
      expect([0, 1, 2, 3, 4, 5].map((index) => aEstimate!(index))).toEqual(sizes);
    } finally {
      restoreGeometry();
    }
  });
});

// ── Route-return restore when the anchor row is not in the render window ──
// The virtualizer only renders a window, so on a remount the remembered anchor
// row is often absent. The restore must resolve it by message identity (the
// authoritative key) and let the correction loop pin it, instead of jumping to
// a remembered content offset that may have been measured against other heights.
describe('route-return restore falls back to the anchor identity', () => {
  const TALL = 2000;
  const mountTall = (sessionId: string, messages: ReturnType<typeof msgs>) => {
    useSessionStore.setState({ currentSessionId: sessionId, currentMessages: messages });
    m.setTotalSize(TALL);
    m.setVirtualItems(rowWindow([0, 1, 2, 3, 4, 5]));
  };

  beforeEach(() => {
    m.state.scrollToIndexCalls = [];
    useSessionStore.setState({ hasMoreMessages: false, historyLoading: false, historyLoadEnd: 0 });
  });

  it('resolves the anchor by identity (not by content offset) when the row is outside the window', async () => {
    const restoreGeometry = installRowGeometry();
    try {
      const messages = msgs(6);
      mountTall('anchor-id', messages);
      const first = render(<ChatMessages />);
      const scrollEl = first.container.querySelector('.overflow-auto') as HTMLElement;
      userScroll(scrollEl, 200); // snapshot anchored on the row at the viewport top
      first.unmount();

      // Come back with a window that excludes the anchor row entirely.
      m.setTotalSize(TALL);
      m.setVirtualItems(rowWindow([0, 1]));
      m.state.scrollToIndexCalls = [];
      const second = render(<ChatMessages />);
      const backEl = second.container.querySelector('.overflow-auto') as HTMLElement;

      // The remembered content offset would have put scrollTop back at 200; the
      // identity path instead asks the virtualizer for that row's index.
      expect(m.state.scrollToIndexCalls.map((call) => call.index)).toContain(2);
      expect(backEl.scrollTop).toBe(0);
    } finally {
      restoreGeometry();
    }
  });

  it('keeps the content-offset fallback while the content still measures the same', () => {
    const restoreGeometry = installRowGeometry();
    try {
      // Same length and same first/last keys (so the fingerprint matches) but a
      // different middle row: the remembered identity is gone from the list.
      const original = msgs(6, 'MID');
      mountTall('anchor-mid', original);
      const first = render(<ChatMessages />);
      const scrollEl = first.container.querySelector('.overflow-auto') as HTMLElement;
      userScroll(scrollEl, 200);
      first.unmount();

      const swapped = [...original];
      swapped[2] = { role: 'assistant', content: 'MID-swapped-2' };
      useSessionStore.setState({ currentSessionId: 'anchor-mid', currentMessages: swapped });
      m.setTotalSize(TALL); // same height → the coordinates are still valid
      m.setVirtualItems(rowWindow([0, 1]));
      m.state.scrollToIndexCalls = [];
      const second = render(<ChatMessages />);
      const backEl = second.container.querySelector('.overflow-auto') as HTMLElement;

      expect(backEl.scrollTop).toBe(200);
    } finally {
      restoreGeometry();
    }
  });

  it('falls back to the remembered content offset when the anchor message is gone', () => {
    const restoreGeometry = installRowGeometry();
    try {
      const original = msgs(6, 'MID');
      mountTall('anchor-stale', original);
      const first = render(<ChatMessages />);
      const scrollEl = first.container.querySelector('.overflow-auto') as HTMLElement;
      userScroll(scrollEl, 200);
      first.unmount();

      const swapped = [...original];
      swapped[2] = { role: 'assistant', content: 'MID-swapped-2' };
      useSessionStore.setState({ currentSessionId: 'anchor-stale', currentMessages: swapped });
      // The anchor message is gone (its identity changed with the edit), so the
      // content offset is the only hint — and it must still be used, even after
      // the rows above re-measured: an approximate position beats staying at the
      // top of the history, which would lose the reader's place entirely.
      m.setTotalSize(900);
      m.setVirtualItems(rowWindow([0, 1]));
      m.state.scrollToIndexCalls = [];
      const second = render(<ChatMessages />);
      const backEl = second.container.querySelector('.overflow-auto') as HTMLElement;

      expect(backEl.scrollTop).toBe(200);
    } finally {
      restoreGeometry();
    }
  });

  it('keeps the correction loop alive while the anchor row stays unrendered', () => {
    vi.useFakeTimers();
    const restoreGeometry = installRowGeometry();
    try {
      const messages = msgs(6);
      mountTall('anchor-loop', messages);
      const first = render(<ChatMessages />);
      const scrollEl = first.container.querySelector('.overflow-auto') as HTMLElement;
      userScroll(scrollEl, 200);
      first.unmount();

      m.setTotalSize(TALL);
      m.setVirtualItems(rowWindow([0, 1]));
      m.state.scrollToIndexCalls = [];
      const second = render(<ChatMessages />);
      const backEl = second.container.querySelector('.overflow-auto') as HTMLElement;
      expect(backEl).toBeDefined();
      const afterMount = m.state.scrollToIndexCalls.length;

      // An unrendered anchor is unresolved, not stable: the loop must keep
      // re-centering instead of quitting after the quiet-frame window.
      vi.advanceTimersByTime(400);
      expect(m.state.scrollToIndexCalls.length).toBeGreaterThan(afterMount + 12);
      // …but it never spins forever.
      vi.advanceTimersByTime(3000);
      expect(m.state.scrollToIndexCalls.length).toBeLessThan(100);
    } finally {
      restoreGeometry();
      vi.useRealTimers();
    }
  });
});

// ── Snapshot ownership across a session switch ──
// Locks the *intended* behaviour: after switching away and back, session A's own
// snapshot still restores the reader's row. NOTE: this does not discriminate the
// cleanup-sid bug on its own — with the buggy closure id the polluted snapshot's
// content offset happens to equal the correct scrollTop in this fixture (both
// sides give 200), so it passes either way. The bug was confirmed in a real
// browser instead, by instrumenting the snapshot writer: the buggy build emitted
// one entry carrying the *other* session's identity under this
// session's id, and the fixed build emitted none (that check used a temporary
// debug hook that the target branch has since deleted).
describe('scroll snapshot ownership across a session switch', () => {
  it("restores session A's own remembered row after switching away and back", () => {
    const restoreGeometry = installRowGeometry();
    try {
      const aMessages = msgs(6, 'OWN-A');
      const bMessages = msgs(3, 'OWN-B');
      const tallRows = rowWindow([0, 1, 2, 3, 4, 5]);
      useAppSettingsStore.setState({ keepScrollOnSessionSwitch: true });

      useSessionStore.setState({ currentSessionId: 'own-a', currentMessages: aMessages });
      m.setTotalSize(2000);
      m.setVirtualItems(tallRows);
      const { container } = render(<ChatMessages />);
      const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;
      userScroll(scrollEl, 200); // session A's snapshot anchors its top row
      expect(scrollEl.scrollTop).toBe(200);

      // Leave A for B *while mounted*: the A→B cleanup is where the old code
      // wrote A's snapshot from B's DOM.
      act(() => {
        m.setTotalSize(300);
        m.setVirtualItems(rowWindow([0, 1, 2]));
        useSessionStore.setState({ currentSessionId: 'own-b', currentMessages: bMessages });
      });

      // Back to A: only A's own snapshot can put the reader back at 200.
      act(() => {
        m.setTotalSize(2000);
        m.setVirtualItems(tallRows);
        useSessionStore.setState({ currentSessionId: 'own-a', currentMessages: aMessages });
      });
      expect(scrollEl.scrollTop).toBe(200);
    } finally {
      restoreGeometry();
    }
  });
});

describe('non-body disclosure and virtual measurements across a session switch', () => {
  it('drops B\'s cached expanded height when restoring its saved snapshot after idle', () => {
    const restoreGeometry = installRowGeometry();
    try {
    mockClientHeight = 100;
    m.state.dynamicMeasurements = true;
    useAppSettingsStore.setState({ mergeConsecutiveNonBodyBlocks: true });
    useAppSettingsStore.setState({ keepScrollOnSessionSwitch: true });
    const bMessages = [
      { role: 'user' as const, content: 'B before' },
      ...Array.from({ length: 39 }, (_, index) => ({
        role: index % 3 === 0 ? 'tool' as const : 'thinking' as const,
        content: `stream-${index}`,
        blockId: `switch-b-${index}`,
      })),
      { role: 'assistant' as const, content: 'B after' },
    ];
    m.setVirtualItems(rowWindow([0, 1, 2]));
    useSessionStore.setState({ currentSessionId: 'switch-b', currentMessages: bMessages });
    const firstVisit = render(<ChatMessages />);

    // Record the actual prior-visit expanded height under B's virtual item key.
    fireEvent.click(screen.getByRole('button', { name: /39 non-body blocks/ }));
    act(() => m.measureMountedRows());
    expect(m.getTotalSize()).toBe(480); // 80 + 320 + 80
    const staleExpandedSize = m.state.measuredByKey.get(String(m.state.options?.getItemKey?.(1)));
    expect(staleExpandedSize).toBe(320);
    const bScroller = firstVisit.container.querySelector('.overflow-auto') as HTMLElement;
    userScroll(bScroller, 100); // persist B's stable message anchor and offset

    // A is active while B's history/disclosures remain untouched for a while.
    act(() => {
      m.setVirtualItems(rowWindow([0, 1]));
      useSessionStore.setState({ currentSessionId: 'switch-a', currentMessages: msgs(2, 'A') });
    });
    // B's history grows while away, but the saved anchor identity remains in
    // the list and must stay the authority for restoring the reading position.
    const updatedBMessages = [...bMessages, { role: 'assistant' as const, content: 'B arrived while away' }];
    act(() => {
      m.setVirtualItems(rowWindow([0, 1, 2, 3]));
      useSessionStore.setState({ currentSessionId: 'switch-b', currentMessages: updatedBMessages });
    });

    expect(screen.getByRole('button', { name: /39 non-body blocks/ }).getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('non-body-group-window')).toBeNull();
    // A saved anchor keeps this session on the restore branch. Its stale
    // expanded estimate must still be replaced with the folded DOM measurement.
    expect(m.state.measuredByKey.get(String(m.state.options?.getItemKey?.(1)))).toBe(48);
    expect([...m.state.measuredByKey]
      .filter(([key]) => key.startsWith('switch-b:'))
      .map(([, size]) => size)).toEqual([80, 48, 80, 80]);
    expect(m.getTotalSize()).toBe(288);
    const scroller = firstVisit.container.querySelector('.overflow-auto') as HTMLElement;
    expect(scroller.scrollTop).toBe(100); // saved message anchor survives history growth
    expect(scroller.scrollHeight).toBe(288); // folded rows plus one new history row
    expect(scroller.scrollHeight - scroller.clientHeight).toBe(188);

    // The real scroll range reaches both ends and contains no extra 20rem spacer.
    userScroll(scroller, scroller.scrollHeight - scroller.clientHeight);
    expect(scroller.scrollTop).toBe(188);
    userScroll(scroller, 0);
    expect(scroller.scrollTop).toBe(0);

    // A manual expand remains available and uses the intended 20rem window.
    fireEvent.click(screen.getByRole('button', { name: /39 non-body blocks/ }));
    expect(screen.getByRole('button', { name: /39 non-body blocks/ }).getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('non-body-group-window').className).toContain('max-h-[20rem]');
    act(() => m.measureMountedRows());
    expect(m.state.measuredByKey.get(String(m.state.options?.getItemKey?.(1)))).toBe(320);
    userScroll(scroller, 100);
    firstVisit.unmount(); // simulate leaving the route with the group expanded

    m.setVirtualItems(rowWindow([0, 1, 2, 3]));
    const routeReturn = render(<ChatMessages />);
    expect(screen.getByRole('button', { name: /39 non-body blocks/ }).getAttribute('aria-expanded')).toBe('false');
    expect(m.state.measuredByKey.get(String(m.state.options?.getItemKey?.(1)))).toBe(48);
    const routeScroller = routeReturn.container.querySelector('.overflow-auto') as HTMLElement;
    expect(routeScroller.scrollTop).toBe(100);
    expect(routeScroller.scrollHeight).toBe(288);
    } finally {
      restoreGeometry();
    }
  });
});

describe('non-body child virtualization and top-level group counts', () => {
  it('counts exposed groups at the top level and virtualizes merged child runs inside the outer row', () => {
    const messages: Message[] = [
      { role: 'tool', content: 'Bash({})', blockId: 'count-tool-1' },
      { role: 'tool', content: 'Read({})', blockId: 'count-tool-2' },
      { role: 'thinking', content: 'plan one', blockId: 'count-thinking-1' },
      { role: 'thinking', content: 'plan two', blockId: 'count-thinking-2' },
      { role: 'user', content: 'body message', blockId: 'count-user' },
      { role: 'assistant', content: 'body reply', blockId: 'count-assistant' },
    ];
    useSessionStore.setState({ currentSessionId: 'display-group-counts', currentMessages: messages });
    m.setTotalSize(400);
    m.setVirtualItems(rowWindow([0, 1, 2, 3]));
    const { container } = render(<ChatMessages />);

    // With merge disabled, Tool and Thinking stay direct top-level groups.
    // Each existing body row also stays one direct display item.
    expect(m.state.options?.count).toBe(4);
    expect(m.state.nestedOptions).toBeNull();
    expect(container.querySelectorAll('.tool-group, .thinking')).toHaveLength(2);

    act(() => useAppSettingsStore.setState({ mergeConsecutiveNonBodyBlocks: true }));
    expect(m.state.options?.count).toBe(3); // one non-body row plus two body rows
    expect(container.querySelectorAll('.non-body-group')).toHaveLength(1);
    expect(container.querySelectorAll('.tool-group, .thinking')).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: /4 non-body blocks/ }));
    expect(m.state.nestedOptions?.count).toBe(2);
    expect(container.querySelector('[data-testid="non-body-group-window"]')?.getAttribute('data-group-count'))
      .toBe('2');
    expect(container.querySelectorAll('[data-child-group]')).toHaveLength(2);
  });

  it('remeasures the parent row when the nested disclosure opens and closes', () => {
    mockClientHeight = 100;
    m.state.dynamicMeasurements = true;
    useAppSettingsStore.setState({ mergeConsecutiveNonBodyBlocks: true });
    const messages: Message[] = Array.from({ length: 24 }, (_, index) => ({
      role: index % 2 === 0 ? 'thinking' : 'tool',
      content: `child ${index}`,
      blockId: `measure-child-${index}`,
    }));
    useSessionStore.setState({ currentSessionId: 'nested-parent-measure', currentMessages: messages });
    m.setVirtualItems([{ index: 0, start: 0, size: 48 }]);
    const { container } = render(<ChatMessages />);
    const scrollElement = container.querySelector('.overflow-auto') as HTMLElement;
    const parentKey = String(m.state.options?.getItemKey?.(0));

    act(() => {
      m.measureMountedRows();
      m.state.rerender?.();
    });
    expect(m.state.measuredByKey.get(parentKey)).toBe(48);
    expect(Math.max(0, scrollElement.scrollHeight - scrollElement.clientHeight)).toBe(0);

    fireEvent.click(screen.getByRole('button', { name: /24 non-body blocks/ }));
    act(() => {
      m.measureMountedRows();
      m.state.rerender?.();
    });
    expect(m.state.measuredByKey.get(parentKey)).toBe(320);
    expect(scrollElement.scrollHeight - scrollElement.clientHeight).toBe(220);

    fireEvent.click(screen.getByRole('button', { name: /24 non-body blocks/ }));
    act(() => {
      m.measureMountedRows();
      m.state.rerender?.();
    });
    expect(m.state.measuredByKey.get(parentKey)).toBe(48);
    expect(Math.max(0, scrollElement.scrollHeight - scrollElement.clientHeight)).toBe(0);
  });
});

// ── Snapshot write retry ──
// A snapshot write can find no anchor row on screen (a long jump lands before
// React has rendered the new window). Skipping the write that way would lose the
// reader's place entirely, so it retries exactly once on the next frame — and
// only that failing path pays for the extra frame.
//
// Observed purely through the product: whatever the retry writes is what a later
// mount restores. No debug hook is involved.
describe('scroll snapshot write retry', () => {
  it('retries once on the next frame when no anchor row is on screen', () => {
    vi.useFakeTimers();
    const restoreGeometry = installRowGeometry();
    const styleBefore = useAppSettingsStore.getState().chatViewStyle;
    try {
      const messages = msgs(6);
      useSessionStore.setState({
        currentSessionId: 'retry-a',
        currentMessages: messages,
        hasMoreMessages: false,
        historyLoading: false,
      });
      m.setTotalSize(2000);
      m.setVirtualItems([]); // nothing rendered → no row can anchor the snapshot
      const view = render(<ChatMessages />);
      const scrollEl = view.container.querySelector('.overflow-auto') as HTMLElement;

      // The write runs here, finds no anchor row, and queues exactly one retry.
      userScroll(scrollEl, 100);

      // The render window catches up before the retry frame fires.
      act(() => {
        m.setVirtualItems(rowWindow([0, 1, 2, 3, 4, 5]));
        useAppSettingsStore.setState({ chatViewStyle: styleBefore === 'tui' ? 'bubble' : 'tui' }); // force a real commit
      });
      act(() => {
        vi.advanceTimersByTime(32); // the rAF stub is setTimeout(0)
      });

      // Coming back must land on the row the retry managed to remember: with this
      // geometry row 1 sat at the container top (scrollTop 100) when it wrote.
      view.unmount();
      m.setTotalSize(2000);
      m.setVirtualItems(rowWindow([0, 1, 2, 3, 4, 5]));
      const second = render(<ChatMessages />);
      const backEl = second.container.querySelector('.overflow-auto') as HTMLElement;
      expect(backEl.scrollTop).toBe(100);
    } finally {
      act(() => {
        useAppSettingsStore.setState({ chatViewStyle: styleBefore });
      });
      restoreGeometry();
      vi.useRealTimers();
    }
  });
});


describe('canonical viewport range for folded groups', () => {
  it('uses durable folded-group endpoints and rejects another Session identity', () => {
    const restore = installRowGeometry();
    try {
      const messages: Message[] = Array.from({ length: 100 }, (_, i) => ({ role: 'thinking', content: `thought ${i}`, messageId: `fold-epoch-${1000 + i}` }));
      messages.forEach((message, i) => markDurableRow(message, 1000 + i));
      useSessionStore.setState({ currentSessionId: 'fold', currentMessages: messages,
        sessionTranscripts: { fold: { window: { rows: new Map(messages.map((message, i) => [1000 + i, message])), start: 1000, end: 1100, total: 1100, epoch: 'fold-epoch', revision: 1 }, runtime: [], anchorOffset: 1100, serverEpoch: null } } });
      m.setTotalSize(100); m.setVirtualItems(rowWindow([0]));
      const ref = createRef<ChatMessagesHandle>();
      const { container } = render(<ChatMessages ref={ref} />);
      const scroller = container.querySelector('.overflow-auto') as HTMLElement;
      scroller.scrollTop = 0;
      expect(ref.current?.getViewportHistoryRange?.()).toEqual({ start: 1000, end: 1099 });
      expect(container.querySelector('[aria-expanded="true"]')).toBeNull();
      // Simulate a store switch before React commits the new DOM.
      useSessionStore.setState({ currentSessionId: 'other' });
      expect(ref.current?.getViewportHistoryRange?.()).toBeNull();
    } finally { restore(); }
  });
});

// Mounts the single global dispatcher next to the real chat list, so these
// cases exercise the same keydown path the app shell installs (no ad hoc
// listener and no second scrolling algorithm).
function ShortcutHarness() {
  useGlobalShortcuts(() => {});
  return null;
}

describe('chat scroll-to-bottom shortcut', () => {
  it('reuses the button recovery for the mounted Session and resumes follow-bottom', () => {
    useSessionStore.setState({
      currentSessionId: 's1',
      sessions: [{ id: 's1', name: 's1' }] as never,
      currentMessages: msgs(4),
    });
    m.setTotalSize(2000);
    const { container } = render(<><ShortcutHarness /><ChatMessages /></>);
    const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;
    expect(scrollEl.scrollTop).toBe(2000);

    userScroll(scrollEl, 700);
    expect(container.querySelector('[title="Scroll to bottom"]')).not.toBeNull();
    expect(hasChatScrollToBottomHandler('s1')).toBe(true);

    expect(fireEvent.keyDown(document, { key: 'End', code: 'End', ctrlKey: true })).toBe(false);
    expect(scrollEl.scrollTop).toBe(2000);
    expect(container.querySelector('[title="Scroll to bottom"]')).toBeNull();

    // The explicit recovery re-arms follow mode: a streamed tail and the
    // virtualizer's taller measurement both land at the real end.
    m.setTotalSize(2400);
    act(() => {
      useSessionStore.setState({ currentMessages: [...msgs(4), ...msgs(1, 'new')] });
    });
    expect(scrollEl.scrollTop).toBe(2400);
  });

  it('does not touch the container when the list is already at the bottom', () => {
    useSessionStore.setState({
      currentSessionId: 's1',
      sessions: [{ id: 's1', name: 's1' }] as never,
      currentMessages: msgs(4),
    });
    m.setTotalSize(2000);
    const { container } = render(<><ShortcutHarness /><ChatMessages /></>);
    const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;

    // 2000px of content in a 400px viewport: 1600 is the true bottom.
    userScroll(scrollEl, 1600);
    expect(container.querySelector('[title="Scroll to bottom"]')).toBeNull();

    // scrollToBottom() would write 2000 here, so an unchanged 1600 proves the
    // already-at-bottom branch made no correction.
    expect(fireEvent.keyDown(document, { key: 'End', code: 'End', ctrlKey: true })).toBe(false);
    expect(scrollEl.scrollTop).toBe(1600);
  });

  it('refuses a previous Session and unregisters when the list unmounts', () => {
    useSessionStore.setState({
      currentSessionId: 's1',
      sessions: [{ id: 's1', name: 's1' }, { id: 's2', name: 's2' }] as never,
      currentMessages: msgs(4),
    });
    m.setTotalSize(2000);
    const view = render(<><ShortcutHarness /><ChatMessages /></>);
    const scrollEl = view.container.querySelector('.overflow-auto') as HTMLElement;
    userScroll(scrollEl, 600);
    expect(hasChatScrollToBottomHandler('s1')).toBe(true);

    // The same container now renders Session B. A request that still names A
    // must neither reach B's list nor leave the list where A left it.
    m.setTotalSize(900);
    act(() => {
      useSessionStore.setState({ currentSessionId: 's2', currentMessages: msgs(3, 'b') });
    });
    userScroll(scrollEl, 100);
    const before = scrollEl.scrollTop;
    expect(hasChatScrollToBottomHandler('s1')).toBe(false);
    expect(requestChatScrollToBottom('s1')).toBe(false);
    expect(scrollEl.scrollTop).toBe(before);
    expect(hasChatScrollToBottomHandler('s2')).toBe(true);

    view.unmount();
    expect(hasChatScrollToBottomHandler('s2')).toBe(false);
  });

  it('leaves the chord native for editable targets and for an empty chat', () => {
    useSessionStore.setState({
      currentSessionId: 's1',
      sessions: [{ id: 's1', name: 's1' }] as never,
      currentMessages: msgs(4),
    });
    m.setTotalSize(2000);
    const { container } = render(<><ShortcutHarness /><ChatMessages /></>);
    const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;
    userScroll(scrollEl, 700);

    const textarea = document.createElement('textarea');
    document.body.append(textarea);
    expect(fireEvent.keyDown(textarea, { key: 'End', code: 'End', ctrlKey: true })).toBe(true);
    expect(scrollEl.scrollTop).toBe(700);
    textarea.remove();

    // An empty chat renders no list: nothing registers, so the key stays free.
    cleanup();
    useSessionStore.setState({ currentSessionId: 'empty', currentMessages: [] });
    render(<><ShortcutHarness /><ChatMessages /></>);
    expect(hasChatScrollToBottomHandler('empty')).toBe(false);
    expect(fireEvent.keyDown(document, { key: 'End', code: 'End', ctrlKey: true })).toBe(true);
  });
});
