import { isLocalSessionIdentity, markSessionRemovedDuringCreation } from '@/stores/sessionCreation';
import { useEffect } from 'react';
import { lockerRequest } from '@/views/lockerModel';
import { wsClient } from '@/services/ws';
import { isMockMode } from '@/demo/mockBackend';
import { useSessionStore, workerResultMarkerId, markCompletedLiveRows, type LiveStreamMeta } from '@/stores/sessionStore';
import { useWorkerStore } from '@/stores/workerStore';
import { useUIStore } from '@/stores/uiStore';
import { useQueueStore } from '@/stores/queueStore';
import { useBookmarkStore } from '@/stores/bookmarkStore';
import { useAppSettingsStore } from '@/stores/appSettingsStore';
import { useWorkspaceStore } from '@/stores/workspaceStore';
import { useJobStore } from '@/stores/jobStore';
import {
  useAdapterStore,
} from '@/stores/adapterStore';
import type { StreamEvent, WorkerEvent, Message, UserInputQuestion } from '@/types';
import type { Job } from '@/types/jobs';
import { inheritMessageIdentity, rememberMessageIdentity } from '@/utils/messageIdentity';
import { openSessionFromNotification } from '@/utils/session-deeplink';

function clearInteractiveRequests(sessionId?: string): void {
  if (!sessionId) return;
  const ui = useUIStore.getState();
  ui.clearApprovalRequests(sessionId);
  ui.clearUserInputRequests(sessionId);
  ui.clearElicitationRequests(sessionId);
  ui.clearTerminalInteractions(sessionId);
}

function terminalResultStatus(event: Pick<StreamEvent, 'status' | 'cancelled'>): string {
  return event.status === 'error'
    ? 'error'
    : event.status === 'cancelled' || event.cancelled
      ? 'cancelled'
      : 'done';
}

function appendTerminalResultMarker(
  sessionId: string,
  event: StreamEvent,
  deferUntilCoverage = false,
): void {
  if (event.historyTerminalId) return;
  const status = terminalResultStatus(event);
  const markerId = workerResultMarkerId(sessionId, event);
  const marker: Message = {
    role: 'system',
    content: `[${status.toUpperCase()}] Task completed`,
    ...(markerId ? { nativeItemId: markerId } : {}),
  };
  const coverage = event.terminalCoverage ?? {
    ...(typeof event.historyEpoch === 'string' ? { historyEpoch: event.historyEpoch } : {}),
    ...(typeof event.historyRevision === 'number'
      ? { historyRevision: event.historyRevision }
      : {}),
  };
  useSessionStore.getState().appendWorkerResultMarker(sessionId, marker, {
    serverEpoch: event.serverEpoch || event.eventEpoch,
    workerId: event.workerId,
    generation: event.generation,
    taskSeq: typeof event.taskSeq === 'number' ? event.taskSeq : undefined,
    executionSeq: typeof event.executionSeq === 'number' ? event.executionSeq : undefined,
    taskId: typeof event.taskId === 'string' ? event.taskId : undefined,
    terminalKey: event.terminalKey,
    resultCursor: event.resultCursor,
  }, coverage, deferUntilCoverage);
}

function showCodexWarningToast(): boolean {
  return useAppSettingsStore.getState().notifications.codexWarningToast;
}

const queueRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>();
function refreshAgentQueue(sessionId?: string): void {
  if (!sessionId || queueRefreshTimers.has(sessionId)) return;
  // Coalesce queue.item_* + worker.status bursts into one authoritative GET;
  // the queue store also suppresses overlapping requests across callers.
  queueRefreshTimers.set(sessionId, setTimeout(() => {
    queueRefreshTimers.delete(sessionId);
    void useQueueStore.getState().loadAgentQueue(sessionId);
  }, 0));
}

/**
 * Connects to WebSocket and routes events to Zustand stores.
 * Uses store.getState() for callbacks so React components re-render
 * when subscribed state changes.
 */
export function useWebSocket() {
  useEffect(() => {
    // Mock/no-backend demo (?mock=1): no WS connection. The initial list is
    // served by the intercepted fetch in mockBackend.
    if (isMockMode()) {
      useSessionStore.getState().loadSessions();
      return;
    }

    // The first physical open follows the initial HTTP reads below. The
    // resync snapshot still performs a fresh authoritative read, so repeating
    // the same two requests immediately on that first open adds only startup
    // contention. An already-open singleton or any later reconnect keeps the
    // normal open refresh.
    let initialConnectionPending = !wsClient.isOpen;
    wsClient.connect();

    // 初始加载兜底：StrictMode dev 下 effect 会 setup→cleanup→setup 重跑，
    // open 处理器被注销后再注册，而 wsClient.connect() 幂等（首个 setup 已
    // 发起连接，重跑时不再触发新 open）——这里显式刷新一次，保证会话列表
    // 始终加载，且 WS 在重挂载前已连接时（HMR/切路由回来）也能拿到最新数据。
    useSessionStore.getState().loadSessions();
    useWorkerStore.getState().refresh();

    // Capture every unsubscribe so remounts don't accumulate duplicate
    // handlers on the singleton wsClient.
    const unsubscribers: Array<() => void> = [];

    // Lead on the next event-loop turn, then bound follow-up request starts.
    // Bounded coalescing, not trailing debounce: sustained traffic cannot
    // postpone the first authoritative read forever. At most one read runs;
    // traffic during it queues one subsequent read.
    let active = true;
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    let refreshInFlight = false;
    let refreshPending = false;
    let nextRefreshAt = 0;
    function scheduleRefreshSessions(): void {
      refreshPending = true;
      if (!active || refreshTimer || refreshInFlight) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        refreshPending = false;
        refreshInFlight = true;
        nextRefreshAt = Date.now() + 300;
        void useSessionStore.getState().loadSessions().finally(() => {
          refreshInFlight = false;
          if (active && refreshPending) scheduleRefreshSessions();
        });
      }, Math.max(0, nextRefreshAt - Date.now()));
    }

    let historyTimer: ReturnType<typeof setTimeout> | null = null;
    let historyInFlight = false;
    let historyPending = false;
    let historyTarget: string | null = null;
    let nextHistoryAt = 0;
    function scheduleSelectedHistory(): void {
      historyPending = true;
      historyTarget = useSessionStore.getState().currentSessionId;
      if (!active || historyTimer || historyInFlight) return;
      historyTimer = setTimeout(() => {
        historyTimer = null;
        historyPending = false;
        if (!historyTarget || historyTarget !== useSessionStore.getState().currentSessionId) return;
        historyInFlight = true;
        nextHistoryAt = Date.now() + 100;
        void useSessionStore.getState().refreshCurrentSessionHistory().finally(() => {
          historyInFlight = false;
          if (active && historyPending) scheduleSelectedHistory();
        });
      }, Math.max(0, nextHistoryAt - Date.now()));
    }

    // Completed Worker frames carry the authoritative Session summary at the
    // same server-side history boundary as the frame.  Ingest it for every
    // Session, including background/unselected ones; projecting the frame only
    // into currentMessages leaves sidebar cards and history cursors stale until
    // a later page visit or list refresh.
    const ingestLiveSessionSummary = (e: StreamEvent): void => {
      if (e.sessionId && e.session) {
        useSessionStore.getState().updateSession(e.sessionId, { ...e.session }, true);
      }
    };

    let lastInteractiveSyncGeneration: number | null = null;
    const syncInteractiveRequests = (): void => {
      // The backend keeps a worker-local snapshot of native prompts while the
      // JSON-RPC request is still open. Ask for it after every connection so a
      // browser refresh/reconnect does not strand the user at a hidden prompt.
      const generation = wsClient.getConnectionGeneration();
      if (generation > 0 && generation === lastInteractiveSyncGeneration) return;
      if (wsClient.sendInteractiveSync() && generation > 0) {
        lastInteractiveSyncGeneration = generation;
      }
    };

    const syncAuthoritativeSnapshot = (recovery = false): void => {
      const state = useSessionStore.getState();
      const sessionIds = [...new Set([
        ...(state.currentSessionId ? [state.currentSessionId] : []),
        ...Object.keys(state.liveStreamBuffers),
      ])].filter(id => !isLocalSessionIdentity(id));
      const cursor = typeof wsClient.getEventCursor === 'function'
        ? wsClient.getEventCursor()
        : { eventEpoch: null, eventSeq: 0 };
      wsClient.sendAuthoritativeResync({
        type: 'resync',
        ...(sessionIds.length ? { sessionIds } : {}),
        includeAllSessions: true,
        includeIdentity: true,
        includeLiveOutput: true,
        ...(cursor.eventEpoch ? { eventEpoch: cursor.eventEpoch } : {}),
        eventSeq: cursor.eventSeq,
      }, recovery ? 'recovery' : 'initial');
    };

    const refreshAuthoritativeState = (historyInSnapshot = false): void => {
      // HTTP convergence is deliberately separate from the native-interaction
      // handshake.  resync_required may need a new snapshot on this socket,
      // but must not turn every refresh/snapshot callback into another replay.
      const sessionId = useSessionStore.getState().currentSessionId;
      void useSessionStore.getState().loadSessions();
      void useWorkerStore.getState().refresh();
      if (sessionId) {
        if (!historyInSnapshot) void useSessionStore.getState().refreshCurrentSessionHistory();
        void useQueueStore.getState().loadAgentQueue(sessionId);
        void useWorkerStore.getState().refreshDelayedRestart(sessionId).catch(() => {});
      }
    };

    // Open handler — refresh sessions and restore live native prompts on connect
    unsubscribers.push(wsClient.on('open', () => {
      if (initialConnectionPending) {
        initialConnectionPending = false;
      } else {
        useSessionStore.getState().loadSessions();
        useWorkerStore.getState().refresh();
      }
      useAdapterStore.getState().loadAdapterList();
      useAdapterStore.getState().loadConfig('cbc');
      // Hydrate the unified job store on every open (initial connect and
      // reconnect): the Jobs page and the nav running-count badge share this
      // one list, so it must be correct on every route without its own fetch.
      void useJobStore.getState().loadJobs();
      // An open event is the completion point for a focus-triggered stale
      // reconnect. The snapshot callback finalizes buffered tasks before
      // refreshing history, so a missed terminal cannot leave a partial echo.
      const sessionId = useSessionStore.getState().currentSessionId;
      if (sessionId) {
        void useQueueStore.getState().loadAgentQueue(sessionId);
        void useWorkerStore.getState().refreshDelayedRestart(sessionId).catch(() => {});
      }
      syncAuthoritativeSnapshot();
      syncInteractiveRequests();
    }));
    // If the singleton was already open before this hook mounted (HMR/route
    // remount), no new `open` event will arrive; sync explicitly as well.
    if (wsClient.isOpen) {
      syncAuthoritativeSnapshot();
      syncInteractiveRequests();
    }

    // A bounded sender can explicitly evict this dashboard when it cannot
    // preserve the live stream.  The event is not replay: converge from the
    // authoritative HTTP snapshots, then let the socket reconnect normally.
    unsubscribers.push(wsClient.on('resync_required', () => {
      // If the server did not close the socket (for example, the client
      // detected a live event cursor gap), request a fresh boundary on the
      // same connection.  A close-triggered resync simply returns false and
      // the normal open/reconnect path repeats this handshake.
      syncAuthoritativeSnapshot(true);
    }));
    unsubscribers.push(wsClient.on('server_epoch_changed', (e: StreamEvent) => {
      useSessionStore.getState().acceptServerEpoch(e.serverEpoch || e.eventEpoch);
      useWorkerStore.getState().acceptServerEpoch(e.serverEpoch || e.eventEpoch);
    }));
    unsubscribers.push(wsClient.on('resync.snapshot', (e: StreamEvent) => {
      useSessionStore.getState().acceptServerEpoch(e.serverEpoch || e.eventEpoch);
      useWorkerStore.getState().acceptServerEpoch(e.serverEpoch || e.eventEpoch);
      // A task may have completed while the physical socket was absent. The
      // snapshot's lastResult is the durable terminal boundary, even when no
      // worker.result frame can be replayed. Finalize its buffered partial
      // answer before any history merge, otherwise the id-less canonical final
      // and the old partial are rendered as two separate assistant messages.
      for (const [sessionId, detail] of Object.entries(e.details ?? {})) {
        const last = detail.lastResult as Record<string, unknown> | null | undefined;
        if (!last) continue;
        const buffer = useSessionStore.getState().liveStreamBuffers[sessionId];
        const terminalEvent: StreamEvent = {
          type: 'worker.result',
          sessionId,
          result: typeof last.result === 'string' ? last.result : '',
          status: typeof last.status === 'string' ? last.status : 'done',
          historyEpoch: typeof last.historyEpoch === 'string' ? last.historyEpoch : undefined,
          historyRevision: typeof last.historyRevision === 'number' ? last.historyRevision : undefined,
          terminalCoverage: {
            ...(typeof last.historyEpoch === 'string' ? { historyEpoch: last.historyEpoch } : {}),
            ...(typeof last.historyRevision === 'number'
              ? { historyRevision: last.historyRevision }
              : {}),
          },
          terminalKey: typeof last.terminalKey === 'string' ? last.terminalKey : undefined,
          historyTerminalId: typeof last.historyTerminalId === 'string' ? last.historyTerminalId : undefined,
          resultCursor: typeof last.resultCursor === 'number' ? last.resultCursor : undefined,
          taskSeq: typeof last.taskSeq === 'number' ? last.taskSeq : undefined,
          executionSeq: typeof last.executionSeq === 'number' ? last.executionSeq : undefined,
          taskId: typeof last.taskId === 'string' ? last.taskId : undefined,
          workerId: typeof last.workerId === 'string' ? last.workerId : undefined,
          generation: typeof last.generation === 'number' ? last.generation : undefined,
        };
        const lastTaskId = typeof last.taskId === 'string' ? last.taskId : undefined;
        const matchingBuffer = Boolean(buffer
          && (terminalEvent.executionSeq !== undefined
            ? buffer.executionSeq === terminalEvent.executionSeq
            : terminalEvent.taskSeq !== undefined
            ? buffer.taskSeq === terminalEvent.taskSeq
              && !(lastTaskId && buffer.taskId && lastTaskId !== buffer.taskId)
            : lastTaskId && buffer.taskId === lastTaskId)
          && (terminalEvent.generation === undefined || buffer.generation === undefined
            || terminalEvent.generation === buffer.generation));
        if (matchingBuffer && buffer) {
          const reconciled = useSessionStore.getState().reconcileWorkerResult(sessionId, terminalEvent, {
            serverEpoch: e.serverEpoch || e.eventEpoch,
            workerId: terminalEvent.workerId ?? buffer.workerId,
            generation: terminalEvent.generation ?? buffer.generation,
            taskSeq: terminalEvent.taskSeq,
            executionSeq: terminalEvent.executionSeq,
            taskId: lastTaskId,
            terminalKey: terminalEvent.terminalKey,
            resultCursor: terminalEvent.resultCursor,
          });
          if (reconciled) appendTerminalResultMarker(sessionId, terminalEvent);
          else appendTerminalResultMarker(sessionId, terminalEvent, true);
        } else {
          // The snapshot may describe an earlier completed task while a newer
          // task is already streaming, or a seq-less report. Keep the marker
          // hidden until its durable boundary arrives; never attach it to the
          // current buffer just because it is the last visible row.
          appendTerminalResultMarker(sessionId, terminalEvent, true);
        }
      }
      // A snapshot already carries authoritative status and bounded history.
      // Consume it now; slow follow-up GETs must not gate recovery of the UI.
      const snapshotSessions = new Map((e.sessions ?? []).map(session => [session.id, session]));
      useSessionStore.getState().applySessionSnapshots(e.sessions ?? []);
      for (const worker of e.workers ?? []) {
        if (typeof worker.sessionId !== 'string' || typeof worker.status !== 'string') continue;
        handleWorkerUpdate({ type: 'worker.status', sessionId: worker.sessionId,
          workerId: typeof worker.workerId === 'string' ? worker.workerId : undefined,
          generation: typeof worker.generation === 'number' ? worker.generation : undefined,
          taskSeq: typeof worker.taskSeq === 'number' ? worker.taskSeq : undefined,
          executionSeq: typeof worker.executionSeq === 'number' ? worker.executionSeq : undefined,
          taskId: typeof worker.taskId === 'string' ? worker.taskId : undefined,
          serverEpoch: e.serverEpoch || e.eventEpoch,
          session: snapshotSessions.get(worker.sessionId),
        }, worker.status);
      }
      for (const [sessionId, frames] of Object.entries(e.liveOutput ?? {})) {
        restoreLiveOutput(sessionId, frames, e);
      }
      let selectedHistoryInSnapshot = false;
      for (const [sessionId, detail] of Object.entries(e.details ?? {})) {
        if (!Array.isArray(detail.history) || typeof detail.historyStart !== 'number'
            || typeof detail.historyTotal !== 'number' || typeof detail.historyRevision !== 'number'
            || typeof detail.historyEpoch !== 'string') continue;
        const accepted = useSessionStore.getState().applyHistoryPage(sessionId, {
          history: detail.history as Message[], start: detail.historyStart,
          total: detail.historyTotal, hasMore: Boolean(detail.historyTruncated),
          historyEpoch: detail.historyEpoch, historyRevision: detail.historyRevision,
        });
        if (accepted && sessionId === useSessionStore.getState().currentSessionId) {
          selectedHistoryInSnapshot = true;
        }
      }
      const knownSessionIds = [
        ...useSessionStore.getState().sessions.map((session) => session.id),
        ...(e.sessions ?? []).map((session) => session.id),
        ...(e.workers ?? [])
          .map((worker) => typeof worker.sessionId === 'string' ? worker.sessionId : null)
          .filter((id): id is string => Boolean(id)),
      ];
      useSessionStore.getState().beginUnscopedReplay(knownSessionIds);
      refreshAuthoritativeState(selectedHistoryInSnapshot);
      syncInteractiveRequests();
    }));

    // Browser lifecycle events (visibilitychange / pageshow / focus) are only
    // signals. The singleton connection layer remains the single owner of
    // reconnect/open synchronization. All three funnel through one debounced
    // recovery so a window switch cannot fan out into duplicate request bursts:
    //   - signals within RECOVERY_DEBOUNCE_MS collapse into a single run;
    //   - if the socket is still fresh and authoritative state was refreshed
    //     within RECOVERY_COALESCE_MS, the duplicate signal is absorbed — the
    //     live connection already keeps the UI current, so there is nothing new
    //     to fetch.
    // The stale-socket path is always preserved: the freshness check runs for
    // every recovery, a stale socket is always reconnected (whose open handler
    // performs the authoritative refresh), and absorption only happens on a
    // fresh socket — so a duplicate signal never loses disconnect recovery.
    // A hidden page is a special case: Chromium may freeze the JS event loop
    // while the TCP/WebSocket object still reports OPEN. On resume, its last
    // activity timestamp can therefore look fresh even though a resync sent
    // through that half-open transport will never produce a response. A real
    // hidden→visible transition forces one new physical socket; focus-only
    // signals still use the cheaper freshness path.
    const RECOVERY_DEBOUNCE_MS = 100;
    const RECOVERY_COALESCE_MS = 500;
    let recoveryTimer: ReturnType<typeof setTimeout> | null = null;
    let lastRecoveryAt = 0;
    let lastRecoveryReplacedTransport = false;
    // Track transitions observed by this mounted dashboard. If the app is
    // first mounted in a background tab, its initial open/replay path is the
    // appropriate owner; the next observed hidden→visible transition still
    // receives the forced transport recovery.
    let hiddenSince: number | null = null;
    let forceTransportRecovery = false;

    const isConnectionFresh = (): boolean =>
      typeof wsClient.isConnectionFresh === 'function'
        ? wsClient.isConnectionFresh()
        : wsClient.isOpen;

    const drainRecovery = (): void => {
      const forceReconnect = forceTransportRecovery;
      forceTransportRecovery = false;
      const fresh = isConnectionFresh();
      const elapsed = Date.now() - lastRecoveryAt;
      if (
        fresh
        && lastRecoveryAt > 0
        && elapsed < RECOVERY_COALESCE_MS
        && (!forceReconnect || lastRecoveryReplacedTransport)
      ) {
        // Same resume already refreshed authoritative state on a live socket —
        // absorb the duplicate instead of issuing a second request burst.
        return;
      }
      lastRecoveryAt = Date.now();
      if (forceReconnect || !fresh) {
        lastRecoveryReplacedTransport = true;
        // reconnect() preserves all subscribers and its open handler above
        // performs the authoritative refresh once the new socket is live.
        if (typeof wsClient.reconnect === 'function') wsClient.reconnect();
        else wsClient.connect();
        return;
      }
      lastRecoveryReplacedTransport = false;
      // A buffered task needs its durable terminal boundary before history
      // can converge. Without a partial stream, HTTP alone is sufficient.
      if (Object.keys(useSessionStore.getState().liveStreamBuffers).length > 0) {
        syncAuthoritativeSnapshot(true);
      } else {
        refreshAuthoritativeState();
      }
    };

    const recover = (forceReconnect = false): void => {
      if (forceReconnect) forceTransportRecovery = true;
      if (recoveryTimer) clearTimeout(recoveryTimer);
      recoveryTimer = setTimeout(() => {
        recoveryTimer = null;
        drainRecovery();
      }, RECOVERY_DEBOUNCE_MS);
    };
    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'hidden') {
        hiddenSince ??= Date.now();
        return;
      }
      if (document.visibilityState === 'visible') {
        const resumedFromBackground = hiddenSince !== null;
        hiddenSince = null;
        recover(resumedFromBackground);
      }
    };
    const onPageShow = (event: PageTransitionEvent): void => {
      // `persisted` covers a bfcache restore where visibilitychange may not
      // arrive while the document is frozen. An ordinary initial pageshow is
      // intentionally cheap and remains covered by the normal open path.
      recover(event.persisted || hiddenSince !== null);
    };
    const onFocus = (): void => recover();
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('focus', onFocus);

    // Queue events are convergence hints. The server snapshot remains the
    // business source of truth, so a stale or duplicated event cannot create
    // a second local queue item.
    for (const eventType of ['queue.item_added', 'queue.item_updated', 'queue.item_removed', 'queue.item_delivered', 'queue.snapshot']) {
      unsubscribers.push(wsClient.on(eventType, (e: StreamEvent) => {
        useQueueStore.getState().applyQueueEvent(e);
        // Versioned events already update the projection; the queue store
        // requests a full repair when revisions are missing from the sequence.
        // Legacy events have no such guarantee and still need a durable GET.
        const queueEvent = e as Parameters<ReturnType<typeof useQueueStore.getState>['applyQueueEvent']>[0];
        const completePayload = e.type === 'queue.snapshot'
          ? Array.isArray(queueEvent.items)
          : e.type === 'queue.item_delivered'
            ? Array.isArray(e.queueItemIds)
            : e.type === 'queue.item_removed'
              ? typeof queueEvent.queueItemId === 'string'
              : !!e.item;
        if (e.queueRevision === undefined || !completePayload) refreshAgentQueue(e.sessionId);
        // 队列事件附带的最新 Session 摘要（queuePendingCount / queueAllLocked /
        // queueRevision）就地合入卡片徽标；缺失时由既有防抖列表刷新兜底。
        if ((e.type !== 'queue.item_delivered' || !Array.isArray(e.messages) || !e.messages.length)
            && e.sessionId && e.session) {
          useSessionStore.getState().updateSession(e.sessionId, { ...e.session }, true);
        }
      }));
    }
    unsubscribers.push(wsClient.on('queue.item_delivered', (e: StreamEvent) => {
      if (!e.sessionId || !Array.isArray(e.messages)) return;
      useSessionStore.getState().appendDeliveredMessages(e.sessionId, e.messages, {
        workerId: e.workerId, generation: e.generation, executionSeq: e.executionSeq,
      }, e.session);
    }));

    // Worker spawned / restarted / reconfigured
    unsubscribers.push(wsClient.on('worker.delayed_restart', (e: StreamEvent) => {
      if (e.delayedRestart && e.delayedRestart.sessionId === e.sessionId) {
        useWorkerStore.getState().applyDelayedRestart(e.delayedRestart);
      }
    }));
    unsubscribers.push(wsClient.on('worker.spawned', (e: StreamEvent) => {
      if (!isCurrentWorkerEvent(e)) return;
      if (e.sessionId) {
        clearNativeTurnAliases(e.sessionId);
        useSessionStore.getState().clearLiveStream(e.sessionId);
      }
      clearInteractiveRequests(e.sessionId);
      if (!handleWorkerUpdate(e, 'idle')) return;
      refreshAgentQueue(e.sessionId);
    }));
    unsubscribers.push(wsClient.on('worker.restarted', (e: StreamEvent) => {
      if (!isCurrentWorkerEvent(e)) return;
      if (e.sessionId) {
        clearNativeTurnAliases(e.sessionId);
        useSessionStore.getState().clearLiveStream(e.sessionId);
      }
      clearInteractiveRequests(e.sessionId);
      if (!handleWorkerUpdate(e, 'idle')) return;
      refreshAgentQueue(e.sessionId);
    }));
    unsubscribers.push(wsClient.on('worker.reconfigured', (e: StreamEvent) => {
      if (!isCurrentWorkerEvent(e)) return;
      if (e.sessionId) {
        clearNativeTurnAliases(e.sessionId);
        useSessionStore.getState().clearLiveStream(e.sessionId);
      }
      clearInteractiveRequests(e.sessionId);
      if (!handleWorkerUpdate(e, 'idle')) return;
      refreshAgentQueue(e.sessionId);
    }));

    // Worker destroyed / crashed — 除就地更新状态点外触发防抖全量兜底：
    // 崩溃/销毁是低频事件，且流式片段已逐块落盘，刷新让列表吸收已持久化的
    // 部分回复（通过防抖刷新会话列表）。
    unsubscribers.push(wsClient.on('worker.destroyed', (e: StreamEvent) => {
      if (!isCurrentWorkerEvent(e, true)) return;
      if (e.sessionId) clearNativeTurnAliases(e.sessionId);
      clearInteractiveRequests(e.sessionId);
      if (!handleWorkerUpdate(e, null, true)) return;
      refreshAgentQueue(e.sessionId);
      // A destroyed worker may be the only event after a user queued text
      // while it was running.  Do not wait for a stale idle status or a later
      // refresh: the durable session route can accept the message offline.
      useQueueStore.getState().flush(true);
      scheduleRefreshSessions();
    }));
    unsubscribers.push(wsClient.on('worker.crashed', (e: StreamEvent) => {
      if (!isCurrentWorkerEvent(e, true)) return;
      if (e.sessionId) clearNativeTurnAliases(e.sessionId);
      clearInteractiveRequests(e.sessionId);
      if (!handleWorkerUpdate(e, null, true)) return;
      refreshAgentQueue(e.sessionId);
      useQueueStore.getState().flush(true);
      scheduleRefreshSessions();
    }));

    // Worker status update
    unsubscribers.push(wsClient.on('worker.status', (e: StreamEvent) => {
      ingestLiveSessionSummary(e);
      if (!handleWorkerUpdate(e, e.status ?? 'idle')) return;
      // A task/report remains in the durable server queue until the provider
      // hand-off boundary (stream write+drain, or one-shot process creation).
      // Refresh on this transition so the panel converges after hand-off while
      // a queued item appended during the running turn remains visible.
      if (e.status === 'running') refreshAgentQueue(e.sessionId);
      // agent 编排消息实时同步：meta-agent 的 worker_send（////by agent 前缀）
      // 注入的 user 消息只在服务端 s.history 落盘，WS 从不广播（只广播 assistant
      // 回复的 worker.stream / 完成的 worker.result），前端对自己的发送有乐观追加、
      // 对 agent 注入没有 → 切走再切回才显示。任务开始 running 时（source 已带
      // 进广播）拉取历史把缺的 user 消息并入 currentMessages；首次快照若早于
      // 注入落盘则由 syncAgentInjectedMessage 做短暂重试。
      if (
        e.status === 'running' &&
        (e.source === 'agent' || e.source === 'report') &&
        e.sessionId
      ) {
        syncAgentInjectedMessage(e.sessionId);
      }
    }));

    // Stream events (real-time message chunks)
    unsubscribers.push(wsClient.on('worker.stream', (e: StreamEvent) => {
      if (!e.sessionId || !e.event) return;
      if (!isCurrentWorkerEvent(e)) return;
      if (e.event.type === 'codex.thread_status' && e.event.native_status) {
        useWorkerStore.getState().updateNativeStatus(
          e.sessionId,
          e.workerId,
          e.event.native_status,
        );
      }
      if (e.event.type === 'codex.token_usage' && e.event.token_usage) {
        useWorkerStore.getState().updateNativeUsage(
          e.sessionId,
          e.workerId,
          e.event.token_usage,
        );
      }
      if (e.event.type === 'codex.rate_limits' && e.event.rate_limits) {
        useWorkerStore.getState().updateNativeRateLimits(
          e.sessionId,
          e.workerId,
          e.event.rate_limits,
        );
      }
      if (e.event.type === 'codex.mcp_status' && e.sessionId === useSessionStore.getState().currentSessionId) {
        const status = e.event.mcp_status;
        if (
          status &&
          String(status.status || '').toLowerCase() === 'failed' &&
          showCodexWarningToast()
        ) {
          const name = String(status.name || 'server');
          const detail = status.error || status.failureReason || 'startup failed';
          // 仅对**托管 notion** 追加可操作的恢复入口：授权 URL 的 state/PKCE 只活在
          // 生成它的进程内存里、回调也必须由本机进程守着，所以只能引导用户跑脚本，
          // 不能只给一个 URL。其他 MCP（含 notion-stdio 这类静态 token 的）保持原有
          // 错误文案——否则会误导用户去跑一个治不了它病的命令。
          const hint = (name === 'notion'
                        && /unauthor|401|\boauth\b|invalid_grant/i.test(String(detail)))
            ? ' —— 授权失效可运行 python scripts/notion_auth.py 重新授权'
            : '';
          useUIStore.getState().showToast(`Codex MCP ${name}: ${detail}${hint}`, 'error');
        }
      }
      if (e.event.type === 'codex.model_rerouted' && e.sessionId === useSessionStore.getState().currentSessionId) {
        const rerouted = e.event.model_rerouted;
        if (rerouted && showCodexWarningToast()) {
          const from = String(rerouted.fromModel || 'configured model');
          const to = String(rerouted.toModel || 'fallback model');
          const reason = rerouted.reason ? ` (${String(rerouted.reason)})` : '';
          useUIStore.getState().showToast(`Codex switched model: ${from} → ${to}${reason}`);
        }
      }
      if (e.event.type === 'codex.turn_error' && e.sessionId === useSessionStore.getState().currentSessionId) {
        if (showCodexWarningToast()) {
          const detail = e.event.error_text || 'Codex turn failed';
          useUIStore.getState().showToast(`Codex: ${detail}`, 'error');
        }
      }
      if (
        e.event.type === 'approval.request' &&
        e.workerId &&
        e.event.method &&
        e.event.request_id !== undefined
      ) {
        useUIStore.getState().addApprovalRequest({
          sessionId: e.sessionId,
          workerId: e.workerId,
          requestId: e.event.request_id,
          method: e.event.method,
          params: e.event.params ?? {},
        });
      }
      if (
        (e.event.type === 'claude.permission_resolved' || e.event.type === 'approval.resolved') &&
        e.sessionId &&
        e.event.request_id !== undefined
      ) {
        useUIStore.getState().removeApprovalRequest(e.sessionId, e.event.request_id);
      }
      if (
        e.event.type === 'codex.user_input' &&
        e.workerId &&
        e.event.method === 'item/tool/requestUserInput' &&
        e.event.request_id !== undefined
      ) {
        const questions = e.event.params?.questions;
        useUIStore.getState().addUserInputRequest({
          sessionId: e.sessionId,
          workerId: e.workerId,
          requestId: e.event.request_id,
          method: e.event.method,
          questions: Array.isArray(questions) ? questions as UserInputQuestion[] : [],
        });
      }
      if (
        ((e.event.type === 'codex.elicitation' && e.event.method === 'mcpServer/elicitation/request') ||
          (e.event.type === 'agy.elicitation' && e.event.method === 'elicitation/create')) &&
        e.workerId &&
        e.event.request_id !== undefined
      ) {
        useUIStore.getState().addElicitationRequest({
          sessionId: e.sessionId,
          workerId: e.workerId,
          requestId: e.event.request_id,
          method: e.event.method,
          params: e.event.params ?? {},
        });
      }
      if (
        e.event.type === 'codex.terminal_interaction' &&
        e.workerId &&
        e.event.item_id !== undefined &&
        e.event.process_id !== undefined
      ) {
        useUIStore.getState().addTerminalInteraction({
          sessionId: e.sessionId,
          workerId: e.workerId,
          itemId: String(e.event.item_id),
          processId: String(e.event.process_id),
          stdin: typeof e.event.stdin === 'string' ? e.event.stdin : '',
          params: e.event.params ?? {},
        });
      }
      if (e.event.type === 'codex.request_resolved' && e.sessionId && e.event.request_id !== undefined) {
        const requestId = e.event.request_id;
        const ui = useUIStore.getState();
        ui.removeApprovalRequest(e.sessionId, requestId);
        ui.removeUserInputRequest(e.sessionId, requestId);
        ui.removeElicitationRequest(e.sessionId, requestId);
      }
      if (e.event.type === 'agy.elicitation_resolved' && e.event.request_id !== undefined) {
        useUIStore.getState().removeElicitationRequest(e.sessionId, e.event.request_id);
      }
      // Persist a transient live suffix for every session. The store projects
      // it into currentMessages only when that session is selected, so A→B→A
      // does not lose deltas while the selected-session viewport changes.
      if (appendEvent(e.sessionId, e.event, e)) {
        const text = extractStreamText(e.event);
        if (text && !e.session) useSessionStore.getState().updateSession(e.sessionId, {
          lastMessage: text.slice(0, 200), lastAssistantPreview: text.slice(0, 200),
          lastDisplayPreview: text.slice(0, 200),
        });
      }
      ingestLiveSessionSummary(e);
    }));

    // Result event
    const seenSourceNotifications = new Set<string>();
    unsubscribers.push(wsClient.on('notification.source', (e: StreamEvent) => {
      const ref = e.notificationId;
      if (typeof ref !== 'string' || seenSourceNotifications.has(ref)) return;
      seenSourceNotifications.add(ref);
      if (seenSourceNotifications.size > 1024) seenSourceNotifications.delete(seenSourceNotifications.values().next().value!);
      if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
      void lockerRequest<{ title: string; body: string; sessionId: string; source: string }>(
        `/api/notifications/browser-events/${encodeURIComponent(ref)}`,
      ).then((payload) => {
        if (!active) return;
        const notice = new Notification(payload.title, { body: payload.body, tag: `pan-event-${ref}` });
        notice.onclick = () => {
          if (payload.sessionId) void openSessionFromNotification(payload.sessionId);
          else window.focus();
        };
      }).catch(() => { /* Auth/visibility loss cannot expose private event content. */ });
    }));

    unsubscribers.push(wsClient.on('worker.result', (e: StreamEvent) => {
      ingestLiveSessionSummary(e);
      // History facts survive stale Worker frames too. Refresh their canonical
      // page without allowing an old execution to clear the current stream.
      if (e.historyTerminalId && e.sessionId === useSessionStore.getState().currentSessionId) {
        scheduleSelectedHistory();
      }
      if (!isCurrentWorkerEvent(e, true)) {
        // A terminal event attributed to an older worker generation is dropped
        // (a late result must not clear its replacement), but the drop must not
        // silently strand the card's status dot either: fall back to the
        // authoritative list snapshot so the indicator converges.
        scheduleRefreshSessions();
        return;
      }
      if (!e.sessionId) return;
      const sessionId = e.sessionId;
      const notification = e.notification as { title?: string; body?: string; browser?: boolean } | undefined;
      // Permission is explicitly requested from msgBridge; completion events
      // never prompt in the background.
      if (notification?.browser && typeof window !== 'undefined' && 'Notification' in window
        && Notification.permission === 'granted') {
        const desktopNotification = new Notification(notification.title || 'Pan:', { body: notification.body || '' });
        // Click → focus Pan and jump to the session that just completed. The
        // session id lives on the event (not in the notification payload);
        // the async handler guards against user take-over and reports
        // deletion / list-unavailable / router failures with a toast.
        desktopNotification.onclick = () => {
          void openSessionFromNotification(sessionId);
        };
      }
      const sessionStore = useSessionStore.getState();
      clearInteractiveRequests(sessionId);
      const reconciled = sessionStore.reconcileWorkerResult(sessionId, e, {
        serverEpoch: e.serverEpoch || e.eventEpoch,
        workerId: e.workerId,
        generation: e.generation,
        taskSeq: typeof e.taskSeq === 'number' ? e.taskSeq : undefined,
      executionSeq: typeof e.executionSeq === 'number' ? e.executionSeq : undefined,
        taskId: typeof e.taskId === 'string' ? e.taskId : undefined,
        terminalKey: typeof e.terminalKey === 'string' ? e.terminalKey : undefined,
        resultCursor: typeof e.resultCursor === 'number' ? e.resultCursor : undefined,
      });
      if (!reconciled) {
        scheduleRefreshSessions();
        return;
      }
      appendTerminalResultMarker(sessionId, e);
      clearNativeTurnAliases(sessionId);
      handleWorkerUpdate(e, 'idle');
      refreshAgentQueue(e.sessionId);
      // 就地更新该 session 卡片（lastResult + 结果文本追加 + historyTotal），
      // 不等 300ms 防抖全量兜底即可让「最后消息 summary」立即最新。
      // 实时刷新侧边栏列表（lastResult / historyTotal / workerStatus 等卡片
      // 数据）。防抖合并为单次全量抓取：既避免每个任务完成都触发整列表重渲染
      // 造成的滞涩，也避开了后端「done→idle」的瞬态窗口（否则快照可能把已置为
      // idle 的指示灯回退成灰色）。指示灯本身已由 handleWorkerUpdate 同步更新。
      scheduleRefreshSessions();
    }));

    // Session events — created/deleted 也需刷新列表（否则新 session 不出现、
    // 删除的残留，需手动刷新才更新）。同样防抖合并。
    const applySessionEvent = (e: StreamEvent): void => {
      if (!e.sessionId) return;
      const patch: Partial<import('@/types').Session> = e.session
        ? { ...e.session }
        : {};
      if (e.type === 'session.renamed') {
        const nextName = e.name ?? e.newName;
        if (nextName) patch.name = nextName;
      }
      if (Object.keys(patch).length > 0) {
        useSessionStore.getState().updateSession(e.sessionId, patch, true);
      }
    };
    unsubscribers.push(wsClient.on('session.renamed', (e: StreamEvent) => {
      applySessionEvent(e);
      scheduleRefreshSessions();
    }));
    // Bookmark commits are broadcast to every dashboard client (including the
    // mutating one, whose apply is an idempotent re-apply), so dual tabs
    // converge without polling.  The projected `bookmarked` flag on later
    // history/navigation reads stays consistent with this envelope.
    unsubscribers.push(wsClient.on('bookmarks.changed', (e: StreamEvent) => {
      const payload = e as StreamEvent & {
        action?: 'added' | 'removed';
        messageIds?: string[];
        revision?: number;
      };
      if (payload.action !== 'added' && payload.action !== 'removed') return;
      useBookmarkStore.getState().applyBookmarkEvent({
        type: 'bookmarks.changed',
        sessionId: payload.sessionId ?? '',
        revision: typeof payload.revision === 'number' ? payload.revision : 0,
        action: payload.action,
        messageIds: Array.isArray(payload.messageIds) ? payload.messageIds : [],
      });
    }));

    unsubscribers.push(wsClient.on('session.updated', (e: StreamEvent) => {
      const before = useSessionStore.getState();
      const window = e.sessionId ? before.sessionTranscripts[e.sessionId]?.window : undefined;
      const selected = before.sessions.find(session => session.id === e.sessionId);
      applySessionEvent(e);
      if (e.sessionId === before.currentSessionId && !before.initialLoading && (
        !e.session ||
        // Summary receipt is not proof that a canonical history window was
        // loaded. A prior list/status frame can already carry this revision.
        ((!window || window.rows.size === 0)
          && (e.session.historyTotal ?? selected?.historyTotal ?? 0) > 0) ||
        (typeof e.session.historyEpoch === 'string' && window
          && e.session.historyEpoch !== window.epoch) ||
        (typeof e.session.historyRevision === 'number'
          && e.session.historyRevision > (window?.revision ?? selected?.historyRevision ?? 0)) ||
        (typeof e.session.historyTotal === 'number'
          && e.session.historyTotal > (window?.total ?? selected?.historyTotal ?? selected?.history.length ?? 0))
      )) scheduleSelectedHistory();
      scheduleRefreshSessions();
    }));
    unsubscribers.push(wsClient.on('session.created', () => {
      scheduleRefreshSessions();
    }));
    unsubscribers.push(wsClient.on('session.rewind.progress', (e: StreamEvent) => {
      useSessionStore.getState().applyRewindProgress(e);
    }));
    unsubscribers.push(wsClient.on('session.deleted', (e: StreamEvent) => {
      if (e.sessionId) markSessionRemovedDuringCreation(e.sessionId);
      scheduleRefreshSessions();
    }));
    unsubscribers.push(wsClient.on('sessions.deleted', (e: StreamEvent) => {
      e.sessionIds?.forEach(markSessionRemovedDuringCreation);
      scheduleRefreshSessions();
    }));
    // Cold-start projection repair is an eventual metadata-only operation.
    // Its completion event is the explicit refresh trigger for cards that
    // initially rendered an unknown count/preview.
    unsubscribers.push(wsClient.on('session.summaryBackfillCompleted', () => {
      scheduleRefreshSessions();
    }));
    // Workspaces: metadata is durable server state — refetch on any change
    // (the payload is tiny). Membership snapshots are applied verbatim so the
    // rail counts, the card badges and the active scope converge without a
    // full session refetch.
    unsubscribers.push(wsClient.on('workspace.created', () => {
      void useWorkspaceStore.getState().loadWorkspaces();
    }));
    unsubscribers.push(wsClient.on('workspace.updated', () => {
      void useWorkspaceStore.getState().loadWorkspaces();
    }));
    unsubscribers.push(wsClient.on('workspace.orderUpdated', () => {
      void useWorkspaceStore.getState().loadWorkspaces();
    }));
    unsubscribers.push(wsClient.on('workspace.deleted', () => {
      void useWorkspaceStore.getState().loadWorkspaces();
    }));
    unsubscribers.push(wsClient.on('workspace.membershipUpdated', (e: StreamEvent) => {
      if (e.workspaceId && Array.isArray(e.sessionIds)) {
        useWorkspaceStore.getState().applyMembership(e.workspaceId, e.sessionIds);
      }
    }));
    unsubscribers.push(wsClient.on('session.workspaceUpdated', (e: StreamEvent) => {
      if (e.sessionId && Array.isArray(e.workspaceIds)) {
        useWorkspaceStore.getState().applySessionMembership(e.sessionId, e.workspaceIds);
      }
    }));
    // Job lifecycle events drive the unified job store. The Jobs page list and
    // the nav running-count badge read that one store, so this is the only
    // job.* subscription in the app — no page-local copies, no extra polling.
    // Incremental payloads carry the full job, so no REST refresh is needed.
    unsubscribers.push(wsClient.on('job.created', (e: StreamEvent) => {
      const job = (e as unknown as { job?: Job }).job;
      if (job) useJobStore.getState().upsertJob(job, { epoch: e.serverEpoch || e.eventEpoch, seq: e.eventSeq });
    }));
    unsubscribers.push(wsClient.on('job.updated', (e: StreamEvent) => {
      const job = (e as unknown as { job?: Job }).job;
      if (job) useJobStore.getState().upsertJob(job, { epoch: e.serverEpoch || e.eventEpoch, seq: e.eventSeq });
    }));
    unsubscribers.push(wsClient.on('job.deleted', (e: StreamEvent) => {
      const jobId = (e as unknown as { jobId?: string }).jobId;
      if (jobId) useJobStore.getState().removeJob(jobId, { epoch: e.serverEpoch || e.eventEpoch, seq: e.eventSeq });
    }));
    // Custom session order persisted (POST /api/sessions/order broadcast). A
    // debounced full-list refresh re-reads the server snapshot; in custom sort
    // mode loadSessions aligns customOrder with the authoritative order, so a
    // reorder from another client is reflected here too.
    unsubscribers.push(wsClient.on('session.orderUpdated', () => {
      scheduleRefreshSessions();
    }));
    // Pins have an independent server revision and never use Session.order.
    // Apply a complete pin snapshot immediately; the debounced list refresh is
    // still the final authority if the event was missed during reconnect.
    unsubscribers.push(wsClient.on('session.pinsUpdated', (e: StreamEvent) => {
      if (typeof e.pinRevision === 'number' && Array.isArray(e.sessionIds)) {
        useSessionStore.getState().applyPinnedSnapshot({
          pinRevision: e.pinRevision,
          sessionIds: e.sessionIds.filter((id): id is string => typeof id === 'string'),
        });
      }
      scheduleRefreshSessions();
    }));
    // Global ui settings changed on another client (e.g. the unread-recording
    // scope set). Re-read the persisted settings so every open client shows
    // the same choice; unread badges already converge through the backend
    // projection, this only syncs the settings surface itself.
    unsubscribers.push(wsClient.on('settings.uiUpdated', () => {
      void useAppSettingsStore.getState().loadSettings();
    }));

    // Error
    unsubscribers.push(wsClient.on('error', (e: StreamEvent) => {
      useUIStore.getState().showToast(e.message ?? 'Unknown error', 'error');
    }));

    return () => {
      // Don't disconnect on unmount — connection is managed by singleton.
      // But DO remove handlers so a remount re-registers cleanly.
      unsubscribers.forEach((unsub) => unsub());
      active = false;
      if (refreshTimer) clearTimeout(refreshTimer);
      if (historyTimer) clearTimeout(historyTimer);
      for (const timer of queueRefreshTimers.values()) clearTimeout(timer);
      queueRefreshTimers.clear();
      if (recoveryTimer) clearTimeout(recoveryTimer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('focus', onFocus);
    };
  }, []);
}

function isCurrentWorkerEvent(e: StreamEvent, terminal = false): boolean {
  if (!e.sessionId) return false;
  const known = useWorkerStore.getState().workers[e.sessionId];
  if (
    known &&
    e.generation !== undefined &&
    known.generation !== undefined &&
    e.generation < known.generation
  ) return false;
  // A late terminal event from an older worker must not clear the replacement.
  const newerGeneration = e.generation !== undefined && known?.generation !== undefined
    && e.generation > known.generation;
  if ((terminal || e.type === 'worker.stream') && known?.id && e.workerId
      && known.id !== e.workerId && !newerGeneration) return false;
  return true;
}

function handleWorkerUpdate(
  e: StreamEvent,
  status: string | null,
  terminal = false,
): boolean {
  if (!e.sessionId) return false;
  if (!isCurrentWorkerEvent(e, terminal)) return false;
  const sessStore = useSessionStore.getState();
  const accepted = sessStore.applyWorkerStatus(
    e.sessionId,
    status,
    {
      serverEpoch: e.serverEpoch || e.eventEpoch,
      lastLegalWorkerState: e.session?.lastLegalWorkerState,
      legalOffline: e.session?.legalOffline,
      illegalOffline: e.session?.illegalOffline,
      legalityDiagnostics: e.session?.legalityDiagnostics,
      workerId: e.workerId,
      generation: e.generation,
      taskSeq: typeof e.taskSeq === 'number' ? e.taskSeq : undefined,
      executionSeq: typeof e.executionSeq === 'number' ? e.executionSeq : undefined,
      taskId: typeof e.taskId === 'string' ? e.taskId : undefined,
    },
    terminal,
  );
  if (!accepted) return false;
  const workerStore = useWorkerStore.getState();
  workerStore.updateWorker(e.sessionId, e.workerId ?? null, status, e.generation, terminal);

  // 队列自动发送：worker 变 idle 且属于当前 session → 发送队首 1 条
  // （发送后 worker 变 queued/running，不再是 idle，天然防重复；result→idle 再取下一条）
  if (
    status === 'idle' &&
    e.sessionId === useSessionStore.getState().currentSessionId
  ) {
    useQueueStore.getState().flush();
  }
  return true;
}

/** Python `json.dumps(input, separators=(',',':'), ensure_ascii=True)` 兼容的
 *  序列化。后端 cbc adapter 落盘 tool_use 内容用 Python json.dumps（默认
 *  ensure_ascii=True，中文/emoji 转义为小写 \uXXXX），而 JS `JSON.stringify`
 *  不转义非 ASCII——同一 tool 消息前后端内容不一致会让 isServerHistoryPrefix
 *  误判（→ loadSessions 全量重建时把刚发的乐观用户消息抹掉，长历史会话更易
 *  触发）。此处按 Python 规则补转义；键序两端同源、均按插入序，其余转义规则
 *  JSON.stringify 与 json.dumps 一致（代理对也逐半转义，与 Python 相同）。 */
function pyJsonDumps(value: unknown): string {
  return JSON.stringify(value).replace(
    /[\u007f-\uffff]/g,
    (ch) => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'),
  );
}

/** 把 worker.stream 的 assistant 事件规整为 `{role, content}` 块列表。
 *  兼容两种事件形状（与后端各 adapter 的 extract_assistant_blocks 语义对齐）：
 *  - cbc：{type:'assistant', message:{content:[{type:'text',text}...]}}
 *  - kimi：{role:'assistant', content: 字符串|块数组}、
 *          {type:'content.part', role:'assistant', part:{type,text}}、
 *          以及 tool_calls —— kimi 事件以 role 标识、可无 type 字段，
 *          此前前端只认 type==='assistant' 导致 kimi 流式/完成后均不渲染。 */
interface ExtractedBlock {
  role: string;
  content: string;
  /** Provider-supplied block identity when one exists. */
  blockId?: string;
}

function extractBlocks(event: WorkerEvent): ExtractedBlock[] {
  const blocks: ExtractedBlock[] = [];
  if (event.type === 'codex.plan' && Array.isArray(event.plan)) {
    const statusMark: Record<string, string> = {
      completed: '[x]',
      inProgress: '[>]',
      pending: '[ ]',
    };
    const lines = event.plan.map((step) => {
      const text = String(step.step ?? '').trim();
      const mark = statusMark[String(step.status ?? '')] ?? '[ ]';
      return `${mark} ${text}`.trimEnd();
    }).filter(Boolean);
    const explanation = typeof event.explanation === 'string'
      ? event.explanation.trim()
      : '';
    const content = [explanation, lines.join('\n')].filter(Boolean).join('\n\n');
    return content ? [{ role: 'thinking', content }] : blocks;
  }
  if (event.type === 'codex.diff' && typeof event.diff === 'string' && event.diff) {
    return [{
      role: 'tool',
      content: `CodexDiff(${pyJsonDumps({ diff: event.diff })})`,
    }];
  }
  if (event.type === 'codex.item.completed' && event.item) {
    const item = { ...event.item };
    const kind = String(item.type ?? 'CodexItem');
    delete item.id;
    delete item.type;
    let rendered = pyJsonDumps(item);
    if (rendered.length > 4000) rendered = rendered.slice(0, 4000) + '…';
    return [{ role: 'tool', content: `${kind}(${rendered})` }];
  }
  const role = event.role ?? event.type;
  if (role !== 'assistant' && role !== 'thinking') return blocks;

  // cbc: message.content；kimi: content（纯字符串或块数组）
  const content = event.message?.content ?? event.content;
  if (typeof content === 'string') {
    blocks.push({
      role: role === 'thinking' ? 'thinking' : 'assistant',
      content,
    });
  } else if (Array.isArray(content)) {
    for (const b of content) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'text') {
        blocks.push({ role: 'assistant', content: b.text || '' });
      } else if (b.type === 'thinking' || b.type === 'think') {
        blocks.push({
          role: 'thinking',
          content: b.thinking ?? b.think ?? '',
        });
      } else if (b.type === 'tool_use') {
        const c =
          (b.name || '') + '(' + pyJsonDumps(b.input || {}) + ')';
        blocks.push({ role: 'tool', content: c });
      }
    }
  }

  // kimi content.part 增量块：{type:'content.part', part:{type:'text', text}}
  if (blocks.length === 0 && event.type === 'content.part') {
    const part = (event.part ?? {}) as Record<string, unknown>;
    const ptype = String(part.type ?? '');
    // Delta whitespace is part of the assistant content. Trimming here
    // corrupts Markdown across chunk boundaries (for example, the blank line
    // between a heading and the next paragraph), even though the same delta
    // is already being accumulated into the single canonical message.
    const text = String(part[ptype] ?? '');
    if (text) {
      blocks.push({
        role: ptype === 'think' ? 'thinking' : 'assistant',
        content: text,
      });
    }
  }

  // Codex can expose a tool delta only as the cumulative stream_text while
  // the final envelope carries the structured tool_use block.  Keep the
  // delta visible and let the final item identity replace this placeholder.
  if (blocks.length === 0 && event.delta && typeof event.stream_text === 'string'
      && (event.type === 'assistant' || event.role === 'assistant')) {
    blocks.push({ role: 'assistant', content: event.stream_text });
  }

  // kimi tool_calls：{tool_calls:[{function:{name, arguments}}]}
  for (const tc of event.tool_calls ?? []) {
    const fn = tc?.function ?? {};
    blocks.push({
      role: 'tool',
      content: `${fn.name ?? '?'}(${fn.arguments ?? '{}'})`,
    });
  }

  return blocks;
}

/** 从 worker.stream 的 assistant 事件提取最新文本块（卡片 lastMessage 预览）。
 *  每个 text 块在消息区各成一条 assistant 消息，预览取最后一个 text 块即
 *  「最新消息」。无 text 块（thinking/tool/meta 等）→ 返回 null。 */
function extractStreamText(event: WorkerEvent): string | null {
  let text = '';
  for (const b of extractBlocks(event)) {
    if (b.role === 'assistant' && b.content.trim()) text = b.content;
  }
  if (text && event.delta && event.stream_text?.trim()) return event.stream_text;
  return text || null;
}

// App-server can use a different item id for the delta and item/completed
// notifications. Keep that transient alias outside Message so it does not
// become persisted history, while retaining the first item's position.
const nativeTurnItemAliases = new Map<string, string>();
/** Whether the first assistant item in a turn arrived as a delta or completed. */
const nativeTurnAliasOrigins = new Map<string, 'delta' | 'completed'>();
// An alias is safe for a late delta only after this turn has completed an
// assistant item. Before that point, a new item id must remain a new message:
// multiple native items can legitimately interleave within one turn.
const nativeTurnCompleted = new Set<string>();
// Remember tool items that started before the assistant item completed. Codex
// can deliver that assistant completion before the tool's final notification;
// the tool's start order is the evidence that its row belongs before the body.
const nativeTurnOpenToolItems = new Map<string, Set<string>>();
const nativeTurnAssistantItemsAfterOpenTool = new Map<string, Map<string, Set<string>>>();

function appendEventToMessages(
  sessionId: string,
  event: StreamEvent['event'],
  initialMessages: Message[],
  scope?: Pick<StreamEvent, 'workerId' | 'generation' | 'taskSeq' | 'executionSeq' | 'taskId'>,
): Message[] {
  if (!event) return initialMessages;
  const t = event.type;
  if (t === 'system' && event.subtype === 'init') return initialMessages;
  if (t === 'result') return initialMessages;
  let messages = initialMessages;
  const blocks = extractBlocks(event);
  // Extract from the same provider envelope before projection, preserving block
  // order without new identities, requests, or a second stream merger.
  const rawEvent = event.rawEvent ?? event;
  const rawBlocks = extractBlocks(rawEvent);
  // A single native event may contain thinking, text, and tool blocks for the
  // same item. Each block must consume a different existing row; otherwise a
  // repeated findIndex() updates the first row and later blocks drift into it.
  // The ordinary one-block path avoids allocating this Set.
  const usedIndexes = blocks.length > 1 ? new Set<number>() : undefined;
  const cumulativeStreamText = event.delta
    && blocks.length === 1
    && typeof event.stream_text === 'string'
    ? event.stream_text
    : undefined;

  // 最终 assistant 消息由服务端一次性携带的完成时刻（delta chunk 不带）。
  const eventTs = typeof event.ts === 'string' ? event.ts : undefined;

  // Stream arrival order is the display order: the first event for a native
  // item reserves its position, and later deltas/completion replace that item
  // in place. Thinking/tool blocks therefore stay before or after content
  // according to the adapter's event semantics, never according to the
  // render timing or the current viewport position.
  for (const [blockIndex, b] of blocks.entries()) {
    const rawBody = rawBlocks[blockIndex]?.content ?? b.content;
    const rawCumulative = cumulativeStreamText !== undefined
      ? rawEvent.stream_text ?? cumulativeStreamText : undefined;
    // A Codex assistant reply is one logical message for the whole turn. The
    // native bridge can expose different item ids for its delta and completed
    // notifications (and an interleaved tool can become the last message), so
    // use the native item id as the canonical identity. The turn id is only a
    // transient alias for bridges that change ids between delta and completed.
    const itemId = event.item_id !== undefined ? String(event.item_id) : undefined;
    const eventTurnId = event.turn_id !== undefined
      ? String(event.turn_id)
      : undefined;
    const turnId = b.role === 'assistant' ? eventTurnId : undefined;
    const scopeSuffix = eventTurnId && scope?.executionSeq !== undefined
      ? `:execution:${scope.executionSeq}`
      : eventTurnId && scope?.taskSeq !== undefined
        ? `:seq:${scope.taskSeq}`
      : eventTurnId && scope?.taskId
        ? `:task:${scope.taskId}`
        : '';
    const turnKey = eventTurnId ? `${sessionId}${scopeSuffix}:${eventTurnId}` : undefined;
    const aliasKey = turnId ? turnKey : undefined;
    const aliasedItemId = aliasKey ? nativeTurnItemAliases.get(aliasKey) : undefined;
    const aliasOrigin = aliasKey ? nativeTurnAliasOrigins.get(aliasKey) : undefined;
    const completedBeforeEvent = Boolean(aliasKey && nativeTurnCompleted.has(aliasKey));
    const nativeItemId = itemId ?? (aliasedItemId ?? (turnId ? `turn:${turnId}` : undefined));
    const blockId = b.blockId
      ?? (itemId && blocks.length > 1 ? `${itemId}:block:${blockIndex}` : undefined);
    if (aliasKey && itemId && !aliasedItemId) {
      nativeTurnItemAliases.set(aliasKey, itemId);
      nativeTurnAliasOrigins.set(aliasKey, event.delta ? 'delta' : 'completed');
    }

    if (b.role === 'tool' && turnKey && itemId && event.delta) {
      const openTools = nativeTurnOpenToolItems.get(turnKey) ?? new Set<string>();
      openTools.add(itemId);
      nativeTurnOpenToolItems.set(turnKey, openTools);
    }
    const openTools = turnKey ? nativeTurnOpenToolItems.get(turnKey) : undefined;
    const completingOpenTool = b.role === 'tool'
      && Boolean(turnKey && itemId && openTools?.has(itemId))
      && (event.final === true || (!event.delta && event.replace === true)
        || event.type === 'codex.item.completed');
    const deferredAssistantItems = completingOpenTool && turnKey && itemId
      ? [...(nativeTurnAssistantItemsAfterOpenTool.get(turnKey) ?? new Map())]
        .filter(([, toolIds]) => toolIds.has(itemId))
        .map(([assistantId]) => assistantId)
      : [];
    if (completingOpenTool && turnKey && itemId && openTools) {
      openTools.delete(itemId);
      if (openTools.size === 0) {
        nativeTurnOpenToolItems.delete(turnKey);
      }
      const pendingAssistantItems = nativeTurnAssistantItemsAfterOpenTool.get(turnKey);
      if (pendingAssistantItems) {
        for (const [assistantId, toolIds] of pendingAssistantItems) {
          if (!toolIds.delete(itemId)) continue;
          if (toolIds.size === 0) pendingAssistantItems.delete(assistantId);
        }
        if (pendingAssistantItems.size === 0) {
          nativeTurnAssistantItemsAfterOpenTool.delete(turnKey);
        }
      }
    }

    // App-server may start the final assistant text before the command item
    // completes. If that tool started before the assistant completed, keep the
    // completed body behind it when its final notification arrives. A tool
    // started after the assistant completed does not reorder the earlier body.
    if (b.role === 'tool' && turnKey && !usedIndexes) {
      const assistantIdsToMove = nativeTurnCompleted.has(turnKey)
        ? deferredAssistantItems
        : [nativeTurnItemAliases.get(turnKey)].filter((id): id is string => Boolean(id));
      if (assistantIdsToMove.length > 0) {
        const ids = new Set(assistantIdsToMove);
        const moving = messages.filter((message) =>
          message.role === 'assistant' && message.nativeItemId && ids.has(message.nativeItemId));
        if (moving.length > 0) {
          const movingRows = new Set(moving);
          messages = [...messages.filter((message) => !movingRows.has(message)), ...moving];
        }
      }
    }

    if (event.delta && cumulativeStreamText !== undefined && completedBeforeEvent
        && itemId && aliasedItemId && itemId !== aliasedItemId
        && messages.some((message) => message.role === b.role
          && message.nativeItemId === aliasedItemId
          && message.content.startsWith(cumulativeStreamText))) {
      // A late cumulative prefix of a completed item is an echo. Ignore the
      // echo without claiming its new item id: if that id later diverges, it
      // can still become a distinct assistant item in its proper position.
      continue;
    }

    // A turn can contain several completed assistant items separated by tools.
    // Cumulative stream_text belongs to its explicit item_id, so it must not
    // update the first completed item just because both share a turn_id. Keep
    // the narrow bridges for delta(A) → completed(B) and completed(B) → a
    // late non-cumulative delta(A) from older adapters.
    const allowTurnAlias = Boolean(aliasedItemId && itemId !== aliasedItemId
      && ((event.final && aliasOrigin === 'delta' && !completedBeforeEvent)
        || (event.delta && aliasOrigin === 'completed' && completedBeforeEvent
          && cumulativeStreamText === undefined)));
    const nativeIds = [
      nativeItemId,
      ...(allowTurnAlias ? [aliasedItemId!] : []),
      ...(turnId && nativeItemId !== `turn:${turnId}` ? [`turn:${turnId}`] : []),
    ].filter((id): id is string => Boolean(id));
    let nativeIndex = -1;
    if (blockId) {
      nativeIndex = usedIndexes
        ? messages.findIndex((message, index) =>
            !usedIndexes.has(index)
            && (message.role === b.role || event.final || event.replace)
            && message.blockId === blockId)
        : messages.findIndex((message) =>
            (message.role === b.role || event.final || event.replace)
            && message.blockId === blockId);
    }
    if (nativeIndex < 0 && nativeIds.length > 0) {
      // Exact item identity takes precedence over the turn's compatibility
      // aliases, regardless of row order. A tool delta can have claimed the
      // first assistant alias before the real answer item began streaming.
      for (const id of nativeIds) {
        nativeIndex = messages.findIndex((message, index) =>
          !usedIndexes?.has(index)
          && (message.role === b.role || event.final || event.replace)
          && message.nativeItemId === id);
        if (nativeIndex >= 0) break;
      }
    }
    if (nativeIndex < 0 && usedIndexes && event.final && !nativeItemId && !blockId) {
      // Claude stream-json deltas do not carry an item id, while its final
      // assistant envelope can add thinking/tool blocks before repeating the
      // complete text. Rebind that final text only to one same-role live row
      // in this task buffer whose body is a prefix of the final body (or the
      // reverse for providers that corrected a suffix). This stays local to
      // the current event/task and never dedupes equal text across turns.
      const untaggedFinalMatches = messages.flatMap((candidate, index) =>
        !usedIndexes.has(index)
          && candidate.role === b.role
          && (candidate.content.startsWith(b.content) || b.content.startsWith(candidate.content))
          ? [index]
          : [],
      );
      if (untaggedFinalMatches.length === 1) nativeIndex = untaggedFinalMatches[0]!;
    }
    const lastIndex = messages.length - 1;
    // A native id is an explicit target. Falling back to the last message here
    // lets an interleaved later item be replaced by an earlier item's update.
    // Untagged adapter events retain the legacy last-message behavior.
    const targetIndex = nativeIndex >= 0 || nativeItemId
      ? nativeIndex
      : usedIndexes?.has(lastIndex) ? -1 : lastIndex;
    const target = targetIndex >= 0 ? messages[targetIndex] : undefined;
    const aliasOnlyMatch = Boolean(
      itemId && aliasedItemId && target?.nativeItemId === aliasedItemId && itemId !== aliasedItemId,
    );
    if (event.replace && target && (target.role === b.role || nativeIndex >= 0)) {
      const updated = { ...target, role: b.role, content: b.content, ...(event.rawEvent || target.rawContent !== undefined ? { rawContent: rawBody } : {}), ...(eventTs ? { ts: eventTs } : {}) };
      if (blockId && !updated.blockId) updated.blockId = blockId;
      inheritMessageIdentity(updated, target);
      messages = messages.map((message, index) => index === targetIndex ? updated : message);
      if (usedIndexes) usedIndexes.add(targetIndex);
      continue;
    }
    if (event.delta) {
      if (target?.role === b.role && (nativeIndex >= 0 || !nativeItemId)) {
        const cumulativeContent = cumulativeStreamText !== undefined
          && (b.role === 'assistant' || b.role === 'thinking')
          ? cumulativeStreamText
          : undefined;
        const content = event.replace
          ? b.content
          : cumulativeContent !== undefined
            ? cumulativeContent
            : target.content + b.content;
        const updated = {
          ...target,
          content,
          ...(event.rawEvent || target.rawContent !== undefined ? { rawContent: event.replace ? rawBody
            : cumulativeContent !== undefined ? rawCumulative
            : (target.rawContent ?? target.content) + rawBody } : {}),
          ...(nativeItemId && !target?.nativeItemId ? { nativeItemId } : {}),
          ...(blockId && !target?.blockId ? { blockId } : {}),
        };
        inheritMessageIdentity(updated, target);
        messages = messages.map((message, index) => index === targetIndex ? updated : message);
        if (usedIndexes) usedIndexes.add(targetIndex);
      } else {
        const message = {
          role: b.role,
          // The first frame this browser sees may be a coalesced/reconnected
          // delta from the middle of an item. Its cumulative body includes
          // the prefix that never arrived on this socket.
          content: cumulativeStreamText !== undefined
            && (b.role === 'assistant' || b.role === 'thinking')
            ? cumulativeStreamText : b.content,
          ...(event.rawEvent ? { rawContent: rawCumulative !== undefined
            && (b.role === 'assistant' || b.role === 'thinking') ? rawCumulative : rawBody } : {}),
          ...(nativeItemId ? { nativeItemId } : {}),
          ...(blockId ? { blockId } : {}),
        };
        rememberMessageIdentity(message);
        messages = [...messages, message];
        if (usedIndexes) usedIndexes.add(messages.length - 1);
      }
      continue;
    }
    if (aliasKey && event.final && b.role === 'assistant') {
      nativeTurnCompleted.add(aliasKey);
      const pendingTools = nativeTurnOpenToolItems.get(aliasKey);
      const completedItemId = target?.role === 'assistant'
        ? target.nativeItemId
        : nativeItemId;
      if (pendingTools?.size && completedItemId) {
        const assistantItems = nativeTurnAssistantItemsAfterOpenTool.get(aliasKey) ?? new Map();
        const toolItems = assistantItems.get(completedItemId) ?? new Set<string>();
        pendingTools.forEach((toolId) => toolItems.add(toolId));
        assistantItems.set(completedItemId, toolItems);
        nativeTurnAssistantItemsAfterOpenTool.set(aliasKey, assistantItems);
      }
    }
    if (event.final && target && (target.role === b.role || nativeIndex >= 0)
        && target.content !== b.content) {
      // Replace the prefix accumulated from app-server deltas with the
      // authoritative completed item.  If it is unrelated, retain both.
      if ((!aliasOnlyMatch && nativeIndex >= 0) || b.content.startsWith(target.content)) {
        const updated = {
          ...target,
          role: b.role,
          content: b.content,
          ...(event.rawEvent || target.rawContent !== undefined ? { rawContent: rawBody } : {}),
          ...(nativeItemId && !target.nativeItemId ? { nativeItemId } : {}),
          ...(eventTs ? { ts: eventTs } : {}),
        };
        inheritMessageIdentity(updated, target);
        messages = messages.map((message, index) => index === targetIndex ? updated : message);
        if (usedIndexes) usedIndexes.add(targetIndex);
        continue;
      }
    }
    if (event.final && target && (target.role === b.role || nativeIndex >= 0)
        && target.content === b.content) {
      if (target.role !== b.role || (event.rawEvent && target.rawContent !== rawBody)) {
        const updated = { ...target, role: b.role, ...(event.rawEvent ? { rawContent: rawBody } : {}) };
        inheritMessageIdentity(updated, target);
        messages = messages.map((message, index) => index === targetIndex ? updated : message);
      }
      if (usedIndexes) usedIndexes.add(targetIndex);
      continue;
    }
    // Some adapters repeat a complete item envelope without setting either
    // delta or final.  Native identity makes this an idempotent replay, not a
    // second message.  Do not use body text globally: this check is scoped to
    // the explicit item/block target above.
    if (!event.delta && !event.final && !event.replace
        && nativeIds.length > 0
        && targetIndex >= 0 && target?.role === b.role
        && target.content === b.content) {
      if (usedIndexes) usedIndexes.add(targetIndex);
      continue;
    }
    if (b.role === 'assistant') {
      const message = {
        role: 'assistant',
        content: b.content, ...(event.rawEvent ? { rawContent: rawBody } : {}),
        ...(nativeItemId ? { nativeItemId } : {}),
        ...(blockId ? { blockId } : {}),
        ...(eventTs ? { ts: eventTs } : {}),
      };
      rememberMessageIdentity(message);
      messages = [...messages, message];
      if (usedIndexes) usedIndexes.add(messages.length - 1);
    } else if (b.role === 'thinking') {
      const message = {
        role: 'thinking',
        content: b.content, ...(event.rawEvent ? { rawContent: rawBody } : {}),
        ...(nativeItemId ? { nativeItemId } : {}),
        ...(blockId ? { blockId } : {}),
      };
      rememberMessageIdentity(message);
      messages = [...messages, message];
      if (usedIndexes) usedIndexes.add(messages.length - 1);
    } else if (b.role === 'tool') {
      const message = {
        role: 'tool',
        content: b.content, ...(event.rawEvent ? { rawContent: rawBody } : {}),
        ...(nativeItemId ? { nativeItemId } : {}),
        ...(blockId ? { blockId } : {}),
      };
      rememberMessageIdentity(message);
      messages = [...messages, message];
      if (usedIndexes) usedIndexes.add(messages.length - 1);
    }
  }
  if (event.final && usedIndexes && usedIndexes.size === blocks.length) {
    // A multi-block final envelope defines the canonical order of those
    // blocks. Reconcile first so an already-streamed id-less assistant row
    // keeps its React identity, then move the matched block run into envelope
    // order (for Claude: thinking → tool → assistant).
    const targetIndexes = [...usedIndexes];
    const orderedTargets = [...new Set(targetIndexes)].sort((a, b) => a - b);
    const canReorder = orderedTargets.length === targetIndexes.length
      && orderedTargets.length > 1
      && orderedTargets.at(-1)! - orderedTargets[0]! + 1 === orderedTargets.length
      && targetIndexes.some((index, slot) => index !== orderedTargets[0]! + slot);
    if (canReorder) {
      const first = orderedTargets[0]!;
      const targetSet = new Set(orderedTargets);
      const blockRows = targetIndexes.map((index) => messages[index]!);
      const withoutBlocks = messages.filter((_message, index) => !targetSet.has(index));
      const beforeCount = messages
        .slice(0, first)
        .filter((_message, index) => !targetSet.has(index))
        .length;
      messages = [
        ...withoutBlocks.slice(0, beforeCount),
        ...blockRows,
        ...withoutBlocks.slice(beforeCount),
      ];
    }
  }
  return messages;
}

function liveEventScope(event: WorkerEvent, meta: StreamEvent): LiveStreamMeta {
  return {
    serverEpoch: meta.serverEpoch || meta.eventEpoch,
    workerId: meta.workerId,
    generation: meta.generation,
    taskSeq: typeof meta.taskSeq === 'number' ? meta.taskSeq : undefined,
    executionSeq: typeof meta.executionSeq === 'number' ? meta.executionSeq : undefined,
    taskId: typeof meta.taskId === 'string' && meta.taskId ? meta.taskId : undefined,
    replayed: meta.replayed === true,
    turnId: event.turn_id,
    itemId: event.item_id !== undefined ? String(event.item_id) : undefined,
    finalItemId: event.final && event.item_id !== undefined
      && extractBlocks(event).some(block => block.role === 'assistant')
      ? String(event.item_id) : undefined,
    streamText: event.delta && typeof event.stream_text === 'string'
      ? event.stream_text
      : undefined,
  };
}

function foldLiveEvent(
  sessionId: string, event: WorkerEvent, before: Message[], meta: StreamEvent, scope: LiveStreamMeta,
): Message[] {
  let messages = appendEventToMessages(sessionId, event, before, meta);
  if (event.turn_id) {
    const unchanged = new Set(before);
    messages = messages.map(row => {
      if (unchanged.has(row) || row.turnId === event.turn_id) return row;
      const next = { ...row, turnId: event.turn_id };
      inheritMessageIdentity(next, row);
      return next;
    });
  }
  if (event.type === 'codex.plan' || event.type === 'codex.diff') {
    // These are replaceable turn summaries, not canonical tool/thinking
    // items. Preserve that provenance so DONE can seal them even if older
    // history needed for ordinary runtime convergence has not loaded yet.
    const kind = event.type === 'codex.plan' ? 'plan' : 'diff';
    const unchanged = new Set(before);
    messages = messages.map(row => {
      if (unchanged.has(row) || row.nativeAggregate === kind) return row;
      const next: Message = { ...row, nativeAggregate: kind };
      inheritMessageIdentity(next, row);
      return next;
    });
  }
  if (event.final) {
    const blocks = extractBlocks(event);
    const prior = new Set(before);
    // Explicit items (including a resolved delta/completion alias) must not
    // mark a same-content sibling complete. Id-less envelopes retain their
    // existing task-local block compatibility path.
    const completed = messages.filter(row => event.item_id !== undefined
      ? row.nativeItemId === String(event.item_id)
        || (!prior.has(row) && blocks.some(block => block.role === row.role))
      : blocks.some(block => block.role === row.role && block.content === row.content));
    markCompletedLiveRows(completed);
    scope.finalItemId = completed.findLast(row => row.role === 'assistant')?.nativeItemId;
  }
  return messages;
}

function appendEvent(sessionId: string, event: StreamEvent['event'], meta: StreamEvent): boolean {
  if (!event) return false;
  const store = useSessionStore.getState();
  const scope = liveEventScope(event, meta);
  // Stale events must not change transient item aliases.
  if (!store.canApplyLiveStream(sessionId, scope)) return false;
  const before = store.getLiveStreamMessages(sessionId, scope);
  if (!before.length) clearNativeTurnAliases(sessionId);
  return store.applyLiveStream(sessionId, foldLiveEvent(sessionId, event, before, meta, scope), scope);
}

function restoreLiveOutput(sessionId: string, frames: StreamEvent[], snapshot: StreamEvent): void {
  if (!Array.isArray(frames) || !frames.length) return;
  const worker = snapshot.workers?.find(row => row.sessionId === sessionId);
  if (!worker || worker.status !== 'running') return;
  const epoch = snapshot.serverEpoch || snapshot.eventEpoch;
  const cutoff = snapshot.sourceCursorEnd ?? snapshot.eventSeq;
  let lastSeq = -1;
  for (const frame of frames) {
    if (frame.sessionId !== sessionId || !frame.event || !epoch || frame.serverEpoch !== epoch
        || frame.workerId !== worker.workerId || frame.generation !== worker.generation
        || frame.executionSeq !== worker.executionSeq || frame.taskSeq !== worker.taskSeq
        || frame.taskId !== worker.taskId
        || typeof cutoff !== 'number' || typeof frame.eventSeq !== 'number'
        || frame.eventSeq <= lastSeq || frame.eventSeq > cutoff) return;
    lastSeq = frame.eventSeq;
  }
  const store = useSessionStore.getState();
  const latest = frames[frames.length - 1]!;
  const scope = liveEventScope(latest.event!, latest);
  if (typeof worker.executionHistoryStart === 'number'
      && Number.isSafeInteger(worker.executionHistoryStart)
      && worker.executionHistoryStart >= 0) {
    scope.restoredHistoryStart = worker.executionHistoryStart;
  }
  if (!store.canApplyLiveStream(sessionId, scope)) return;
  clearNativeTurnAliases(sessionId);
  let messages: Message[] = [];
  // Rebuild once at the server cut. Applying as ordinary additive frames
  // would repeat data delivered before the snapshot on the fresh socket.
  for (const frame of frames) {
    const event = frame.event!;
    const eventScope = liveEventScope(event, frame);
    messages = foldLiveEvent(sessionId, event, messages, frame, eventScope);
    if (eventScope.finalItemId) scope.finalItemId = eventScope.finalItemId;
  }
  store.applyLiveStream(sessionId, messages, scope);
}

function clearNativeTurnAliases(sessionId: string): void {
  const prefix = `${sessionId}:`;
  for (const key of nativeTurnItemAliases.keys()) {
    if (key.startsWith(prefix)) nativeTurnItemAliases.delete(key);
  }
  for (const key of nativeTurnAliasOrigins.keys()) {
    if (key.startsWith(prefix)) nativeTurnAliasOrigins.delete(key);
  }
  for (const key of nativeTurnCompleted) {
    if (key.startsWith(prefix)) nativeTurnCompleted.delete(key);
  }
  for (const key of nativeTurnOpenToolItems.keys()) {
    if (key.startsWith(prefix)) nativeTurnOpenToolItems.delete(key);
  }
  for (const key of nativeTurnAssistantItemsAfterOpenTool.keys()) {
    if (key.startsWith(prefix)) nativeTurnAssistantItemsAfterOpenTool.delete(key);
  }
}

// ── Agent 注入消息实时同步 ──
// meta-agent 的 worker_send / 订阅报告会把 user 消息写进服务端 s.history，但 WS
// 只广播 assistant 回复（worker.stream）与完成（worker.result）——user 消息前端
// 无实时来源。worker.status(running) 可能先于 history 快照可读，故在首次未合并
// 到新消息时做有界重试，覆盖落盘与 GET 的短暂竞态，同时避免无限轮询。
const agentSyncInFlight = new Set<string>();
const AGENT_SYNC_RETRY_DELAYS_MS = [50, 150, 500] as const;

function canonicalUserTailSignature(sessionId: string): string | null {
  const state = useSessionStore.getState();
  const transcript = state.sessionTranscripts[sessionId];
  if (transcript?.window.rows.size) {
    let tailOffset = -1;
    let tail: Message | undefined;
    for (const [offset, row] of transcript.window.rows) {
      if (row.role === 'user' && offset > tailOffset) {
        tailOffset = offset;
        tail = row;
      }
    }
    if (tail) {
      return JSON.stringify([
        sessionId, tailOffset, tail.messageId ?? tail.nativeItemId ?? null, tail.content,
      ]);
    }
  }

  const session = state.sessions.find((candidate) => candidate.id === sessionId);
  const history = session?.history ?? [];
  let index = -1;
  for (let cursor = history.length - 1; cursor >= 0; cursor -= 1) {
    if (history[cursor]!.role === 'user') {
      index = cursor;
      break;
    }
  }
  if (index < 0) return null;
  const offset = (session?.historyStart ?? Math.max(0, (session?.historyTotal ?? history.length) - history.length))
    + index;
  const tail = history[index]!;
  return JSON.stringify([
    sessionId, offset, tail.messageId ?? tail.nativeItemId ?? null, tail.content,
  ]);
}

function syncAgentInjectedMessage(sid: string): void {
  if (agentSyncInFlight.has(sid)) return;
  agentSyncInFlight.add(sid);
  const sync = async (): Promise<void> => {
    for (let attempt = 0; attempt <= AGENT_SYNC_RETRY_DELAYS_MS.length; attempt++) {
      if (attempt > 0) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, AGENT_SYNC_RETRY_DELAYS_MS[attempt - 1]);
        });
      }

      const beforeTail = canonicalUserTailSignature(sid);

      try {
        // Fetch once per hand-off event (plus bounded race retries) and merge
        // through the canonical offset-aware history path. This also updates a
        // background Session without touching the selected Session's viewport.
        await useSessionStore.getState().recoverSessionHistory(sid);
        const afterTail = canonicalUserTailSignature(sid);
        // A total/revision advance can describe only an older prefix becoming
        // visible (the target user row may still be racing persistence). Stop
        // retrying only once this Session's canonical user tail has changed;
        // the injected row may be followed by already-persisted assistant rows.
        // Comparison is scoped to the absolute user offset and explicit
        // message identity where available, never a global text key.
        if (afterTail !== null && afterTail !== beforeTail) {
          return;
        }
        // 当前快照没有带来新消息：注入可能仍在异步落盘，继续下一轮。
      } catch {
        // 短暂网络失败也进入下一轮；所有尝试失败后保留本地状态。
      }
    }
  };

  void sync().finally(() => {
    agentSyncInFlight.delete(sid);
  });
}
