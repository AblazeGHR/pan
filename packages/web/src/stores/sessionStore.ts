import {
  beginSessionCreation, isLocalSessionIdentity, isSessionCreating, settleSessionCreation,
  markSessionRemovedDuringCreation, wasSessionRemovedDuringCreation,
} from './sessionCreation';
import { takeHistoryPrefetch, peekHistoryPrefetch, type HistoryPrefetchContext } from '@/services/historyPagePrefetch';
import { create } from 'zustand';
import type {
  Session,
  Message,
  ApiSessionHistoryResponse,
  ApiGenericResponse,
  SettingsBody,
  RewindScope,
  StreamEvent,
  TerminalIdentity,
} from '@/types';
import {
  fetchSessions,
  fetchSessionHistory,
  rewindSessionHistory,
  createSession,
  deleteSession,
  batchDeleteSessions,
  renameSession,
  branchSession,
  reimportSession,
  setSessionWorkspaces,
  setSessionPinned as setSessionPinnedApi,
  ackSessionUnreadDone as ackSessionUnreadApi,
  reorderPinnedSessions as reorderPinnedSessionsApi,
  reportTaskManually as reportTaskManuallyApi,
  ApiRequestError,
  ManualReportRejectedError,
} from '@/services/api';
import { applyMockPinnedOrder, isMockMode } from '@/demo/mockBackend';
import { useUIStore } from '@/stores/uiStore';
import { getCreationWorkspaceIds } from '@/utils/creationWorkspace';
import { ALL_WORKSPACES, UNGROUPED_WORKSPACES } from '@/utils/sessionFilters';
import { inheritMessageIdentity } from '@/utils/messageIdentity';
import {
  canonicalHistory,
  createWindow,
  durableOffsetOf,
  isDurableRow,
  isLocalMarker,
  liveProjectionKeys,
  markDurableRow,
  markLocalMarker,
  mergeWindowPage,
  taskScopeKey,
  windowFromSession,
  windowRows,
  type HistoryPage,
  type LoadedWindow,
} from '@/stores/messageOrdering';

export interface ActiveRewind {
  jobId: string;
  sessionId: string;
  anchorText: string;
  scope: RewindScope;
  stage: string;
  status: 'running' | 'completed' | 'failed';
  error?: string | null;
  /** Original anchor, retained so a minimized job can be reopened. */
  anchorMessage?: Message;
  /** Branch session created when the rewind completed. */
  newSessionId?: string | null;
}

/** Map a backend rewind failure to a user-facing message. cbc builds its
 *  confirmation menu per checkpoint: a checkpoint without code changes only
 *  offers "Restore conversation", so a code scope is rejected at runtime. */
export function friendlyRewindError(raw: string | null | undefined, scope: RewindScope): string {
  const text = raw || '撤回失败';
  if (text.includes('could not be selected')) {
    if (scope === 3) return '该检查点没有代码变更，无法仅回滚代码';
    if (scope === 2) return '该检查点没有对话变更，无法仅回滚对话';
    return '该检查点不支持所选的回滚范围';
  }
  // Strip stacked exception-type prefixes (RuntimeError: AnchorOutOfRangeError: …)
  // — the Chinese payload behind them is what the user should read.
  return text.replace(/^([A-Za-z_]*(Error|Exception)\s*:\s*)+/, '');
}

const COMPLETED_REWIND_VISIBLE_MS = 5000;
const completedRewindTimers = new Set<string>();

function scheduleCompletedRewindRemoval(jobId: string, remove: () => void): void {
  if (!jobId || completedRewindTimers.has(jobId)) return;
  completedRewindTimers.add(jobId);
  setTimeout(() => {
    completedRewindTimers.delete(jobId);
    remove();
  }, COMPLETED_REWIND_VISIBLE_MS);
}

interface SessionStore {
  // State
  sessions: Session[];
  sessionsLoading: boolean;
  /** In-flight rewind jobs started from a message action, keyed by jobId (or a
   *  per-session pending key before the POST resolves). Multiple sessions can
   *  rewind concurrently; a session may only have one at a time. */
  activeRewinds: ActiveRewind[];
  currentSessionId: string | null;
  currentMessages: Message[];
  hasMoreMessages: boolean;
  historyLoading: boolean;
  /**
   * Explicit browser-requested task reports, keyed `${sessionId}:${messageId}`.
   * Kept in the store (not component state) so a virtualized row remount never
   * loses or restarts an in-flight report, and a second click on the same
   * block is a no-op instead of a duplicate delivery.
   */
  manualTaskReports: Record<string, ManualTaskReportEntry>;
  /** 首次进入 session 时拉取 fresh history 的进行中标志。summary=1 快照不带
   *  每条 history，selectSession 后 currentMessages 短暂为空——此时应显示转圈
   *  loading，而非「无消息」空态。与 historyLoading（loadOlderMessages 用）
   *  区分开：selectSession 故意不置 historyLoading=true（见下方注释）。 */
  initialLoading: boolean;
  historyLoadEnd: number;
  multiSelectMode: boolean;
  selectedIds: Set<string>;
  inputDrafts: Record<string, string>;
  inputDraftRevisions: Record<string, number>;
  rendering: boolean;

  // ── Internal staleness guards ──
  // Incremented on every loadSessions() start so an older in-flight response
  // can never overwrite a newer refresh.
  _loadSeq: number;
  // sessionId → monotonic sequence of that session's last WS-driven update.
  // loadSessions() snapshots this map at request time and compares per session,
  // so it only skips reverting workerStatus/workerId for sessions that WS
  // events actually freshened *while its own HTTP request was in flight*.
  _sessionWsTouchedSeq: Record<string, number>;
  /** Latest locally applied shared pin snapshot; protects in-flight list reads. */
  _pinStateTouchedSeq: number;
  _historyRefreshSeq: Record<string, number>;
  _historyPageSeq: Record<string, number>;
  /** Monotonic per-session selection request sequence; protects A→B→A. */
  _selectionSeq: Record<string, number>;
  _sessionLocalTouchedSeq: Record<string, number>;
  _sessionSettingsTouchedSeq: Record<string, number>;
  _sessionEventPatches: Record<string, Partial<Session>>;
  _deliveredQueueIds: Record<string, Set<string>>;
  _pendingQueueIds: Record<string, Set<string>>;
  liveStreamBuffers: Record<string, LiveStreamBuffer>;
  terminalWatermarks: Record<string, TerminalWatermark>;
  /** Loaded durable window + runtime-row coverage boundary, per Session. */
  sessionTranscripts: Record<string, SessionTranscript>;
  /** Latest optimistic settings mutation per Session. */
  sessionSettingMutations: Record<string, SessionSettingMutationInternal>;
  /** Authoritative server process epoch for runtime watermarks. */
  serverEpoch: string | null;
  /** After a resync boundary, unscoped stream frames are replay echoes until
   * the first task-scoped frame for that Session arrives. */
  unscopedReplayPending: Record<string, boolean>;
  /** Start offset of each Session's loaded canonical history window. */
  historyWindowStarts: Record<string, number>;

  // Actions
  loadSessions: (options?: { throwOnError?: boolean }) => Promise<void>;
  selectSession: (id: string, signal?: AbortSignal) => Promise<void>;
  /** 推进某 Session 的未读 done 已读游标（服务端落盘）。
   *  observedGeneration 为调用方实际看到的 done generation（唯一 ack 边界：
   *  后端按 max(read, observed) 单调推进，重复/延迟/重试游标幂等，永不清除
   *  其后的新 generation）；缺省取当前显示的 generation。
   *  “选择即读”“选中会话新 done 自动已读”和徽标双击共用此入口。 */
  ackSessionUnread: (id: string, observedGeneration?: number) => Promise<void>;
  refreshCurrentSessionHistory: () => Promise<void>;
  loadOlderMessages: (limit?: number, signal?: AbortSignal, searchJump?: boolean) => Promise<void>;
  hasPrefetchedOlderMessages: () => boolean;
  /** Load pages until the stable fromEnd target is present in currentMessages. */
  ensureMessageLoaded: (fromEnd: number, total: number, signal?: AbortSignal) => Promise<Message | null>;
  rewindCurrentMessage: (message: Message, scope: RewindScope) => Promise<void>;
  /**
   * Explicitly report one completed task to the Session's manager.
   * `target` carries the identity captured when the button rendered (never
   * re-read from live session state), so a late update or Session switch can
   * never re-target the click at a different task.
   */
  reportTaskManually: (
    sessionId: string,
    target: {
      taskId: string | null;
      taskSeq: number | null;
      messageId: string;
      /** Durable terminal cursor; binds a plain run whose terminal has no taskSeq. */
      resultCursor?: number;
    },
  ) => Promise<void>;
  /** Apply a session.rewind.progress WS event to the matching in-flight job. */
  applyRewindProgress: (event: StreamEvent) => void;
  /** Close the progress popup but KEEP the job running (not a cancel). */
  minimizeRewind: (jobId: string) => void;
  dismissRewind: (jobId?: string, sessionId?: string) => void;
  /** Reopen a running rewind's progress popup from the status bar. */
  openRewindProgress: (jobId: string, sessionId?: string) => Promise<void>;
  /** Apply the deferred branch jump for a completed rewind. */
  completeRewind: (jobId: string) => Promise<void>;
  /** Message the rewind confirm modal is open for, if any. Kept in the
   *  store (not in MessageBubble local state) so a message-list remount —
   *  e.g. the identity refresh rewindCurrentMessage may trigger — can never
   *  unmount the modal mid-job and hide the progress (Bug 3). */
  rewindTarget: Message | null;
  openRewind: (message: Message) => void;
  closeRewind: () => void;
  createNewSession: (
    name: string,
    workdir?: string | null,
    adapter?: string,
    sessionTemplate?: string,
    settings?: {
      prepareAgySettings?: boolean;
      nativeControl?: boolean;
      model?: string;
      permissionMode?: string;
      alwaysThinkingEnabled?: boolean;
      effort?: string;
      outputMode?: string;
      modelContextWindow?: number;
      modelAutoCompactTokenLimit?: number;
      systemPrompt?: string;
      mcpServers?: string[];
      pluginBindings?: import('@/types').PluginBinding[];
      panAccess?: import('@/types').PanAccess;
      workspaceIds?: string[];
    },
  ) => Promise<string | void>;
  removeSession: (id: string) => Promise<void>;
  removeSessions: (ids: string[], cascadeIds?: string[]) => Promise<void>;
  batchRemoveSessions: () => Promise<void>;
  rename: (id: string, name: string) => Promise<void>;
  branch: (id: string, name: string, runtime?: import('@/types').SessionRuntimeRevision) => Promise<void>;
  reimport: (id: string, activeWorkspaceId?: string, confirmationToken?: string) => Promise<void>;
  setInputDraft: (id: string, draft: string) => void;
  acceptServerEpoch: (epoch: string | null | undefined) => void;
  beginUnscopedReplay: (sessionIds: string[]) => void;
  addMessage: (msg: Message) => void;
  /** Append a terminal marker to its owning Session transcript, once per identity. */
  appendWorkerResultMarker: (
    sessionId: string,
    marker: Message,
    meta: LiveStreamMeta,
    coverage?: TerminalCoverage,
    deferUntilCoverage?: boolean,
  ) => boolean;
  appendMessages: (msgs: Message[]) => void;
  /** Append a user-side control/message to its target Session projection. */
  appendLocalMessage: (sessionId: string, msg: Message) => void;
  getLiveStreamMessages: (sessionId: string, meta?: LiveStreamMeta) => Message[];
  /** Read the current task watermark before building a stream projection. */
  canApplyLiveStream: (sessionId: string, meta: LiveStreamMeta) => boolean;
  applyLiveStream: (sessionId: string, messages: Message[], meta: LiveStreamMeta) => boolean;
  reconcileWorkerResult: (
    sessionId: string,
    event: {
      status?: string;
      cancelled?: boolean;
      result?: string;
      rawResult?: string;
      historyTerminalId?: string;
      terminalCoverage?: TerminalCoverage;
      historyEpoch?: string;
      historyRevision?: number;
    },
    meta: LiveStreamMeta,
  ) => boolean;
  applyWorkerStatus: (
    sessionId: string,
    status: string | null,
    meta: LiveStreamMeta,
    terminal?: boolean,
  ) => boolean;
  /** Merge one history page into a Session's loaded durable window. */
  applyHistoryPage: (sessionId: string, page: HistoryPage) => boolean;
  /** Converge runtime rows onto canonical history after a terminal coverage. */
  recoverSessionHistory: (sessionId: string) => Promise<void>;
  clearLiveStream: (sessionId: string) => void;
  /** Show a durably queued user message before local CLI hand-off. */
  appendQueuedMessage: (sessionId: string, item: { id: string; text: string; parts?: Message['parts'] }) => void;
  /** Update only the still-pending projection for an in-place queue edit. */
  updateQueuedMessage: (sessionId: string, item: { id: string; text: string; parts?: Message['parts'] }) => void;
  removeQueuedMessage: (sessionId: string, queueItemId: string) => void;
  /** Append user messages after the server confirms local CLI hand-off. */
  appendDeliveredMessages: (sessionId: string, msgs: Message[], meta?: LiveStreamMeta, summary?: Partial<Session>) => void;
  /** Apply settings locally first, then reconcile or roll back the exact mutation. */
  patchSessionSettings: (
    sessionId: string,
    patch: SessionSettingPatch,
    persist: (id: string, settings: SettingsBody) => Promise<Session | ApiGenericResponse>,
  ) => Promise<SessionSettingsMutationResult>;
  applySessionSnapshots: (sessions: Session[]) => void;
  updateSession: (id: string, data: Partial<Session>, preserveOnSnapshot?: boolean) => void;
  setSessionPinned: (id: string, pinned: boolean) => Promise<void>;
  reorderPinned: (ids: string[]) => Promise<void>;
  applyPinnedSnapshot: (snapshot: { pinRevision: number; sessionIds: string[] }) => boolean;
  /** 就地更新某 session 卡片：追加结果文本到 history + lastResult + historyTotal，
   *  不等 300ms 防抖全量兜底即可让「最后消息 summary」立即最新（镜像 vanilla
   *  `_applyWorkerUpdate` 的就地更新路径）。 */
  applyResultToSession: (
    id: string,
    e: { status?: string; cancelled?: boolean; result?: string; rawResult?: string },
  ) => void;
  toggleMultiSelect: (id?: string) => void;
  toggleSelection: (id: string) => void;
  exitMultiSelect: () => void;
  setRendering: (v: boolean) => void;
}

/** Monotonic sequence stamped onto `_sessionWsTouchedSeq` by updateSession().
 *  Kept outside the store because only the relative order *per session* matters
 *  (see loadSessions): a value recorded during a fetch is strictly greater than
 *  the one captured when that fetch was issued. */
let wsTouchSeq = 0;
let localTouchSeq = 0;
let settingsTouchSeq = 0;
let localMessageSeq = 0;
let pinMutationSeq = 0;
/** 同一 Session 同时只允许一个未读 ack 在途：后续触发合并进 `unreadAckWanted`
 *  并在在途请求完成后继续收敛，避免 WS 回放 / 选中路径叠加出 ack 风暴。 */
const unreadAckInFlight = new Set<string>();
/** 每个 Session 的已观察 done generation 清零意图（唯一 ack 边界）；随成功
 *  发送逐个消费，重复/延迟游标由服务端 max(read, observed) 幂等吸收。 */
const unreadAckWanted = new Map<string, number>();

/** Coerce a wire unread-done count/generation into a safe non-negative int. */
function normalizedUnreadCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.floor(value))
    : 0;
}

/**
 * Queue summary triple (queuePendingCount / queueAllLocked / queueRevision) is
 * versioned by the durable queueRevision alone — it deliberately does NOT ride
 * summaryRevision (queue mutations do not bump the projection revision), so a
 * list snapshot fetched before a queue event must not overwrite the newer WS
 * patch, and vice versa.  Equal revisions accept the incoming payload (same
 * durable state); missing versions on either side fall back to incoming.
 */
function preserveNewerQueue(current: Session, incoming: Session): Session {
  const currentRevision = current.queueRevision;
  const incomingRevision = incoming.queueRevision;
  if (typeof currentRevision !== 'number' || typeof incomingRevision !== 'number') {
    return incoming;
  }
  if (currentRevision <= incomingRevision) return incoming;
  return {
    ...incoming,
    queuePendingCount: current.queuePendingCount,
    queueAllLocked: current.queueAllLocked,
    queuePaused: current.queuePaused,
    queueRevision: currentRevision,
  };
}

/**
 * The unread-done cursor pair (generation, read generation) is a logical
 * clock: both components only grow. A snapshot or WS payload whose pair is
 * older than the local pair (e.g. a list response fetched before an ack and
 * replayed after it) must not roll the badge or the read cursor back. Equal
 * pairs accept the incoming payload — the server stays authoritative for the
 * materialized count in that case.
 */
function preserveNewerUnread(current: Session, incoming: Session): Session {
  const currentGeneration = current.unreadDoneGeneration;
  const incomingGeneration = incoming.unreadDoneGeneration;
  if (typeof currentGeneration !== 'number' || typeof incomingGeneration !== 'number') {
    return incoming;
  }
  const currentRead = normalizedUnreadCount(current.unreadDoneReadGeneration);
  const incomingRead = normalizedUnreadCount(incoming.unreadDoneReadGeneration);
  const currentIsNewer = currentGeneration > incomingGeneration
    || (currentGeneration === incomingGeneration && currentRead > incomingRead);
  if (!currentIsNewer) return incoming;
  return {
    ...incoming,
    unreadDoneCount: current.unreadDoneCount,
    unreadDoneGeneration: currentGeneration,
    unreadDoneReadGeneration: currentRead,
  };
}

// Local user rows are transient projection state, not a new persisted wire
// field.  Keep the count at which a row was created outside Zustand so an
// older history response can be distinguished from the canonical response
// that eventually contains it without adding state that every test/reset must
// know how to clear.
const localMessageOrigins = new WeakMap<Message, number>();

function queueIds(message: Message): string[] {
  return Array.isArray(message.queueItemIds)
    ? message.queueItemIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : [];
}

function deliveryKeys(message: Message): string[] {
  const values = message.deliveryKeys
    ?? (message as Message & { delivered_keys?: unknown }).delivered_keys;
  return Array.isArray(values)
    ? values.filter((key): key is string => typeof key === 'string' && key.length > 0)
    : [];
}

function canonicalQueueId(id: string): string {
  return id.startsWith('queue:') ? id.slice('queue:'.length) : id;
}

function queueIdMatches(a: string, b: string): boolean {
  return a === b || canonicalQueueId(a) === canonicalQueueId(b);
}

function queueSetMatches(ids: Set<string>, candidate: string): boolean {
  return [...ids].some((id) => queueIdMatches(id, candidate));
}

function messageShapeKey(message: Message): string {
  return `${message.role}\u0000${message.content}\u0000${JSON.stringify(message.parts ?? null)}`;
}

function clientMessageIdentityAliases(message: Message): string[] {
  return [
    ...(message.clientMessageId ? [`client:${message.clientMessageId}`] : []),
    // Steer keeps this caller token on its optimistic row as messageId. The
    // durable history row has a Pan messageId and carries the token here.
    ...(message.messageId?.startsWith('steer:')
      ? [`client:${message.messageId}`]
      : []),
  ];
}

function explicitMessageIdentity(message: Message): string[] {
  return [
    ...(message.messageId ? [`message:${message.messageId}`] : []),
    ...clientMessageIdentityAliases(message),
    ...(message.blockId ? [`block:${message.blockId}`] : []),
    ...queueIds(message).map((id) => `queue:${canonicalQueueId(id)}`),
    ...deliveryKeys(message).map((key) => `delivery:${key}`),
    ...(message.nativeItemId ? [`native:${message.nativeItemId}`] : []),
  ];
}

function hasExplicitIdentityOverlap(a: Message, b: Message): boolean {
  const bIds = new Set(explicitMessageIdentity(b));
  return explicitMessageIdentity(a).some((id) => bIds.has(id));
}

function isLocallyOwnedUserMessage(message: Message): boolean {
  return message.role === 'user'
    && (queueIds(message).length > 0
      || message.nativeItemId?.startsWith('local:user:') === true);
}

function rememberLocalMessageOrigin(message: Message, historyTotal: number): void {
  if (isLocallyOwnedUserMessage(message) && !localMessageOrigins.has(message)) {
    localMessageOrigins.set(message, Math.max(0, historyTotal));
  }
}

function copyLocalMessageOrigin(next: Message, previous: Message): void {
  const origin = localMessageOrigins.get(previous);
  if (origin !== undefined) localMessageOrigins.set(next, origin);
}

function withLocalUserIdentity(sessionId: string, message: Message): Message {
  if (message.role !== 'user') return message;
  if (queueIds(message).length > 0 || message.nativeItemId?.startsWith('local:user:')) {
    return message;
  }
  localMessageSeq += 1;
  return {
    ...message,
    nativeItemId: `local:user:${sessionId}:${localMessageSeq}`,
  };
}

const SESSION_SETTING_KEYS = [
  'model',
  'permissionMode',
  'alwaysThinkingEnabled',
  'effort',
  'outputMode',
  'modelContextWindow',
  'modelAutoCompactTokenLimit',
] as const satisfies readonly (keyof Session)[];

type SessionSettingKey = (typeof SESSION_SETTING_KEYS)[number];
export type SessionSettingPatch = Partial<Pick<Session, SessionSettingKey>>;

export interface SessionSettingMutationState {
  sequence: number;
  pending: boolean;
  patch?: SessionSettingPatch;
  error?: string | null;
}

interface SessionSettingMutationInternal extends SessionSettingMutationState {
  rollback: SessionSettingPatch;
  authoritative: SessionSettingPatch;
}

export interface SessionSettingsMutationResult {
  response: Session | ApiGenericResponse;
  applied: boolean;
  stale: boolean;
}

/** Lifecycle of one explicit task report bound to a message block. */
export interface ManualTaskReportEntry {
  /** `sending` guards concurrent clicks; `uncertain` means the request outcome
   *  is unknown (transport failure) — a retry relies on server idempotency. */
  state: 'sending' | 'sent' | 'failed' | 'uncertain';
  error?: string;
  queueItemId?: string;
  /** Task identity captured when the report was sent (audit / re-render proof). */
  taskId?: string | null;
  taskSeq?: number | null;
}

/**
 * Store key for one report: the delivery unit is the task **run**, so the same
 * run cannot start (or show) two parallel reports regardless of which block a
 * caller points at.
 */
export function manualTaskReportKey(
  sessionId: string,
  target: { taskId: string | null; taskSeq: number | null; resultCursor?: number },
): string {
  // Mirrors the server's run-identity key (`manual:{session}:{taskId|-}:{taskSeq
  // 或 rc:resultCursor}`): a plain run whose terminal has no taskSeq is keyed
  // by its durable result cursor, so two cursor-only runs can never share one
  // local entry.  Runs with a taskSeq keep the historical key shape.
  const runKey = target.taskSeq
    ?? (typeof target.resultCursor === 'number' ? `rc:${target.resultCursor}` : null);
  return `${sessionId}:${target.taskId ?? '-'}:${runKey ?? '-'}`;
}

/** Mirror bound for the client's per-task terminal index (server summary bound). */
const TERMINAL_IDENTITY_LIMIT = 16;

/**
 * Merge one terminal identity into the bounded per-task index (newest last).
 * A terminal is identified by its stable terminalKey, else by its ordered
 * cursor plus task identity, so a replayed event updates its own row instead of
 * appending a duplicate.
 */
function mergeTerminalIdentity(
  existing: TerminalIdentity[] | null | undefined,
  incoming: TerminalIdentity,
): TerminalIdentity[] {
  const rows = [...(existing ?? [])];
  const sameRow = (row: TerminalIdentity, other: TerminalIdentity): boolean => {
    if (row.terminalKey && other.terminalKey) return row.terminalKey === other.terminalKey;
    if (typeof row.resultCursor === 'number' && typeof other.resultCursor === 'number'
        && row.resultCursor !== other.resultCursor) return false;
    return (row.taskId ?? null) === (other.taskId ?? null)
      && (row.taskSeq ?? null) === (other.taskSeq ?? null);
  };
  const index = rows.findIndex((row) => sameRow(row, incoming));
  if (index >= 0) {
    rows[index] = { ...rows[index], ...incoming };
  } else {
    rows.push(incoming);
  }
  return rows.slice(-TERMINAL_IDENTITY_LIMIT);
}

export interface LiveStreamBuffer {
  serverEpoch?: string;
  workerId?: string;
  generation?: number;
  taskSeq?: number;
  executionSeq?: number;
  taskId?: string;
  replayed?: boolean;
  turnId?: string;
  itemId?: string;
  /** Explicit item in the latest completed assistant envelope of this task. */
  finalItemId?: string;
  streamText?: string;
  /** Identity of the task this buffer belongs to; scopes id-less block slots. */
  taskKey?: string;
  /** Absolute history boundary captured when this task entered running state. */
  historyStartOffset?: number;
  /** Summary prefix observed at this execution's first stream frame. */
  summaryBaseTotal?: number;
  revision: number;
  messages: Message[];
  /** Projection indexes let delta updates avoid scanning canonical history. */
  projectionIndexes?: Record<string, number>;
  /**
   * The exact row object this buffer last wrote at each projection index. A
   * cached index is only reusable while the array still holds that object;
   * a prepend/refresh/filter that shifts rows invalidates it instead of letting
   * a stale index overwrite an unrelated message.
   */
  projectionRefs?: Record<string, Message>;
  /** Background-only display cache, valid for one canonical window/runtime. */
  projectionDisplay?: Message[];
  projectionWindow?: LoadedWindow;
  projectionRuntime?: Message[];
}

/**
 * Per-Session transcript metadata: the loaded durable window (keyed by absolute
 * storage offset) plus the runtime rows that are not covered by it yet.
 *
 * `currentMessages` stays the rendered authority so unrelated structural
 * updates (a prepend by a merge, a display filter) are never silently dropped;
 * this record supplies the ordering/coverage facts that identity alone cannot:
 * offsets for pagination, and the boundary where runtime rows begin.
 */
export interface SessionTranscript {
  window: LoadedWindow;
  /** Unconverged display rows after the durable window, in insertion order. */
  runtime: Message[];
  /** Absolute offset where the runtime region starts. */
  anchorOffset: number;
  serverEpoch: string | null;
  /** Executions superseded without a result, awaiting newer canonical coverage. */
  retiredRuns?: Array<{ taskKey: string; start: number; epoch: string | null; revision: number }>;
  /** Completed task scopes awaiting their versioned canonical history page. */
  completedRuns?: Array<{
    taskKey: string;
    start: number;
    epoch: string;
    revision: number;
    precedingRevision?: number;
    historyTerminalId?: string;
    finalRow: Message;
  }>;
}

// Stable keys for runtime rows so a re-delivered live buffer replaces its own
// previous run instead of appending a second copy.
const runtimeKeys = new WeakMap<Message, string>();
const completedLiveRows = new WeakSet<Message>();
export function markCompletedLiveRows(rows: Message[]): void {
  rows.forEach(row => completedLiveRows.add(row));
}

/** Retire only provisional slots of an execution whose ownership has ended. */
function retireLiveProjection(base: SessionTranscript, buffer: Pick<LiveStreamBuffer, 'taskKey'>): SessionTranscript {
  if (!buffer.taskKey) return base;
  const prefix = `slot:${buffer.taskKey}:`;
  return { ...base, runtime: base.runtime.filter(row =>
    !runtimeKeyOf(row)?.startsWith(prefix) || completedLiveRows.has(row)) };
}

function deferRetiredProjection(base: SessionTranscript, buffer: LiveStreamBuffer): SessionTranscript {
  if (!buffer.messages.length || !buffer.taskKey) return base;
  return { ...base, retiredRuns: [...(base.retiredRuns ?? []), {
    taskKey: buffer.taskKey, start: buffer.historyStartOffset ?? base.anchorOffset,
    epoch: base.window.epoch, revision: base.window.revision,
  }] };
}

function convergeRetiredRuns(base: SessionTranscript): SessionTranscript {
  if (!base.retiredRuns?.length) return base;
  let next = base;
  const pending = base.retiredRuns.filter(run => {
    const window = base.window;
    if (window.epoch !== run.epoch || window.revision <= run.revision
        || window.start === null || window.start > run.start || window.total <= run.start) return true;
    for (let offset = run.start; offset < window.total; offset += 1) {
      if (!window.rows.has(offset)) return true;
    }
    // A newer execution proves the old one ended, but only this newer complete
    // canonical region proves what survived. Keep confirmed complete items.
    next = retireLiveProjection(next, { taskKey: run.taskKey });
    return false;
  });
  return next === base ? base : { ...next, retiredRuns: pending };
}
/** Canonical end offset proven to precede a local worker.result marker. */
const terminalMarkerCoverage = Symbol('terminalMarkerCoverage');
/** Server history boundary retained until its page has been loaded locally. */
const terminalMarkerBoundary = Symbol('terminalMarkerBoundary');
/** Resync-only marker that must wait for its canonical boundary before display. */
const terminalMarkerAwaitCoverage = Symbol('terminalMarkerAwaitCoverage');
type TerminalMarkerMessage = Message & {
  [terminalMarkerCoverage]?: { epoch: string | null; end: number };
  [terminalMarkerBoundary]?: { historyEpoch?: string; historyRevision?: number };
  [terminalMarkerAwaitCoverage]?: boolean;
};

function bindRuntimeKey(message: Message, key: string): Message {
  runtimeKeys.set(message, key);
  return message;
}

function runtimeKeyOf(message: Message): string | null {
  return runtimeKeys.get(message) ?? null;
}

/** Terminal coverage carried by `worker.result` (server.py `_publish_terminal_events`). */
export interface TerminalCoverage {
  historyEpoch?: string;
  historyRevision?: number;
  messageIds?: string[];
}

export interface LiveStreamMeta {
  serverEpoch?: string;
  lastLegalWorkerState?: string | null;
  legalOffline?: boolean;
  illegalOffline?: boolean;
  legalityDiagnostics?: Session["legalityDiagnostics"];
  workerId?: string;
  generation?: number;
  taskSeq?: number;
  executionSeq?: number;
  taskId?: string;
  /** Stable backend identity for one terminal event, including seq-less tasks. */
  terminalKey?: string;
  /** Monotonic per-Session terminal cursor used to reject delayed replays. */
  resultCursor?: number;
  /** True only for the server's reconnect replay cache, not live traffic. */
  replayed?: boolean;
  turnId?: string;
  itemId?: string;
  /** Item identity of a completed assistant envelope, scoped to this task. */
  finalItemId?: string;
  streamText?: string;
  /** Canonical offset before this execution handed its prompt to the Worker. */
  restoredHistoryStart?: number;
}

interface TerminalWatermark extends LiveStreamMeta {
  status: string;
  revision: number;
  /** Durable coverage boundary carried by `worker.result`. */
  historyEpoch?: string;
  historyRevision?: number;
}

function terminalMarkerEnd(
  window: LoadedWindow,
  marker: Message,
): number | undefined {
  const row = marker as TerminalMarkerMessage;
  const known = row[terminalMarkerCoverage];
  if (known?.epoch === window.epoch) return known.end;
  const boundary = row[terminalMarkerBoundary];
  if (!boundary?.historyEpoch || boundary.historyEpoch !== window.epoch
      || typeof boundary.historyRevision !== 'number'
      || !Number.isSafeInteger(boundary.historyRevision)
      || window.revision < boundary.historyRevision) return undefined;

  // In an unchanged history epoch, every append advances historyRevision once
  // and increases total by one. Their difference therefore identifies the
  // absolute end offset covered by this terminal result, even if its live rows
  // have already converged into history or later tasks have appended rows.
  const end = window.total - (window.revision - boundary.historyRevision);
  if (!Number.isSafeInteger(end) || end < 0 || end > window.total) return undefined;
  row[terminalMarkerCoverage] = { epoch: window.epoch, end };
  return end;
}

export function workerResultMarkerId(
  sessionId: string,
  meta: {
    terminalKey?: string;
    resultCursor?: number;
    taskSeq?: number;
    executionSeq?: number;
    taskId?: string | null;
  },
): string | undefined {
  const identity = meta.terminalKey
    ? `terminal:${meta.terminalKey}`
    : meta.resultCursor !== undefined
      ? `cursor:${meta.resultCursor}`
      : meta.taskSeq !== undefined && meta.taskId
        ? `seq:${meta.taskSeq}:task:${meta.taskId}`
        : meta.taskSeq !== undefined
          ? String(meta.taskSeq)
          : meta.taskId
            ? `task:${meta.taskId}`
            : undefined;
  return identity ? `worker.result:${sessionId}:${identity}` : undefined;
}

/**
 * Page size for interactive history requests. Kept in one place so the loaded
 * window, the lazy-load trigger and terminal recovery agree on the window.
 */
function historyPageSize(): number {
  return 50;
}

function sameWorkerGeneration(a: LiveStreamMeta, b: LiveStreamMeta): boolean {
  return Boolean(a.workerId && b.workerId && a.workerId === b.workerId
    && (a.generation === undefined || b.generation === undefined || a.generation === b.generation));
}

function isOlderMeta(incoming: LiveStreamMeta, known: LiveStreamMeta): boolean {
  if (incoming.serverEpoch && known.serverEpoch && incoming.serverEpoch !== known.serverEpoch) {
    return true;
  }
  if (incoming.generation !== undefined && known.generation !== undefined) {
    if (incoming.generation < known.generation) return true;
    if (incoming.generation > known.generation) return false;
  }
  if (incoming.workerId && known.workerId && incoming.workerId !== known.workerId) {
    return incoming.generation === undefined || known.generation === undefined
      || incoming.generation <= known.generation;
  }
  if (incoming.executionSeq !== undefined && known.executionSeq !== undefined) {
    if (incoming.executionSeq !== known.executionSeq) {
      return incoming.executionSeq < known.executionSeq;
    }
  } else if (incoming.executionSeq !== undefined) {
    // First post-upgrade execution can follow a persisted legacy terminal.
    // The backend allocates this cursor only at a new queue execution boundary.
    return false;
  } else if (known.executionSeq !== undefined && sameWorkerGeneration(incoming, known)) {
    return true;
  }
  if (incoming.taskSeq !== undefined && known.taskSeq !== undefined) {
    if (incoming.taskSeq < known.taskSeq) return true;
    if (incoming.taskSeq > known.taskSeq) return false;
    // taskSeq is the primary cursor, but a mismatched taskId at the same
    // cursor is still a foreign/replayed task.  Do not let its native alias
    // or stream row enter the current task window.
    if (incoming.taskId && known.taskId && incoming.taskId !== known.taskId) {
      return true;
    }
  }
  // Once a task-scoped frame has been accepted, an unscoped frame from the
  // same worker generation cannot prove that it belongs to a newer turn.
  // This is the small gap between a status/task boundary and adapters that
  // still emit legacy frames without taskSeq.
  if (incoming.taskSeq === undefined && known.taskSeq !== undefined
      && sameWorkerGeneration(incoming, known)) {
    return true;
  }
  if (incoming.taskId && known.taskId && incoming.taskId !== known.taskId
      && incoming.taskSeq === undefined && known.taskSeq === undefined
      && sameWorkerGeneration(incoming, known)) {
    return true;
  }
  // stream_text is cumulative.  A delayed shorter prefix (or an exact replay)
  // is stale even when its transport envelope has no monotonic cursor.
  const sameStreamTarget = Boolean(
    (incoming.itemId && known.itemId && incoming.itemId === known.itemId)
      || (incoming.turnId && known.turnId && incoming.turnId === known.turnId)
      || (!incoming.itemId && !known.itemId
        && !incoming.turnId && !known.turnId
        && sameWorkerGeneration(incoming, known)
        && (incoming.taskSeq === known.taskSeq)),
  );
  if (sameStreamTarget && incoming.streamText !== undefined
      && known.streamText !== undefined
      && known.streamText.startsWith(incoming.streamText)
      && incoming.streamText.length <= known.streamText.length) {
    return true;
  }
  return false;
}

function workerStatusMetadata(meta: LiveStreamMeta): Partial<Session> {
  return {
    ...(meta.legalityDiagnostics !== undefined ? { legalityDiagnostics: meta.legalityDiagnostics } : {}),
    ...(meta.legalOffline !== undefined ? { legalOffline: meta.legalOffline } : {}),
    ...(meta.illegalOffline !== undefined ? { illegalOffline: meta.illegalOffline } : {}),
    ...(meta.generation !== undefined ? { workerGeneration: meta.generation } : {}),
    ...(meta.taskSeq !== undefined ? { workerTaskSeq: meta.taskSeq } : {}),
    ...(meta.executionSeq !== undefined ? { workerExecutionSeq: meta.executionSeq } : {}),
    ...(meta.taskId !== undefined ? { workerTaskId: meta.taskId } : {}),
    ...(meta.lastLegalWorkerState !== undefined
      ? { lastLegalWorkerState: meta.lastLegalWorkerState } : {}),
  };
}

function isBlockedByTerminal(
  incoming: LiveStreamMeta,
  terminal: TerminalWatermark | undefined,
  status: string,
): boolean {
  if (!terminal) return false;
  if (isOlderMeta(incoming, terminal)) return true;
  if (incoming.executionSeq !== undefined && terminal.executionSeq === undefined) return false;
  if (incoming.executionSeq !== undefined && terminal.executionSeq !== undefined) {
    return status !== 'idle' && sameWorkerGeneration(incoming, terminal)
      && incoming.executionSeq <= terminal.executionSeq;
  }
  if (status === 'idle' && sameWorkerGeneration(incoming, terminal)) return false;
  if (status === 'running'
      && sameWorkerGeneration(incoming, terminal)
      && incoming.taskSeq === undefined) {
    // Running events without taskSeq cannot prove that they belong to a new
    // turn. The backend includes taskSeq on new lifecycle events; rejecting
    // this ambiguous shape is safer than resurrecting a completed turn.
    return true;
  }
  if (status === 'stream'
      && sameWorkerGeneration(incoming, terminal)
      && terminal.taskSeq !== undefined
      && incoming.taskSeq === undefined) {
    return true;
  }
  if (incoming.taskSeq !== undefined && terminal.taskSeq !== undefined
      && incoming.taskSeq <= terminal.taskSeq
      && (incoming.generation === undefined || terminal.generation === undefined
        || incoming.generation === terminal.generation)) {
    return true;
  }
  return false;
}

function valueEqual(a: unknown, b: unknown): boolean {
  return Array.isArray(a) || Array.isArray(b)
    ? JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
    : a === b;
}

function pickSessionSettings(session: Partial<Session>): SessionSettingPatch {
  const result: SessionSettingPatch = {};
  for (const key of SESSION_SETTING_KEYS) {
    if (Object.prototype.hasOwnProperty.call(session, key)) {
      result[key] = session[key] as never;
    }
  }
  return result;
}

function mergeSessionSettingPatch(
  session: Session,
  patch: SessionSettingPatch | undefined,
): Session {
  return patch && Object.keys(patch).length > 0 ? { ...session, ...patch } : session;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error || 'Failed to save settings');
}

/** Compare only fields returned by summary=1; preserve the existing object
 * reference when the server did not change any sidebar-visible value. */
function sameSessionSnapshot(previous: Session, next: Session, server: Session): boolean {
  return Object.keys(server).every((key) =>
    valueEqual(previous[key as keyof Session], next[key as keyof Session]),
  );
}

const SUMMARY_PROJECTION_FIELDS = [
  'summaryRevision', 'lastUserPreview', 'lastAssistantPreview',
  'lastDisplayPreview', 'lastMessage', 'historyTotal', 'updatedAt',
  'historyEpoch', 'historyRevision',
  'summaryHistoryRevision',
  // Execution legality is a durable Session fact, independent of live Worker
  // task cursors (a crash snapshot legitimately omits executionSeq).
  'legalOffline', 'illegalOffline', 'legalityDiagnostics',
] as const;

const SUMMARY_PREVIEW_FIELDS = [
  'lastUserPreview', 'lastAssistantPreview', 'lastDisplayPreview', 'lastMessage',
] as const;

const WORKER_SNAPSHOT_FIELDS = ['workerId', 'workerStatus', 'workerGeneration',
  'workerTaskId', 'workerTaskSeq', 'workerExecutionSeq', 'lastLegalWorkerState'] as const;

/** Worker generation/task cursors are independent of history summaryRevision. */
function preserveNewerWorker(current: Session, incoming: Session, terminal?: TerminalWatermark): Session {
  const olderGeneration = typeof current.workerGeneration === 'number'
    && typeof incoming.workerGeneration === 'number'
    && incoming.workerGeneration < current.workerGeneration;
  const cursorMeta = (session: Session): LiveStreamMeta => ({
    workerId: session.workerId ?? undefined,
    generation: session.workerGeneration ?? undefined,
    taskSeq: session.workerTaskSeq ?? undefined,
    executionSeq: session.workerExecutionSeq ?? undefined,
  });
  const olderTask = current.workerId === incoming.workerId
    && current.workerGeneration === incoming.workerGeneration
    && isOlderMeta(cursorMeta(incoming), cursorMeta(current));
  const completedTask = incoming.workerStatus === 'running' && terminal
    && sameWorkerGeneration(cursorMeta(incoming), terminal)
    && isBlockedByTerminal(cursorMeta(incoming), terminal, 'running');
  if (!olderGeneration && !olderTask && !completedTask) return incoming;
  return { ...incoming, workerId: current.workerId, workerStatus: current.workerStatus,
    workerGeneration: current.workerGeneration, workerTaskId: current.workerTaskId,
    workerTaskSeq: current.workerTaskSeq, workerExecutionSeq: current.workerExecutionSeq, lastLegalWorkerState: current.lastLegalWorkerState };
}

/** A delayed HTTP/WS snapshot must not roll a newer summary projection back. */
function preserveNewerSummary(current: Session, incoming: Session, terminal?: TerminalWatermark, summary: Partial<Session> = incoming): Session {
  const currentRevision = current.summaryRevision;
  const incomingRevision = incoming.summaryRevision;
  const summaryProvided = typeof summary.summaryRevision === 'number';
  const currentHistoryRevision = current.summaryHistoryRevision ?? current.historyRevision;
  const unchangedHistory = typeof currentHistoryRevision === 'number'
    && typeof summary.historyRevision === 'number'
    && summary.historyRevision === currentHistoryRevision;
  if (summaryProvided && typeof summary.historyRevision === 'number') {
    incoming = { ...incoming, summaryHistoryRevision: summary.historyRevision };
  }
  // A delta changes the live preview without changing the durable revision.
  // Re-reading that same immutable projection must not erase the live suffix.
  // Unversioned local writes still advance the preview normally.
  if (summaryProvided && typeof currentRevision === 'number'
      && (currentRevision === incomingRevision || unchangedHistory)) {
    incoming = { ...incoming };
    for (const field of SUMMARY_PREVIEW_FIELDS) {
      if (field in current) Object.assign(incoming, { [field]: current[field] });
    }
  }
  if (typeof currentRevision !== 'number'
      || currentRevision <= (typeof incomingRevision === 'number' ? incomingRevision : -1)) {
    return preserveNewerWorker(current, preserveNewerQueue(current, preserveNewerUnread(current, incoming)), terminal);
  }
  const preserved = { ...incoming, summaryRevision: currentRevision };
  for (const field of SUMMARY_PROJECTION_FIELDS) {
    if (field in current) Object.assign(preserved, { [field]: current[field] });
  }
  return preserveNewerWorker(current, preserveNewerQueue(current, preserveNewerUnread(current, preserved)), terminal);
}

// ── Transcript helpers ──────────────────────────────────────────────────────

/**
 * Lazily build the transcript record for a Session from its loaded history.
 * Seeded state (tests, fixtures, a Session list snapshot) has no transcript, so
 * the durable window is derived once from `history` + `historyStart/total`.
 */
function ensureTranscript(
  transcripts: Record<string, SessionTranscript> | undefined,
  session: Session,
): SessionTranscript {
  const existing = transcripts?.[session.id];
  // A versioned window is replaced only by mergeWindowPage's authoritative
  // epoch/revision comparison. Summary metadata does not carry replacement
  // rows and must never re-tag the mirrored display as a new durable window.
  if (existing && (existing.window.epoch || !transcriptIsStale(existing, session))) return existing;
  return {
    window: windowFromSession(session),
    runtime: [],
    anchorOffset: session.historyTotal ?? (session.history?.length ?? 0),
    serverEpoch: null,
  };
}

/**
 * A transcript is stale when the Session's canonical projection cannot be a
 * continuation of the window it was built from: the epoch changed, or the row
 * count shrank in an unversioned snapshot (legacy fixtures and compatibility).
 * Versioned windows retain their offsets within an epoch; a delayed summary
 * count is not a history replacement boundary.
 */
function transcriptIsStale(transcript: SessionTranscript, session: Session): boolean {
  if (session.historyEpoch && transcript.window.epoch
      && session.historyEpoch !== transcript.window.epoch) return true;
  // A summary can lag a history response while a background Worker finishes.
  // Within a known epoch, a smaller summary count cannot invalidate durable
  // offsets or promote the mirrored runtime rows into canonical history.
  const sameKnownEpoch = Boolean(session.historyEpoch && transcript.window.epoch
    && session.historyEpoch === transcript.window.epoch);
  if (!sameKnownEpoch && typeof session.historyTotal === 'number'
      && session.historyTotal < transcript.window.total) return true;
  return false;
}

/**
 * Compatibility between an unconverged runtime row and the canonical row that
 * occupies the next expected storage offset.
 *
 * Provider rows carry no block id (the real CBC/Codex text shape), so the only
 * available signal is the role plus the authoritative body. A different role
 * means the canonical row is a *different* message the client never saw (an
 * agent-injected user row, a tool row) and must be inserted before the runtime
 * row instead of replacing it. Within one role the canonical body is
 * authoritative (it may be the finalized, longer or shorter version of the same
 * block). Deliberately never used to match rows *across* tasks.
 */
function normalizedToolContent(content: string): string | undefined {
  const open = content.indexOf('(');
  if (open <= 0 || !content.endsWith(')')) return undefined;
  try {
    const input = JSON.parse(content.slice(open + 1, -1)) as unknown;
    const sortObjectKeys = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(sortObjectKeys);
      if (value !== null && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([key, child]) => [key, sortObjectKeys(child)]));
      }
      return value;
    };
    return `${content.slice(0, open)}(${JSON.stringify(sortObjectKeys(input))})`;
  } catch {
    // Some adapters truncate very large tool inputs for display. Preserve the
    // exact-content path for those rows instead of guessing their identity.
    return undefined;
  }
}

function runtimeRowCompatible(runtimeRow: Message, durableRow: Message): boolean {
  if (runtimeRow.role !== durableRow.role) return false;
  // Equal bodies cannot bridge two explicitly different provider items.
  if (runtimeRow.nativeItemId && durableRow.nativeItemId
      && runtimeRow.nativeItemId !== durableRow.nativeItemId) return false;
  if (runtimeRow.blockId && durableRow.blockId
      && runtimeRow.blockId !== durableRow.blockId) return false;
  if (runtimeRow.content === durableRow.content) return true;
  // Tool content is a display projection of structured JSON input. Providers
  // serialize the same object with different whitespace/Unicode escaping, so
  // exact string comparison can break alignment here and make every later
  // row in the task appear a second time after history recovery.
  if (runtimeRow.role === 'tool') {
    const runtimeTool = normalizedToolContent(runtimeRow.content);
    const durableTool = normalizedToolContent(durableRow.content);
    if (runtimeTool !== undefined && runtimeTool === durableTool) return true;
  }
  // A role-only match is unsafe: two adjacent assistant/thinking/tool rows
  // from different tasks can have different bodies at the same offset.  The
  // final result/history convergence path supplies the authoritative body; a
  // non-identical runtime row may only consume it when the provider/canonical
  // identity explicitly agrees.
  return explicitIdentityOf(runtimeRow).some((identity) =>
    explicitIdentityOf(durableRow).includes(identity));
}

/**
 * Project the display from the durable window plus the runtime region.
 *
 * The runtime region is aligned against the canonical rows that start at
 * `anchorOffset`: a runtime row consumes the next canonical row when they are
 * role-compatible, and any incompatible canonical row the server appended in
 * between is emitted as its own row *before* it. Runtime rows with no canonical
 * counterpart yet (the in-flight tail) are emitted after every canonical row
 * the server already knows, and canonical rows past the aligned prefix follow.
 * Display markers keep their exact runtime position, which is what anchors a
 * DONE row inside its own task.
 */
function alignedLiveBufferStart(
  transcript: SessionTranscript,
  buffer: LiveStreamBuffer | undefined,
): number | undefined {
  if (!buffer?.taskKey || buffer.messages.length === 0) return undefined;
  const taskPrefix = `slot:${buffer.taskKey}:`;
  const taskRows = transcript.runtime.filter((row) =>
    runtimeKeyOf(row)?.startsWith(taskPrefix),
  );
  if (taskRows.length !== buffer.messages.length) return undefined;
  if (!taskRows.every((row, index) =>
    row.role === buffer.messages[index]!.role
      && row.content === buffer.messages[index]!.content,
  )) return undefined;

  const taskRuntimeIndexes = transcript.runtime.flatMap((row, index) =>
    runtimeKeyOf(row)?.startsWith(taskPrefix) ? [index] : [],
  );
  const taskRuntimeStart = taskRuntimeIndexes[0]!;
  const beforeTask = transcript.runtime.slice(0, taskRuntimeStart);
  // A local/queued user row immediately before the live turn belongs in the
  // same canonical run. Earlier unconverged task rows make a wider re-anchor
  // ambiguous, so retain the ordinary projection in that case.
  if (beforeTask.some((row) => !isLocalMarker(row) && row.role !== 'user')) {
    return undefined;
  }
  const runtimePrefix = beforeTask.filter((row) => !isLocalMarker(row));
  const expected = [...runtimePrefix, ...buffer.messages];
  const prefixLength = runtimePrefix.length;
  const taskStart = buffer.historyStartOffset ?? transcript.anchorOffset;
  const minimumStart = Math.max(
    transcript.window.start ?? 0,
    taskStart - prefixLength,
  );
  const maximumStart = (transcript.window.end ?? transcript.window.total) - expected.length;
  const matches: number[] = [];
  for (let start = minimumStart; start <= maximumStart; start += 1) {
    let matchesRun = true;
    for (let index = 0; index < expected.length; index += 1) {
      const durable = transcript.window.rows.get(start + index);
      if (!durable || !runtimeRowCompatible(expected[index]!, durable)) {
        matchesRun = false;
        break;
      }
      // A same-text row from an earlier turn must not be mistaken for this
      // active task. Its persisted response cannot precede the task boundary.
      if (index >= prefixLength && start + index < taskStart) {
        matchesRun = false;
        break;
      }
    }
    if (matchesRun) matches.push(start);
  }
  return matches.length === 1 ? matches[0] : undefined;
}

/**
 * A completed task can stream its native items in a different order from the
 * final history page. Match only the runtime run ending at that task's result
 * marker, starting at the next unconsumed absolute history offset. Every
 * runtime row needs a distinct canonical counterpart before this run can be
 * replaced; an unseen user row is a task boundary, not a match to skip past.
 */
function coveredTerminalRunEnd(
  window: LoadedWindow,
  startOffset: number,
  rows: Message[],
): number | undefined {
  if (rows.length === 0) return undefined;
  const used = new Set<number>();
  const limit = window.end ?? window.total;
  let end = startOffset;
  for (const row of rows) {
    let matched = -1;
    for (let offset = startOffset; offset < limit; offset += 1) {
      const durable = window.rows.get(offset);
      if (!durable) break;
      if (!used.has(offset) && runtimeRowCompatible(row, durable)) {
        matched = offset;
        break;
      }
    }
    if (matched < 0) return undefined;
    used.add(matched);
    end = Math.max(end, matched + 1);
  }
  for (let offset = startOffset; offset < end; offset += 1) {
    const durable = window.rows.get(offset);
    if (!durable || (durable.role === 'user' && !used.has(offset))) return undefined;
  }
  return end;
}

/** Only a complete, versioned task region may replace transient provider items.
 * Missing native items are legitimate: Codex's final history need not retain
 * every progress/thinking notification sent over the live stream.
 */
function convergeCompletedRuns(transcript: SessionTranscript): SessionTranscript {
  if (!transcript.completedRuns?.length) return transcript;
  const { window } = transcript;
  const covered = new Set<string>();
  const representedRows = new Set<Message>();
  let loadedIdentities: Set<string> | undefined;
  let recoveredAnchorOffset = transcript.anchorOffset;
  const pending = transcript.completedRuns.filter((run) => {
    if (run.epoch !== window.epoch || window.revision < run.revision) return true;
    // Same append/revision invariant as terminalMarkerEnd. Later tasks must
    // not expand the completed task's durable boundary.
    const end = window.total - (window.revision - run.revision);
    const precedingEnd = run.precedingRevision === undefined
      ? run.start
      : window.total - (window.revision - run.precedingRevision);
    let start = Math.min(run.start, precedingEnd);
    if (!Number.isSafeInteger(start) || start < 0
        || !Number.isSafeInteger(end) || end <= start || end > window.total) return true;
    const recoveringBoundary = window.start !== null && start < window.start;
    if (recoveringBoundary) {
      // Running can arrive before the first history/list response, recording
      // an unknown boundary as zero. Do not demand every older history row:
      // an explicit final-item identity at this versioned end, plus a loaded
      // user boundary, proves a bounded canonical region for the sealed run.
      // Without either proof retain the runtime (including paginated tails).
      const last = window.rows.get(end - 1);
      const finalIds = explicitIdentityOf(run.finalRow);
      let finalOffset = end - 1;
      if (last?.kind === 'terminal' && last.messageId === run.historyTerminalId
          && last.terminal?.status === 'done' && last.terminal.anchorMessageId) {
        // Current history ends with a durable terminal, not the assistant.
        // Its exact result-referenced ID and anchor bind the final native
        // item without inferring a match from body text or list position.
        const anchors = [...window.rows.entries()].filter(([offset, row]) =>
          offset >= window.start! && offset < end - 1
          && row.role === 'assistant' && row.messageId === last.terminal!.anchorMessageId);
        if (anchors.length !== 1) return true;
        finalOffset = anchors[0]![0];
      }
      const final = window.rows.get(finalOffset);
      if (!final || final.role !== 'assistant' || !finalIds.length
          || !explicitIdentityOf(final).some(id => finalIds.includes(id))) return true;
      let boundary: number | undefined;
      for (let offset = finalOffset - 1; offset >= window.start!; offset -= 1) {
        const row = window.rows.get(offset);
        if (!row) return true;
        if (row.role === 'user') {
          boundary = offset;
          break;
        }
      }
      if (boundary === undefined) return true;
      start = boundary;
    }
    let hasFinal = false;
    for (let offset = start; offset < end; offset += 1) {
      const row = window.rows.get(offset);
      if (!row) return true;
      if (row.role === 'assistant' && runtimeRowCompatible(run.finalRow, row)) hasFinal = true;
    }
    if (!hasFinal) return true;
    if (recoveringBoundary) {
      recoveredAnchorOffset = Math.max(recoveredAnchorOffset, end);
      loadedIdentities = new Set([...window.rows.entries()].flatMap(([offset, row]) =>
        offset >= start && offset < end
          ? explicitIdentityOf(row).map(id => `${row.role}\0${id}`) : []));
      const prefix = `slot:${run.taskKey}:`;
      let unrepresented = false;
      for (const row of transcript.runtime) {
        if (!runtimeKeyOf(row)?.startsWith(prefix)) continue;
        const emptyThinking = row.role === 'thinking' && !row.content.trim()
          && (!row.parts?.length || row.parts.every(part => part.type === 'text' && !part.text.trim()));
        if (emptyThinking || explicitIdentityOf(row).some(id => loadedIdentities!.has(`${row.role}\0${id}`))) {
          representedRows.add(row);
        } else {
          // A mid-turn user/Steer boundary cannot prove earlier nonempty
          // runtime absent from this page. Keep it until older history loads.
          unrepresented = true;
        }
      }
      if (unrepresented) return true;
    }
    covered.add(`slot:${run.taskKey}:`);
    return false;
  });
  if (covered.size === 0 && representedRows.size === 0) return transcript;
  const prefixes = [...covered];
  return {
    ...transcript,
    anchorOffset: recoveredAnchorOffset,
    completedRuns: pending,
    runtime: transcript.runtime.filter((row) => {
      if (representedRows.has(row)) return false;
      const key = runtimeKeyOf(row);
      return key === null || !prefixes.some((prefix) => key.startsWith(prefix));
    }),
  };
}

function projectTranscript(
  transcript: SessionTranscript,
  liveBuffer?: LiveStreamBuffer,
): Message[] {
  const { window, runtime } = transcript;
  // Session summary metadata may advance past the canonical rows while a
  // background task is streaming. If this task's complete runtime block run
  // now exists in history, start projection at that run so its live copies
  // converge onto the canonical objects instead of being appended after them.
  const anchorOffset = alignedLiveBufferStart(transcript, liveBuffer)
    ?? transcript.anchorOffset;
  const ordered = [...window.rows.entries()].sort((a, b) => a[0] - b[0]);
  // A canonical row can move ahead of a still-streaming tool row. Keep an
  // explicit identity lookup so the matching runtime row can be discarded
  // even after the ordinary in-order alignment has stopped.
  const canonicalIds = new Map<string, number | null>();
  if (runtime.length > 0) {
    const runtimeIds = new Set(runtime.flatMap((row) =>
      explicitIdentityOf(row).map((id) => `${row.role}\0${id}`)));
    for (const [offset, row] of ordered) {
      for (const id of explicitIdentityOf(row)) {
        const key = `${row.role}\0${id}`;
        if (!runtimeIds.has(key)) continue;
        canonicalIds.set(key, canonicalIds.has(key) ? null : offset);
      }
    }
  }
  // Older Pan history rows have no provider/Steer identity. For just the
  // current live task and locally owned users, an exact, unique body in their
  // bounded canonical region can bridge those rows after an order mismatch.
  // Never use this fallback across tasks or when either side is ambiguous.
  const taskPrefix = liveBuffer?.taskKey ? `slot:${liveBuffer.taskKey}:` : null;
  const legacyEligible = (row: Message): boolean => (
    (isLocallyOwnedUserMessage(row) && localMessageOrigins.has(row))
    || ((row.role === 'assistant' || row.role === 'thinking')
      && Boolean(row.nativeItemId && taskPrefix
        && runtimeKeyOf(row)?.startsWith(taskPrefix)))
  );
  const legacyKey = (row: Message): string => `${row.role}\0${row.content}`;
  const legacyRuntimeCounts = new Map<string, number>();
  for (const row of runtime) {
    if (!legacyEligible(row)) continue;
    const key = legacyKey(row);
    legacyRuntimeCounts.set(key, (legacyRuntimeCounts.get(key) ?? 0) + 1);
  }
  const legacyCanonicalOffsets = new Map<string, number[]>();
  if (legacyRuntimeCounts.size > 0) {
    for (const [offset, row] of ordered) {
      if (row.nativeItemId || !['user', 'assistant', 'thinking'].includes(row.role)) continue;
      const key = legacyKey(row);
      if (!legacyRuntimeCounts.has(key)) continue;
      const offsets = legacyCanonicalOffsets.get(key) ?? [];
      offsets.push(offset);
      legacyCanonicalOffsets.set(key, offsets);
    }
  }
  const display: Message[] = [];
  const terminalMarkersByEnd = new Map<number, Message[]>();
  const anchoredTerminalMarkers = new Set<Message>();
  const emittedTerminalMarkers = new Set<Message>();
  const outsideLoadedMarkers = new Set<Message>();
  for (const row of runtime) {
    if (!isLocalMarker(row) || !row.nativeItemId?.startsWith('worker.result:')) continue;
    const end = terminalMarkerEnd(window, row);
    if (end === undefined) {
      if ((row as TerminalMarkerMessage)[terminalMarkerAwaitCoverage]) {
        outsideLoadedMarkers.add(row);
      }
      continue;
    }
    if (window.start !== null && end < window.start) {
      // Its owning history rows are outside this loaded page. Keep the marker
      // in the Session runtime, but do not display it at the unrelated tail.
      outsideLoadedMarkers.add(row);
      continue;
    }
    const represented = end === window.start || end === window.end
      || window.rows.has(end) || window.rows.has(end - 1);
    if (!represented) {
      if ((row as TerminalMarkerMessage)[terminalMarkerAwaitCoverage]) {
        outsideLoadedMarkers.add(row);
      }
      continue;
    }
    const markers = terminalMarkersByEnd.get(end) ?? [];
    markers.push(row);
    terminalMarkersByEnd.set(end, markers);
    anchoredTerminalMarkers.add(row);
  }
  const pushTerminalMarkersAt = (end: number): void => {
    const markers = terminalMarkersByEnd.get(end);
    if (!markers) return;
    display.push(...markers);
    markers.forEach((marker) => emittedTerminalMarkers.add(marker));
    terminalMarkersByEnd.delete(end);
  };
  const emitted = new Set<number>();
  const pushCanonicalRow = (offset: number, message: Message): void => {
    pushTerminalMarkersAt(offset);
    display.push(message);
    emitted.add(offset);
    pushTerminalMarkersAt(offset + 1);
  };
  if (window.start !== null && window.start < anchorOffset) {
    pushTerminalMarkersAt(window.start);
  }
  for (const [offset, message] of ordered) {
    if (offset >= anchorOffset) break;
    pushCanonicalRow(offset, message);
  }
  pushTerminalMarkersAt(anchorOffset);
  let next = anchorOffset;
  let aligned = true;
  for (let index = 0; index < runtime.length; index += 1) {
    const row = runtime[index]!;
    if (anchoredTerminalMarkers.has(row) || outsideLoadedMarkers.has(row)) continue;
    // Result markers bound a single completed turn. Once its whole runtime
    // run is durable, show canonical order and keep the marker after that run.
    // This also advances the offset before the next turn, so identical text in
    // two separate tasks cannot consume one history row twice.
    if (aligned && (index === 0 || isLocalMarker(runtime[index - 1]!))
        && !isLocalMarker(row)) {
      const markerIndex = runtime.findIndex((candidate, candidateIndex) =>
        candidateIndex > index && isLocalMarker(candidate)
          && candidate.nativeItemId?.startsWith('worker.result:') === true,
      );
      if (markerIndex >= 0) {
        const run = runtime.slice(index, markerIndex);
        if (run.every((candidate) => !isLocalMarker(candidate))) {
          const coveredEnd = coveredTerminalRunEnd(window, next, run);
          if (coveredEnd !== undefined) {
            for (let offset = next; offset < coveredEnd; offset += 1) {
              pushCanonicalRow(offset, window.rows.get(offset)!);
            }
            const marker = runtime[markerIndex]!;
            if (!anchoredTerminalMarkers.has(marker)) {
              (marker as TerminalMarkerMessage)[terminalMarkerCoverage] = {
                epoch: window.epoch,
                end: coveredEnd,
              };
              display.push(marker);
              emittedTerminalMarkers.add(marker);
            }
            next = coveredEnd;
            index = markerIndex;
            continue;
          }
        }
      }
    }
    if (isLocalMarker(row)) {
      // When the ordinary ordered projection has consumed this task's runtime
      // rows, the next canonical offset is the marker's durable boundary too.
      // Record it even when an earlier canonical user row preceded the task:
      // coveredTerminalRunEnd intentionally rejects crossing that user row,
      // but the sequential alignment above has already accounted for it.
      const knownCoverage = (row as TerminalMarkerMessage)[terminalMarkerCoverage];
      if (aligned && next > anchorOffset
          && row.nativeItemId?.startsWith('worker.result:')
          && knownCoverage?.epoch !== window.epoch) {
        (row as TerminalMarkerMessage)[terminalMarkerCoverage] = {
          epoch: window.epoch,
          end: next,
        };
      }
      const coverage = (row as TerminalMarkerMessage)[terminalMarkerCoverage];
      if (aligned && coverage?.epoch === window.epoch && coverage.end >= next) {
        let fullyLoaded = true;
        for (let offset = next; offset < coverage.end; offset += 1) {
          if (!window.rows.has(offset)) { fullyLoaded = false; break; }
        }
        if (fullyLoaded) {
          for (let offset = next; offset < coverage.end; offset += 1) {
            pushCanonicalRow(offset, window.rows.get(offset)!);
          }
          next = coverage.end;
        }
      }
      if (!emittedTerminalMarkers.has(row)) display.push(row);
      continue;
    }
    const canonicalOffset = explicitIdentityOf(row)
      .map((id) => canonicalIds.get(`${row.role}\0${id}`))
      .find((offset): offset is number => offset !== undefined && offset !== null
        && window.rows.get(offset)?.role === row.role);
    const legacyMinimum = row.role === 'user'
      ? Math.max(0, (localMessageOrigins.get(row) ?? 0) - 1)
      : liveBuffer?.historyStartOffset;
    const legacyOffsets = legacyEligible(row)
      && legacyRuntimeCounts.get(legacyKey(row)) === 1
      && legacyMinimum !== undefined
      ? (legacyCanonicalOffsets.get(legacyKey(row)) ?? []).filter((offset) =>
          offset >= legacyMinimum
          && (!row.messageId || !window.rows.get(offset)?.messageId
            || window.rows.get(offset)?.messageId?.startsWith('legacy:')))
      : [];
    const legacyOffset = legacyOffsets.length === 1 ? legacyOffsets[0] : undefined;
    if ((canonicalOffset !== undefined && (!aligned || canonicalOffset < next))
        || (canonicalOffset === undefined && legacyOffset !== undefined
          && (!aligned || legacyOffset < next))) {
      // The canonical row is already in the prefix, or will be emitted in the
      // remaining canonical tail. It represents this exact runtime item even
      // when another item changed their relative order.
      continue;
    }
    if (aligned) {
      let matched = -1;
      for (;;) {
        const durable = window.rows.get(next);
        if (!durable) break;
        if (runtimeRowCompatible(row, durable)) {
          matched = next;
          break;
        }
        // A canonical row the client never streamed (agent/user/tool injection)
        // belongs before this runtime row.
        pushCanonicalRow(next, durable);
        next += 1;
      }
      if (matched >= 0) {
        pushCanonicalRow(matched, window.rows.get(matched)!);
        next = matched + 1;
        continue;
      }
      aligned = false;
    }
    display.push(row);
  }
  for (const [offset, message] of ordered) {
    if (offset >= anchorOffset && !emitted.has(offset)) pushCanonicalRow(offset, message);
  }
  if (window.end !== null) pushTerminalMarkersAt(window.end);
  return anchorHistoryTerminals(display);
}

/** A failed run's own native error text also arrives as assistant prose.
 * Only the exact same execution's anchor row may fold into its red card: the
 * terminal's own anchor identity plus a byte-identical native detail. */
function isNativeTerminalErrorEcho(row: Message, attached: Message[]): boolean {
  if (row.kind === 'terminal' || row.role !== 'assistant') return false;
  if (typeof row.content !== 'string' || !row.content) return false;
  return attached.some(candidate => {
    const terminal = candidate.terminal;
    if (!terminal || terminal.status !== 'error') return false;
    const detail = terminal.error;
    if (!detail || typeof detail.message !== 'string' || detail.message !== row.content) return false;
    const source = typeof detail.source === 'string' ? detail.source : '';
    if (!source.startsWith('cli.') && !source.startsWith('codex_')) return false;
    return terminal.anchorMessageId === row.messageId;
  });
}

/** Fixed server anchors beat frame arrival order, including late old results.
 * Missing/paged-out anchors keep an independent row at its canonical offset.
 * Never infer an anchor from whichever message happens to be last. */
export function anchorHistoryTerminals(rows: Message[]): Message[] {
  const anchors = new Set(rows.filter(row => row.kind !== 'terminal').map(row => row.messageId));
  const events = new Map<string, Message[]>();
  const seen = new Set<string>();
  const result: Message[] = [];
  for (const row of rows) {
    const terminal = row.terminal;
    if (row.kind !== 'terminal' || !terminal) continue;
    if (seen.has(terminal.eventId)) continue;
    seen.add(terminal.eventId);
    if (terminal.anchorMessageId && anchors.has(terminal.anchorMessageId)) {
      const group = events.get(terminal.anchorMessageId) ?? [];
      group.push(row);
      events.set(terminal.anchorMessageId, group);
    }
  }
  seen.clear();
  for (const row of rows) {
    if (row.kind === 'terminal' && row.terminal) {
      if (seen.has(row.terminal.eventId)) continue;
      seen.add(row.terminal.eventId);
      if (row.terminal.anchorMessageId && anchors.has(row.terminal.anchorMessageId)) continue;
    }
    const attached = row.messageId ? (events.get(row.messageId) ?? []) : [];
    if (!isNativeTerminalErrorEcho(row, attached)) result.push(row);
    if (row.messageId) result.push(...attached.sort(
      (a, b) => a.terminal!.order - b.terminal!.order));
  }
  return result;
}

function withTranscript(
  state: SessionStore,
  sessionId: string,
  transcript: SessionTranscript,
): { sessionTranscripts: Record<string, SessionTranscript> } {
  return {
    sessionTranscripts: { ...state.sessionTranscripts, [sessionId]: transcript },
  };
}

/** Keep `Session.history` as the canonical (marker-free) projection. */
function mirrorHistory(
  sessions: Session[],
  sessionId: string,
  display: Message[],
): Session[] {
  const canonical = canonicalHistory(display);
  return sessions.map((session) => session.id === sessionId
    ? { ...session, history: canonical }
    : session);
}

function sessionOf(state: SessionStore, sessionId: string): Session | undefined {
  return state.sessions.find((session) => session.id === sessionId);
}

function explicitIdentityOf(message: Message): string[] {
  return [
    ...(message.messageId ? [`message:${message.messageId}`] : []),
    ...clientMessageIdentityAliases(message),
    ...(message.blockId ? [`block:${message.blockId}`] : []),
    ...queueIds(message).map((id) => `queue:${canonicalQueueId(id)}`),
    ...deliveryKeys(message).map((key) => `delivery:${key}`),
    ...(message.nativeItemId ? [`native:${message.nativeItemId}`] : []),
  ];
}

interface LiveProjection {
  display: Message[];
  indexes: Record<string, number>;
  refs: Record<string, Message>;
  appended: number;
}

/**
 * A persisted hand-off receipt can trail its first stream frames. Place only
 * the input identified by that receipt ahead of the matching execution.
 */
function placeDeliveredInput(
  rows: Message[], incoming: Message[], buffer: LiveStreamBuffer | undefined,
  meta: LiveStreamMeta | undefined,
): Message[] {
  if (!buffer || meta?.executionSeq === undefined
      || buffer.executionSeq !== meta.executionSeq
      || !meta.workerId || buffer.workerId !== meta.workerId
      || meta.generation === undefined || buffer.generation !== meta.generation) return rows;
  const prefix = `slot:${buffer.taskKey}:`;
  const first = rows.findIndex(row => runtimeKeyOf(row)?.startsWith(prefix));
  if (first < 0) return rows;
  const moving = new Set(rows.slice(first + 1).filter(row =>
    row.role === 'user' && !isDurableRow(row)
      && incoming.some(message => hasExplicitIdentityOverlap(row, message))));
  if (moving.size === 0) return rows;
  // Only a proven input for this execution crosses its live rows. Steer and
  // unrelated queue arrivals retain their interleaving and canonical offsets.
  return [...rows.slice(0, first), ...moving,
    ...rows.slice(first).filter(row => !moving.has(row))];
}

/**
 * Project one task's full live row list onto the rendered transcript.
 *
 * Rows are matched, in order of preference, by (1) a cached index that is still
 * occupied by the exact row we last wrote there, (2) the previous buffer's own
 * row object (survives an unrelated prepend), (3) explicit provider identity.
 * A body-text match is never used. Anything unmatched is appended, so a row is
 * never written over an unrelated message and two tasks can emit the same text.
 */
function projectLiveRows(
  current: Message[],
  previousBuffer: LiveStreamBuffer | undefined,
  taskKey: string,
  rows: Message[],
  durableTailStart: number,
): LiveProjection {
  let display = current.slice();
  const indexes: Record<string, number> = {};
  const refs: Record<string, Message> = {};
  const usedTargetIndexes = new Set<number>();
  const targetIndexes: number[] = [];
  const targetRefs: Message[] = [];
  let appended = 0;
  for (const [slot, live] of rows.entries()) {
    const keys = liveProjectionKeys(live, { taskKey, slot });
    const previousRow = previousBuffer?.messages[slot];
    const previousKeys = previousRow
      ? liveProjectionKeys(previousRow, {
          taskKey: previousBuffer?.taskKey ?? taskKey,
          slot,
        })
      : [];
    let targetIndex = -1;
    const sameTask = previousBuffer?.taskKey === taskKey;
    const explicit = explicitIdentityOf(live);
    // The previous buffer's keys are only meaningful inside the same task: a
    // new task must never reuse the old task's slot, or its first block would
    // overwrite the previous answer.
    if (targetIndex < 0) for (const key of sameTask ? [...keys, ...previousKeys] : keys) {
      const cached = previousBuffer?.projectionIndexes?.[key];
      if (cached === undefined || cached < 0 || cached >= display.length) continue;
      const row = display[cached]!;
      const sameIdentity = explicitIdentityOf(row).some((identity) =>
        explicitIdentityOf(live).includes(identity));
      if (row.role !== live.role && !sameIdentity) continue;
      const durableOffset = durableOffsetOf(row);
      const canonicalizedPreviousRow = sameTask
        && previousRow !== undefined
        && durableOffset !== undefined
        && durableOffset >= durableTailStart
        && row.role === previousRow.role
        && row.content === previousRow.content;
      if (previousBuffer?.projectionRefs?.[key] !== row && !canonicalizedPreviousRow) continue;
      if (usedTargetIndexes.has(cached)) continue;
      targetIndex = cached;
      break;
    }
    if (targetIndex < 0 && previousRow && sameTask) {
      // The previous row object is still in the array (an older page was
      // prepended, so its index moved). Locate it by object identity.
      const found = display.indexOf(previousRow);
      if (found >= 0 && display[found]!.role === live.role
          && !usedTargetIndexes.has(found)) targetIndex = found;
    }
    if (targetIndex < 0 && sameTask) {
      // A history projection may have moved or cloned the row while leaving
      // its task-local ownership key intact. The cached index then points at
      // the newly inserted durable row, and object identity no longer finds
      // the live row. Search only for this task's key before appending.
      const keyed = display.flatMap((candidate, index) =>
        !usedTargetIndexes.has(index)
          && candidate.role === live.role
          && keys.includes(runtimeKeyOf(candidate) ?? '')
          ? [index]
          : [],
      );
      if (keyed.length === 1) targetIndex = keyed[0]!;
    }
    if (targetIndex < 0 && sameTask && explicit.length === 0) {
      // Id-less adapters can introduce earlier blocks in a final envelope and
      // move the already-streamed assistant to a later slot. Reuse its prior
      // task-local slot only when there is exactly one role/content-prefix
      // candidate in the previous buffer.
      const priorSlots = previousBuffer!.messages.flatMap((candidate, slot) =>
        explicitIdentityOf(candidate).length === 0
          && candidate.role === live.role
          && (candidate.content.startsWith(live.content)
            || live.content.startsWith(candidate.content))
          ? [slot]
          : [],
      );
      if (priorSlots.length === 1) {
        const priorSlot = priorSlots[0]!;
        const prior = previousBuffer!.messages[priorSlot]!;
        const priorKeys = liveProjectionKeys(prior, { taskKey, slot: priorSlot });
        for (const key of priorKeys) {
          const cached = previousBuffer!.projectionIndexes?.[key];
          if (cached === undefined || cached < 0 || cached >= display.length) continue;
          const row = display[cached]!;
          if (row.role !== prior.role || usedTargetIndexes.has(cached)) continue;
          const refMatches = previousBuffer!.projectionRefs?.[key] === row;
          const offset = durableOffsetOf(row);
          const durableMatches = offset !== undefined
            && offset >= durableTailStart
            && row.role === prior.role
            && row.content === prior.content;
          if (refMatches || durableMatches) {
            targetIndex = cached;
            break;
          }
        }
      }
    }
    if (targetIndex < 0 && previousRow && sameTask) {
      // A history refresh can replace the exact live row at its canonical
      // offset with a new Message object that has messageId instead of the
      // provider's nativeItemId. Rebind only when the durable row is adjacent
      // to this task's runtime boundary and exactly equals the prior row for
      // this task slot. The boundary may sit before or after the canonical
      // write depending on which Session summary the browser last saw. This is
      // a scoped identity bridge, not a transcript body-text dedupe.
      const canonicalMatches = display.flatMap((candidate, index) => {
        const offset = durableOffsetOf(candidate);
        return !usedTargetIndexes.has(index)
          && offset !== undefined
          && offset >= durableTailStart
          && candidate.role === previousRow.role
          && candidate.content === previousRow.content
          ? [index]
          : [];
      });
      if (canonicalMatches.length === 1) targetIndex = canonicalMatches[0]!;
    }
    if (targetIndex < 0 && sameTask) {
      if (explicit.length > 0) {
        targetIndex = display.findIndex((candidate, index) =>
          !usedTargetIndexes.has(index)
          && explicitIdentityOf(candidate).some((id) => explicit.includes(id)),
        );
      }
    }
    if (targetIndex >= 0) {
      // Only the changed block needs a new object. Retain all other row refs
      // so React.memo can skip their Markdown/tool renderers during deltas.
      if (live !== previousRow || !sameTask) {
        const target = display[targetIndex]!;
        const durableOffset = durableOffsetOf(target);
        // When a terminal/canonical assistant was persisted before the last
        // cumulative delta reached this browser, that delta may be only a
        // prefix of the already complete row. Keep the authoritative body
        // while attaching the live identity so subsequent deltas still update
        // this same display row.
        const keepDurableBody = durableOffset !== undefined
          && durableOffset >= durableTailStart
          && target.role === live.role
          && target.content.startsWith(live.content);
        const merged = {
          ...target,
          ...live,
          ...(keepDurableBody ? { content: target.content, rawContent: target.rawContent } : {}),
        };
        inheritMessageIdentity(merged, target);
        if (completedLiveRows.has(live) || completedLiveRows.has(target)) completedLiveRows.add(merged);
        if (durableOffset !== undefined) markDurableRow(merged, durableOffset);
        display[targetIndex] = merged;
      }
      usedTargetIndexes.add(targetIndex);
    } else {
      targetIndex = display.length;
      display.push(live);
      appended += 1;
      usedTargetIndexes.add(targetIndex);
    }
    targetIndexes[slot] = targetIndex;
    targetRefs[slot] = display[targetIndex]!;
    if (completedLiveRows.has(live)) completedLiveRows.add(display[targetIndex]!);
    for (const key of keys) {
      indexes[key] = targetIndex;
      refs[key] = display[targetIndex]!;
    }
    // A row has one runtime ownership key.  The slot key is stable for the
    // task and is deliberately primary; binding the later fallback identity
    // here made the displayed clone look untracked during terminal rebuild.
    bindRuntimeKey(display[targetIndex]!, keys[0]!);
  }

  // When a provider item changes the live order (for example text delta first,
  // tool completion second), the identity matches above identify the right
  // existing DOM rows but do not by themselves move those rows. Rebuild only a
  // contiguous run belonging entirely to this task; canonical rows and rows
  // from another task remain untouched. This keeps the path safe for the
  // normal append-only/id-less provider shape while making native-item reorder
  // explicit and stable across every subsequent delta.
  const targetSet = new Set(targetIndexes);
  const orderedTargets = [...targetSet].sort((a, b) => a - b);
  const canReorder = previousBuffer?.taskKey === taskKey
    && targetIndexes.length === rows.length
    && targetSet.size === rows.length
    && orderedTargets.length > 0
    && orderedTargets.at(-1)! - orderedTargets[0]! + 1 === rows.length
    // A history refresh may have rebound live rows to canonical rows. Once a
    // row has a durable offset, the server's absolute history order wins over
    // any later-arriving stream snapshot for that same task.
    && targetRefs.every((row) => !isDurableRow(row))
    && targetIndexes.some((index, slot) => index !== orderedTargets[0]! + slot);
  if (canReorder) {
    const first = orderedTargets[0]!;
    const taskRows = targetRefs.slice();
    const withoutTask = display.filter((_row, index) => !targetSet.has(index));
    const beforeCount = display
      .slice(0, first)
      .filter((_row, index) => !targetSet.has(index))
      .length;
    display = [
      ...withoutTask.slice(0, beforeCount),
      ...taskRows,
      ...withoutTask.slice(beforeCount),
    ];
    for (const [slot, live] of rows.entries()) {
      const row = targetRefs[slot]!;
      const index = display.indexOf(row);
      for (const key of liveProjectionKeys(live, { taskKey, slot })) {
        indexes[key] = index;
        refs[key] = row;
      }
    }
  }
  return { display, indexes, refs, appended };
}

/**
 * Merge one page into a Session's transcript and return the resulting state
 * slice. `base` lets a caller pass the window as it was *before* a Session
 * snapshot was overwritten (loadSessions must compare against the pre-refresh
 * window, not against the history it just merged in).
 */
function applyHistoryPageToState(
  s: SessionStore,
  sessionId: string,
  page: HistoryPage,
  base?: SessionTranscript,
  preparedMerge?: ReturnType<typeof mergeWindowPage>,
): Partial<SessionStore> {
  const session = sessionOf(s, sessionId);
  if (!session) return s;
  const transcript = base ?? ensureTranscript(s.sessionTranscripts, session);
  const merged = preparedMerge ?? mergeWindowPage(transcript.window, page);
  if (!merged.accepted) {
    // A page that neither adds an offset nor advances the revision is not an
    // error — a focus refresh of an unchanged window is exactly this — but the
    // in-flight loading flags must still settle.
    return s.currentSessionId === sessionId
      ? { historyLoading: false, initialLoading: false }
      : s;
  }
  const isCurrentSession = s.currentSessionId === sessionId;
  let next: SessionTranscript = {
    ...transcript,
    window: merged.window,
    serverEpoch: s.serverEpoch,
  };
  if (merged.replacedEpoch) {
    // A new epoch invalidates every runtime row of the old identity scope.
    next = { ...next, runtime: [], completedRuns: [], anchorOffset: merged.window.total };
  } else {
    // Track rendered rows that neither carry a canonical offset nor belong to
    // the runtime region, so a rebuild cannot drop them. The leading run that
    // already mirrors the window (same order, role and body) is this
    // projection's own copy of those canonical rows and is not adopted —
    // otherwise it would be emitted a second time next to its window row.
    const windowList = windowRows(next.window);
    const tracked = new Set(next.runtime);
    const trackedKeys = new Set(next.runtime.map(runtimeKeyOf).filter((key) => key !== null));
    // `currentMessages` is global UI state. It is safe as a compatibility
    // source only while this target is selected; a background Session's page
    // must derive from that Session's own transcript or it will adopt A's
    // runtime rows while applying B's history page.
    const targetDisplay = isCurrentSession
      ? s.currentMessages
      : projectTranscript(transcript, s.liveStreamBuffers[sessionId]);
    let mirrored = 0;
    while (
      mirrored < targetDisplay.length
      && mirrored < windowList.length
      && targetDisplay[mirrored]!.role === windowList[mirrored]!.role
      && targetDisplay[mirrored]!.content === windowList[mirrored]!.content
    ) {
      mirrored += 1;
    }
    const adopted = targetDisplay
      .slice(mirrored)
      .filter((row) => {
        const key = runtimeKeyOf(row);
        return !isDurableRow(row) && !tracked.has(row)
          && (key === null || !trackedKeys.has(key));
      });
    if (adopted.length > 0) next = { ...next, runtime: [...next.runtime, ...adopted] };
  }
  // Rebuild the rendered transcript only when the page actually contributed
  // canonical rows (or replaced the epoch). A focus refresh that re-delivers
  // the window we already have must not reconstruct the display: rows that
  // exist only in the rendered projection (an optimistic user row, an
  // agent-injected message) would be dropped by a rebuild.
  next = convergeRetiredRuns(convergeCompletedRuns(next));
  const projected = projectTranscript(next, s.liveStreamBuffers[sessionId]);
  // Keep the previous array reference when the projection is unchanged: callers
  // (and the agent-injection retry) compare array identity to decide whether a
  // refresh brought new content.
  const unchanged = isCurrentSession
    && projected.length === s.currentMessages.length
    && projected.every((row, index) => {
      const other = s.currentMessages[index]!;
      return row.role === other.role
        && row.content === other.content
        && (row.messageId ?? null) === (other.messageId ?? null)
        && (row.nativeItemId ?? null) === (other.nativeItemId ?? null);
  });
  const display = unchanged ? s.currentMessages : projected;
  const canonicalDisplay = display.filter((row) => !isLocalMarker(row));
  const lastCanonicalRow = canonicalDisplay[canonicalDisplay.length - 1];
  const projectedTotal = Math.max(
    merged.window.total,
    session.historyTotal ?? 0,
    typeof session.summaryRevision === 'number' ? 0 : canonicalDisplay.length,
  );
  return {
    sessions: s.sessions.map((candidate) => candidate.id === sessionId
      ? {
          ...candidate,
          history: canonicalHistory(display),
          historyTotal: projectedTotal,
          historyStart: merged.window.start ?? 0,
          historyTruncated: (merged.window.start ?? 0) > 0,
          historyEpoch: merged.window.epoch ?? candidate.historyEpoch,
          historyRevision: merged.window.revision,
          summaryHistoryRevision: candidate.summaryHistoryRevision ?? candidate.historyRevision,
          ...(lastCanonicalRow && typeof candidate.lastDisplayPreview !== 'string'
            ? { lastMessage: String(lastCanonicalRow.content).slice(0, 200) }
            : {}),
        }
      : candidate),
    historyWindowStarts: {
      ...s.historyWindowStarts,
      [sessionId]: merged.window.start ?? 0,
    },
    ...(isCurrentSession
      ? {
          historyLoadEnd: merged.window.start ?? 0,
          hasMoreMessages: (merged.window.start ?? 0) > 0,
          historyLoading: false,
          initialLoading: false,
          ...(!unchanged ? { currentMessages: display } : {}),
        }
      : {}),
    ...withTranscript(s, sessionId, next),
  };
}

/**
 * The canonical rows of a Session: the transcript's loaded window when one
 * exists, otherwise the Session's projected history (seeded state, fixtures).
 */
function durableRowsOf(state: SessionStore, sessionId: string): Message[] {
  const transcript = state.sessionTranscripts[sessionId];
  if (transcript) return [...transcript.window.rows.values()];
  const session = sessionOf(state, sessionId);
  return (session?.history ?? []).filter((row) => !isLocalMarker(row));
}

/**
 * The canonical row stored at an absolute history offset, or null when that
 * offset cannot be attributed to a durable row.
 *
 * Only a window that already exists is an authority here: its rows were tagged
 * by `markDurableRow` from a history page response or from the transcript's own
 * seeding, so the offset it hands back is attributable. A missing offset returns
 * null so the caller pages or reports the target as unlocatable, never guesses.
 *
 * With no transcript there is deliberately no answer. `Session.history` mirrors
 * the rendered transcript and can still contain runtime, live and optimistic
 * rows; neither dropping local markers nor handing that array to
 * `windowFromSession` (which derives offsets from array positions) proves a
 * canonical origin, and seeding here would also tag runtime objects as durable.
 * A Session with no transcript is not yet navigable by canonical offset. The
 * ordinary path is unaffected: `selectSession` and `ensureTranscript` install a
 * transcript before navigation can run.
 */
function canonicalRowAtOffset(
  state: SessionStore,
  sessionId: string,
  offset: number,
): Message | null {
  return state.sessionTranscripts[sessionId]?.window.rows.get(offset) ?? null;
}

/** Append rows that are not already represented, keeping the tail deduped. */
function appendCanonicalRows(history: Message[], rows: Message[]): Message[] {
  if (rows.length === 0) return history;
  const result = history.slice();
  const identities = new Set(result.flatMap(explicitIdentityOf));
  for (const row of rows) {
    const ids = explicitIdentityOf(row);
    if (ids.length > 0 && ids.some((id) => identities.has(id))) continue;
    const last = result[result.length - 1];
    // Mirrors the backend rule for the result row: only an identical trailing
    // assistant row is deduped (packages/core/worker.py `_persist_terminal_state`).
    if (!(last && last.role === row.role && last.content === row.content)) result.push(row);
    ids.forEach((id) => identities.add(id));
  }
  return result;
}

export const useSessionStore = create<SessionStore>((set, get) => ({
  sessions: [],
  activeRewinds: [],
  rewindTarget: null,
  manualTaskReports: {},
  sessionsLoading: false,
  currentSessionId: null,
  currentMessages: [],
  hasMoreMessages: false,
  historyLoading: false,
  initialLoading: false,
  historyLoadEnd: 0,
  multiSelectMode: false,
  selectedIds: new Set(),
  inputDrafts: {},
  inputDraftRevisions: {},
  rendering: false,
  _loadSeq: 0,
  _sessionWsTouchedSeq: {},
  _pinStateTouchedSeq: 0,
  _historyRefreshSeq: {},
  _historyPageSeq: {},
  _selectionSeq: {},
  _sessionLocalTouchedSeq: {},
  _sessionSettingsTouchedSeq: {},
  _sessionEventPatches: {},
  _deliveredQueueIds: {},
  _pendingQueueIds: {},
  liveStreamBuffers: {},
  terminalWatermarks: {},
  sessionTranscripts: {},
  sessionSettingMutations: {},
  serverEpoch: null,
  unscopedReplayPending: {},
  historyWindowStarts: {},

  loadSessions: async (options) => {
    // Reserve this refresh's sequence + snapshot the per-session WS touch
    // counters so a stale in-flight response can neither overwrite a newer
    // refresh nor revert sessions that were locally freshened while THIS
    // request was in flight.
    const loadSeq = get()._loadSeq + 1;
    const touchedAtStart = get()._sessionWsTouchedSeq;
    const workersAtStart = new Map(get().sessions.map(session => [session.id, session]));
    const localTouchedAtStart = get()._sessionLocalTouchedSeq ?? {};
    const settingsTouchedAtStart = get()._sessionSettingsTouchedSeq ?? {};
    const pinTouchedAtStart = get()._pinStateTouchedSeq ?? 0;
    const eventPatchesAtStart = get()._sessionEventPatches ?? {};
    // Snapshot the accepted server epoch: a Pan restart while this request is
    // in flight must not let the previous process's response (captured
    // mid-shutdown) revert Sessions after the client accepted the new epoch.
    const epochAtStart = get().serverEpoch;
    set({ _loadSeq: loadSeq, sessionsLoading: true });
    try {
      // summary=1: lean list (no per-session history download). Card preview
      // comes from `lastMessage`, count from `historyTotal`; the selected
      // session's messages are loaded by selectSession via fetchSessionHistory.
      const sessions = await fetchSessions(true);
      if (get()._loadSeq !== loadSeq) return; // superseded by a newer refresh
      // A response served by the pre-restart process must not overwrite
      // post-restart state, even when no newer request superseded its seq
      // (the epoch change is the later authority boundary here).
      if (epochAtStart !== null && get().serverEpoch !== epochAtStart) return;
      const { currentSessionId } = get();

      set((s) => {
        // Merge the snapshot with locally-fresher workerStatus/workerId.
        //
        // The comparison is strictly per session: the local value wins only
        // when this session's own touch counter advanced *while this fetch was
        // in flight* (that WS write is older than nothing — the response cannot
        // contain it). Comparing against a global "last touch anywhere" counter
        // was wrong: it both shielded the most recently touched session from
        // the authoritative snapshot indefinitely (so a terminal event that was
        // never delivered could not be corrected by any refresh, including the
        // reconnect/focus recovery), and made one session's fate depend on an
        // unrelated session's traffic.
        //
        // Two narrow cases keep local state even without an in-flight touch:
        //  - an explicit local null is the destroy/crash transition the summary
        //    must not resurrect while it lags behind the event;
        //  - the backend holds `w.status = "done"` only transiently between the
        //    worker.result broadcast and its reset to "idle", so a snapshot
        //    carrying it must not regress a status WS events already settled.
        // Anything else means the snapshot is authoritative for this session —
        // including the settled status of a completion event we never received.
        const currentById = new Map(s.sessions.map((session) => [session.id, session]));
        const merged = sessions.map((sess) => {
          const sid = sess.id;
          const cur = currentById.get(sid);
          if (!cur) return sess;
          const touchedBefore = Object.prototype.hasOwnProperty.call(
            touchedAtStart,
            sid,
          );
          const touchedDuringFetch =
            (s._sessionWsTouchedSeq[sid] ?? 0) > (touchedAtStart[sid] ?? 0);
          const workerChangedDuringFetch = touchedDuringFetch && WORKER_SNAPSHOT_FIELDS.some(field =>
            cur[field] !== workersAtStart.get(sid)?.[field]);
          const locallyTouchedDuringFetch =
            (s._sessionLocalTouchedSeq?.[sid] ?? 0) > (localTouchedAtStart[sid] ?? 0);
          const settingsTouchedDuringFetch =
            (s._sessionSettingsTouchedSeq?.[sid] ?? 0) > (settingsTouchedAtStart[sid] ?? 0);
          const pinStateTouchedDuringFetch =
            (s._pinStateTouchedSeq ?? 0) > pinTouchedAtStart;
          const snapshotIsTransientDone = sess.workerStatus === 'done';
          const newerGeneration = typeof sess.workerGeneration === 'number'
            && typeof cur.workerGeneration === 'number'
            && sess.workerGeneration > cur.workerGeneration;
          const preserveLocalWorker = !newerGeneration && (
            workerChangedDuringFetch ||
            (touchedBefore && (cur.workerStatus === null || snapshotIsTransientDone))
          );
          let next = sess;
          // summary=1 intentionally omits history.  Do not let that empty
          // projection erase a loaded/local history that is needed when the
          // user leaves this Session and returns (especially a just-completed
          // Steer or queue hand-off).  The next select/refresh still fetches
          // canonical history and reconciles this projection by identity.
          const summaryHasHistory = Array.isArray(sess.history)
            && sess.history.length > 0;
          if (cur && !summaryHasHistory && (cur.history || []).length > 0) {
            next = {
              ...next,
              history: cur.history,
              historyTruncated: cur.historyTruncated,
              historyStart: cur.historyStart,
              historyEpoch: cur.historyEpoch,
              historyRevision: cur.historyRevision,
              historyTotal: Math.max(
                sess.historyTotal ?? 0,
                cur.historyTotal ?? 0,
                cur.history.length,
              ),
            };
          }
          // The selected chat is rendered from `currentMessages` plus its
          // transcript, not from the session-list response. `fetchSessions(true)`
          // is a summary read and must not replace that projection with a
          // compatibility payload containing only a tail window. Keep the
          // selected window metadata too: copying a stale epoch/revision from
          // the summary would make the next history response look like an epoch
          // replacement and drop the already-rendered prefix.
          if (sid === currentSessionId) {
            const localHistory = (cur.history || []).length > 0
              ? cur.history
              : canonicalHistory(s.currentMessages);
            const localTranscript = s.sessionTranscripts?.[sid];
            if (localHistory.length > 0) {
              const localTotal = localTranscript?.window.total
                ?? cur.historyTotal
                ?? localHistory.length;
              next = {
                ...next,
                history: localHistory,
                historyTruncated: cur.historyTruncated,
                historyTotal: Math.max(
                  sess.historyTotal ?? 0,
                  cur.historyTotal ?? 0,
                  localTotal,
                ),
                ...(typeof cur.historyStart === 'number'
                  ? { historyStart: cur.historyStart }
                  : localTranscript?.window.start !== null
                    && localTranscript?.window.start !== undefined
                    ? { historyStart: localTranscript.window.start }
                    : {}),
                ...(cur.historyEpoch !== undefined
                  ? { historyEpoch: cur.historyEpoch }
                  : localTranscript?.window.epoch
                    ? { historyEpoch: localTranscript.window.epoch }
                    : {}),
                ...(typeof cur.historyRevision === 'number'
                  ? { historyRevision: cur.historyRevision }
                  : localTranscript
                    ? { historyRevision: localTranscript.window.revision }
                    : {}),
              };
            }
          }
          if (preserveLocalWorker) {
            next = {
              ...next,
              // WS state is newer than this snapshot.  Preserve explicit null:
              // it is the destroy/crash transition, not a missing value.
              workerStatus: cur.workerStatus,
              workerId: cur.workerId,
              lastLegalWorkerState: cur.lastLegalWorkerState,
              workerGeneration: cur.workerGeneration,
              workerTaskId: cur.workerTaskId,
              workerTaskSeq: cur.workerTaskSeq,
              workerExecutionSeq: cur.workerExecutionSeq,
            };
          }
          // Legacy summaries can omit workerId. Carry the last-known value
          // forward only when the identity is absent so the toolbar / worker actions keep
          // resolving the worker after a plain list refresh. Only when the
          // server still reports a live worker (workerStatus present): once the
          // worker is killed/crashed the summary flips workerStatus to null,
          // and a dead workerId must not keep the action buttons alive.
          const carryWorkerId = preserveLocalWorker
            ? cur.workerId
            : ('workerId' in sess
              ? sess.workerId
              : (cur.workerId && sess.workerStatus ? cur.workerId : undefined));
          // summary=1 omits the per-session settings — keep the current
          // session's known values (loaded on demand via the settings popover)
          // across refreshes so the pills / effort select don't flip to
          // defaults.
          if (sid === currentSessionId && cur.model) {
            next = {
              ...next,
              model: sess.model ?? cur.model,
              permissionMode: sess.permissionMode ?? cur.permissionMode,
              alwaysThinkingEnabled:
                sess.alwaysThinkingEnabled ?? cur.alwaysThinkingEnabled,
              effort: sess.effort || cur.effort || '',
              workdir: sess.workdir ?? cur.workdir,
              workerId: carryWorkerId,
            };
          } else if (carryWorkerId && next.workerId !== carryWorkerId) {
            next = { ...next, workerId: carryWorkerId };
          }
          // Result/delivery events can update a card before this request
          // returns. Preserve those monotonic fields for this response; a
          // later refresh still performs the final server reconciliation.
          if (locallyTouchedDuringFetch) {
            if ((cur.historyTotal ?? 0) > (next.historyTotal ?? 0)) {
              next = { ...next, historyTotal: cur.historyTotal, lastMessage: cur.lastMessage };
            } else if (cur.lastMessage && cur.lastMessage !== next.lastMessage) {
              next = { ...next, lastMessage: cur.lastMessage };
            }
            if (cur.lastResult) next = { ...next, lastResult: cur.lastResult };
          }
          // A session event is safe to apply immediately, but its debounced
          // snapshot may have been queued before the write reached the
          // backend (or may be an intentionally synthetic/stale snapshot from
          // another client). Consume the event patch once at reconciliation so
          // that this response cannot visibly roll back the newer payload.
          const eventPatch = s._sessionEventPatches?.[sid] ?? eventPatchesAtStart[sid];
          if (eventPatch && Object.keys(eventPatch).length > 0) {
            // Pre-request worker patches have already reached local state.
            // They must not overrule the later HTTP runtime truth. Other
            // fields retain the existing one-shot event protection.
            const applicablePatch = { ...eventPatch };
            if (!workerChangedDuringFetch) {
              for (const field of WORKER_SNAPSHOT_FIELDS) delete applicablePatch[field];
            }
            next = { ...next, ...applicablePatch };
          }
          if (pinStateTouchedDuringFetch) {
            next = {
              ...next,
              pinned: cur.pinned,
              pinOrder: cur.pinOrder,
              pinRevision: cur.pinRevision,
            };
          } else if ((cur.pinRevision ?? -1) > (next.pinRevision ?? -1)) {
            next = {
              ...next,
              pinned: cur.pinned,
              pinOrder: cur.pinOrder,
              pinRevision: cur.pinRevision,
            };
          }
          const mutation = s.sessionSettingMutations?.[sid];
          if (settingsTouchedDuringFetch || mutation?.pending) {
            // This HTTP snapshot was issued before the latest local settings
            // mutation settled, or the mutation is still pending.  Keep the
            // newer local fields and let a later refresh perform authority
            // reconciliation.
            next = mergeSessionSettingPatch(next, mutation?.patch);
            if (settingsTouchedDuringFetch && !mutation?.pending) {
              next = mergeSessionSettingPatch(next, mutation?.authoritative);
            }
          }
          // Compare intact server projections. Local history preservation and
          // cached event patches must not splice an old preview/revision into
          // a newer HTTP response before the monotonicity check.
          if (typeof sess.summaryRevision === 'number') {
            for (const field of SUMMARY_PROJECTION_FIELDS) {
              // These cursors describe the loaded window (or the client's
              // separate summary cursor), not fields owned by this merge.
              if (field === 'historyEpoch' || field === 'historyRevision' || field === 'summaryHistoryRevision') continue;
              if (field in sess) Object.assign(next, { [field]: sess[field] });
            }
          }
          next = preserveNewerSummary(cur, next, s.terminalWatermarks[sid], sess);
          return sameSessionSnapshot(cur, next, sess) ? cur : next;
        });
        const consumedEventIds = new Set(sessions.map((sess) => sess.id));
        return {
          sessions: [...merged, ...s.sessions.filter(session => isSessionCreating(session.id))],
          _sessionEventPatches: Object.fromEntries(
            Object.entries(s._sessionEventPatches ?? {}).filter(([sid]) => !consumedEventIds.has(sid)),
          ),
        };
      });

      // 服务端 order 驱动：custom 排序模式下，把服务端返回的 session 顺序
      // 同步进 customOrder（另一客户端重排 / 本地 customOrder 过期时仍以服务端
      // 为准）。mock demo 无后端，顺序归 localStorage 管，跳过。
      if (!isMockMode() && useUIStore.getState().sortBy === 'custom') {
        useUIStore.getState().setCustomOrder(sessions.map((s) => s.id));
      }

      // Do not rebuild the selected transcript from a session-list response.
      // The list request is summary=1; its history is intentionally absent and
      // any compatibility/partial tail is not an authoritative history page.
      // Current history is refreshed only by the guarded history loaders
      // (selectSession/refreshCurrentSessionHistory/loadOlderMessages). This is
      // the isolation boundary for summaryBackfillCompleted: a sidebar metadata
      // refresh cannot replace the chat window.
      const selectedAfterRefresh = get().currentSessionId;
      if (selectedAfterRefresh
          && !get().sessions.some((session) => session.id === selectedAfterRefresh)) {
        // Preserve the existing deletion semantics: a session that is no
        // longer in the authoritative list cannot remain selected. This is
        // separate from the normal selected-session projection path above.
        set({
          currentSessionId: null,
          currentMessages: [],
          hasMoreMessages: false,
          initialLoading: false,
        });
      }
    } catch (error) {
      console.warn('[sessionStore] loadSessions failed');
      if (options?.throwOnError) throw error;
    } finally {
      // 只有最新的刷新请求拥有 sessionsLoading 标志：被更新请求取代的旧响应
      // 在 finally 里不能清掉新请求的转圈状态（否则刷新瞬间 sidebar 闪烁）。
      if (get()._loadSeq === loadSeq) set({ sessionsLoading: false });
    }
  },

  selectSession: async (id: string, signal?: AbortSignal) => {
    // Drafts are persisted by InputRow's onChange → setInputDraft; nothing to
    // save here. (Previously read a non-existent `#chatInput` DOM node.)

    const session = get().sessions.find((s) => s.id === id);
    if (!session) return;
    if (isLocalSessionIdentity(id)) {
      set({ currentSessionId: id, currentMessages: [], initialLoading: false });
      return;
    }

    const loaded = (session.history || []).length;
    const needsOlder = !!session.historyTruncated;
    const selectionSeq = (get()._selectionSeq[id] ?? 0) + 1;
    const liveRows = get().liveStreamBuffers[id]?.messages ?? [];

    // Single set — one render for session switch. The window is reused when this
    // Session already has a transcript: `Session.history` mirrors the rendered
    // projection (it includes runtime rows), so re-deriving the window from it
    // would mis-tag in-flight blocks as canonical history. Runtime rows come
    // from the transcript when it exists (it already carries the deltas that
    // arrived while this Session was not selected — A→B→A) and from the live
    // buffer on a first entry.
    set((s) => {
      const existing = s.sessionTranscripts[id];
      const transcript: SessionTranscript = existing
        ? { ...existing, serverEpoch: s.serverEpoch }
        : {
            window: windowFromSession(session),
            runtime: liveRows.slice(),
            anchorOffset: session.historyTotal ?? loaded,
            serverEpoch: s.serverEpoch,
          };
      const display = projectTranscript(transcript, s.liveStreamBuffers[id]);
      const start = transcript.window.start ?? 0;
      return {
        currentSessionId: id,
        _selectionSeq: { ...s._selectionSeq, [id]: selectionSeq },
        currentMessages: display,
        hasMoreMessages: needsOlder,
        historyLoading: false,
        historyLoadEnd: start,
        historyWindowStarts: { ...s.historyWindowStarts, [id]: start },
        initialLoading: loaded === 0,
        sessionTranscripts: { ...s.sessionTranscripts, [id]: transcript },
      };
    });

    // 选择即读：选中即推进该 Session 的未读 done 已读游标（乐观清零 +
    // ack 落盘）。selectSession 是 currentSessionId 的唯一写入入口，因此
    // 卡片点击与命令面板 / 历史搜索 / 导入等既有导航选择全部走同一条路径；
    // ack 边界用已观察的 generation，而不是可重复减的计数。
    const unreadAtSelection = normalizedUnreadCount(session.unreadDoneCount);
    const unreadGenerationAtSelection = normalizedUnreadCount(session.unreadDoneGeneration);
    if (unreadAtSelection > 0 && unreadGenerationAtSelection > 0) {
      void get().ackSessionUnread(id, unreadGenerationAtSelection);
    }

    // 进入 session 后立即拉服务端最新历史替换快照。React 的快照只靠防抖
    // loadSessions 刷新，可能滞后或（在 _loadSeq 超驰/事件丢失时）过期——
    // 事件刷新快照可能先于 history 持久化，不能覆盖正在流式显示的回复。
    try {
      const data: ApiSessionHistoryResponse = signal
        ? await fetchSessionHistory(id, 0, historyPageSize(), signal)
        : await fetchSessionHistory(id, 0, historyPageSize());
      if (
        signal?.aborted ||
        get().currentSessionId !== id ||
        get()._selectionSeq[id] !== selectionSeq
      ) {
        if (signal?.aborted && get().currentSessionId === id && get()._selectionSeq[id] === selectionSeq) {
          set({ initialLoading: false });
        }
        // 用户已切走，丢弃过期结果。若当前已无选中 session（如该 session 在
        // 请求期间被删除），不会有后续 selectSession 重置 initialLoading——
        // 这里兜底清掉，避免 chat 面板一直停在转圈。
        if (!get().currentSessionId) set({ initialLoading: false });
        return;
      }
      get().applyHistoryPage(id, data as HistoryPage);
    } catch {
      if (signal?.aborted) {
        if (get().currentSessionId === id && get()._selectionSeq[id] === selectionSeq) {
          set({ initialLoading: false });
        }
        return;
      }
      // 网络失败：保留快照（上方已 set），不阻塞切换。同样清掉
      // initialLoading——否则「空快照 + 拉取失败」会让 chat 面板一直转圈。
      if (
        (get().currentSessionId === id && get()._selectionSeq[id] === selectionSeq) ||
        !get().currentSessionId
      ) {
        set({ initialLoading: false });
      }
      console.warn('[sessionStore] selectSession fresh-history fetch failed', id);
    }
  },

  refreshCurrentSessionHistory: async () => {
    const sid = get().currentSessionId;
    if (!sid || isLocalSessionIdentity(sid)) return;
    const requestSeq = (get()._historyRefreshSeq[sid] ?? 0) + 1;
    set((s) => ({
      _historyRefreshSeq: { ...s._historyRefreshSeq, [sid]: requestSeq },
    }));
    try {
      const data = await fetchSessionHistory(sid, 0, historyPageSize());
      const current = get();
      if (
        current.currentSessionId !== sid ||
        current._historyRefreshSeq[sid] !== requestSeq
      ) return;
      // A tail refresh merges rows **by absolute offset** into the loaded
      // window: it must never move the oldest loaded offset, and it must never
      // rebuild the transcript from the page alone (that is what dropped live
      // rows and reordered older pages).
      current.applyHistoryPage(sid, data as HistoryPage);
    } catch {
      // A focus recovery is best effort; retain the stream and local snapshot.
    }
  },

  ensureMessageLoaded: async (fromEnd: number, total: number, signal?: AbortSignal) => {
    const absoluteIndex = total - 1 - fromEnd;
    if (absoluteIndex < 0) return null;
    const sessionId = get().currentSessionId;
    if (!sessionId) return null;
    const selectionSeq = get()._selectionSeq[sessionId];
    const selectionIsCurrent = (state: SessionStore) =>
      state.currentSessionId === sessionId && state._selectionSeq[sessionId] === selectionSeq;
    let previousEnd = Number.POSITIVE_INFINITY;
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const state = get();
      if (signal?.aborted || !selectionIsCurrent(state)) return null;
      if (state.historyLoadEnd <= absoluteIndex || !state.hasMoreMessages) break;
      if (state.historyLoading) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        continue;
      }
      if (state.historyLoadEnd >= previousEnd) break;
      previousEnd = state.historyLoadEnd;
      // A navigation jump knows the absolute span it still needs. Fetch that
      // span in one bounded request instead of replaying 50-message pages;
      // normal scroll pagination keeps its 50-message default below.
      const needed = state.historyLoadEnd - absoluteIndex;
      const pageSize = Math.min(Math.max(needed, 50), 1000);
      await state.loadOlderMessages(pageSize, signal, true);
    }
    const state = get();
    if (signal?.aborted || !selectionIsCurrent(state) || state.historyLoadEnd > absoluteIndex) return null;
    // `absoluteIndex` is a canonical history offset, so it must be resolved in
    // canonical index space. `currentMessages` interleaves local markers
    // (`[DONE] Task completed`) and runtime rows, so its positions drift from
    // canonical offsets by one per preceding non-canonical row — indexing it
    // directly returned the neighbouring row and sent quick-jump to the wrong
    // message. Resolve the durable row that owns this offset instead; an offset
    // the window cannot prove stays null so the caller reports it as
    // unlocatable rather than landing on a guessed neighbour.
    return canonicalRowAtOffset(state, sessionId, absoluteIndex);
  },

  hasPrefetchedOlderMessages: () => peekHistoryPrefetch(getHistoryPrefetchContext(), get().historyLoadEnd),

  loadOlderMessages: async (limit?: number, signal?: AbortSignal, searchJump = false) => {
    const { currentSessionId, historyLoading, historyLoadEnd } = get();
    if (
      signal?.aborted ||
      historyLoading ||
      historyLoadEnd <= 0 ||
      !currentSessionId
    )
      return;

    set({ historyLoading: true });
    const sid = currentSessionId;
    const pageSeq = (get()._historyPageSeq[sid] ?? 0) + 1;
    set((s) => ({ _historyPageSeq: { ...s._historyPageSeq, [sid]: pageSeq } }));

    try {
      const context = getHistoryPrefetchContext();
      const cached = !searchJump && (limit ?? historyPageSize()) === context?.limit
        ? takeHistoryPrefetch(context, historyLoadEnd) : null;
      const data: ApiSessionHistoryResponse = cached ?? (signal
        ? await fetchSessionHistory(sid, historyLoadEnd, limit ?? historyPageSize(), signal, searchJump)
        : await fetchSessionHistory(sid, historyLoadEnd, limit ?? historyPageSize(), undefined, searchJump));
      if (signal?.aborted || get().currentSessionId !== sid || get()._historyPageSeq[sid] !== pageSeq) {
        if (get().currentSessionId === sid) set({ historyLoading: false });
        return;
      }

      const msgs = data.history || [];
      if (msgs.length === 0) {
        set({ historyLoading: false });
        return;
      }
      get().applyHistoryPage(sid, data as HistoryPage);
      if (get()._historyPageSeq[sid] === pageSeq) set({ historyLoading: false });
    } catch {
      if (get().currentSessionId === sid && get()._historyPageSeq[sid] === pageSeq) {
        set({ historyLoading: false });
      }
    }
  },

  rewindCurrentMessage: async (message: Message, scope: RewindScope) => {
    const sid = get().currentSessionId;
    if (!sid) throw new Error('未选择 Session');
    // One rewind per session: a second concurrent job on the same session
    // would race the PTY checkpoint list, so reject it outright (the rewind
    // button is disabled on the same condition). Concurrent rewinds on
    // DIFFERENT sessions are fine and tracked side by side.
    if (get().activeRewinds.some((item) => item.sessionId === sid)) {
      throw new Error('该会话已有撤回进行中');
    }
    // Register a PENDING rewind (empty jobId) synchronously, BEFORE the POST
    // resolves: the backend broadcasts session.rewind.progress 'starting'
    // before responding, and without this the modal's progress view would
    // see no entry on the first click and close instantly.
    set((s) => ({
      activeRewinds: [...s.activeRewinds, {
        jobId: '',
        sessionId: sid,
        anchorText: message.content,
        scope,
        stage: 'starting',
        status: 'running',
        error: null,
        anchorMessage: message,
      }],
    }));
    let messageId = message.messageId;
    if (!messageId) {
      await get().refreshCurrentSessionHistory();
      const refreshed = get().currentMessages;
      const candidate = refreshed.find((item) => item === message)
        ?? [...refreshed].reverse().find((item) => item.role === message.role && item.content === message.content);
      messageId = candidate?.messageId;
    }
    if (!messageId) {
      set((s) => ({ activeRewinds: s.activeRewinds.filter((item) => item.sessionId !== sid) }));
      throw new Error('消息身份不可用，请刷新后重试');
    }
    let data;
    try {
      data = await rewindSessionHistory(sid, messageId, scope);
    } catch (error) {
      // Clear only our own pending entry (never another session's job).
      set((s) => ({ activeRewinds: s.activeRewinds.filter((item) => item.sessionId !== sid) }));
      throw error;
    }
    // Fill in the server jobId. Early WS events may already have adopted it
    // and advanced the stage — never regress those fields here.
    set((s) => ({
      activeRewinds: s.activeRewinds.map((item) => (
        item.sessionId === sid && !item.jobId && item.status === 'running'
          ? { ...item, jobId: data.jobId || '' }
          : item
      )),
    }));
  },

  reportTaskManually: async (sessionId, target) => {
    const key = manualTaskReportKey(sessionId, target);
    // One in-flight report per (task, block): a second click (or a remount
    // racing the first request) must never start a parallel delivery.
    if (get().manualTaskReports[key]?.state === 'sending') return;
    if (get().manualTaskReports[key]?.state === 'sent') return;
    set((s) => ({
      manualTaskReports: {
        ...s.manualTaskReports,
        [key]: { state: 'sending', taskId: target.taskId, taskSeq: target.taskSeq },
      },
    }));
    const fail = (state: 'failed' | 'uncertain', message: string) => {
      set((s) => ({
        manualTaskReports: {
          ...s.manualTaskReports,
          [key]: { state, error: message, taskId: target.taskId, taskSeq: target.taskSeq },
        },
      }));
      useUIStore.getState().showToast(message, state === 'failed' ? 'error' : 'warning');
    };
    try {
      const data = await reportTaskManuallyApi(
        sessionId, target.taskId, target.taskSeq, target.messageId, target.resultCursor);
      set((s) => ({
        manualTaskReports: {
          ...s.manualTaskReports,
          [key]: {
            state: 'sent',
            queueItemId: data.queueItemId,
            taskId: target.taskId,
            taskSeq: target.taskSeq,
          },
        },
      }));
      useUIStore.getState().showToast(
        data.alreadyReported ? '该任务已向 manager 汇报过' : '已向 manager 汇报该任务',
        'info',
      );
    } catch (error) {
      if (error instanceof ManualReportRejectedError) {
        // Definite server-side rejection: nothing was delivered, so a retry
        // is a fresh attempt (the button re-arms).
        fail('failed', error.message);
        return;
      }
      if (error instanceof ApiRequestError) {
        fail('uncertain', `汇报结果不确定（${error.message}），请重试确认`);
        return;
      }
      fail('uncertain',
        error instanceof Error && error.message
          ? `汇报结果不确定（${error.message}），请重试确认`
          : '汇报结果不确定，请重试确认');
    }
  },

  applyRewindProgress: (event: StreamEvent) => {
    if (event.type !== 'session.rewind.progress') return;
    const rewinds = get().activeRewinds;
    // Claim by jobId first; a pending entry (POST not yet resolved, empty
    // jobId) is claimed by sessionId so no early stage is dropped.
    const active = rewinds.find((item) => item.jobId && item.jobId === event.jobId)
      ?? rewinds.find((item) => !item.jobId && item.sessionId === event.sessionId);
    if (!active) return;
    const claimed = active.jobId ? active : { ...active, jobId: event.jobId || '' };
    const replace = (patch: Partial<ActiveRewind>) => {
      set((s) => ({
        activeRewinds: s.activeRewinds.map((item) => (
          item === active ? { ...claimed, ...patch } : item
        )),
      }));
    };
    const stage = event.stage || claimed.stage;
    if (stage === 'failed') {
      const friendly = friendlyRewindError(event.error, claimed.scope);
      replace({ stage, status: 'failed', error: friendly });
      useUIStore.getState().showToast(friendly, 'error');
      return;
    }
    if (stage === 'completed') {
      // A persisted poll can repeat the terminal event. Do not navigate or
      // enqueue duplicate toasts for an entry that is already settled.
      if (claimed.status === 'completed') return;
      const completed: ActiveRewind = {
        ...claimed,
        stage,
        status: 'completed',
        newSessionId: event.newSessionId || claimed.newSessionId || null,
      };
      set((s) => ({
        activeRewinds: s.activeRewinds.map((item) => (
          item === active ? completed : item
        )),
      }));

      // Only the session that started the rewind gets the automatic branch
      // jump. If the user has moved elsewhere, leave the completed entry in
      // the status bar so clicking "??" performs the same action later.
      if (get().currentSessionId === claimed.sessionId && completed.newSessionId) {
        void get().completeRewind(completed.jobId);
      } else {
        useUIStore.getState().showToast('撤回完成，可在撤回状态条中点击“查看”');
      }
      scheduleCompletedRewindRemoval(completed.jobId, () => {
        set((s) => ({
          activeRewinds: s.activeRewinds.filter((item) => item.jobId !== completed.jobId),
        }));
      });
      return;
    }
    replace({ stage });
  },

  completeRewind: async (jobId: string) => {
    const active = get().activeRewinds.find((item) => item.jobId === jobId);
    if (!active || active.status !== 'completed' || !active.newSessionId) return;
    const newSessionId = active.newSessionId;
    // ORDER MATTERS ? do not reorder these three calls:
    // InputRow's draft-restore effect only runs when currentSessionId
    // changes and reads inputDrafts at that exact moment; it does not
    // subscribe to draft values. Writing the draft AFTER selectSession
    // therefore silently drops the prefill (no error is raised).
    get().setInputDraft(newSessionId, active.anchorText);
    // selectSession early-returns for ids not yet in the sessions list;
    // the new branch session only arrives via the debounced refresh, so
    // load it explicitly first.
    await get().loadSessions();
    await get().selectSession(newSessionId);
    useUIStore.getState().requestComposerFocus();
    // Keep the completed entry until its short status-bar retention timer
    // expires. This makes the successful result visible even after the
    // automatic branch jump; failed entries remain until explicit dismissal.
  },

  openRewindProgress: async (jobId: string, sessionId?: string) => {
    const active = get().activeRewinds.find((item) => (
      item.jobId === jobId && (!sessionId || item.sessionId === sessionId)
    ));
    if (!active?.anchorMessage) return;
    if (get().currentSessionId !== active.sessionId) {
      await get().selectSession(active.sessionId);
    }
    set({ rewindTarget: active.anchorMessage });
  },

  minimizeRewind: (jobId: string) => {
    // Close the progress popup but KEEP the job running — closing is not a
    // cancel. The job entry stays in activeRewinds so WS events and the 2s
    // polling fallback keep advancing it, and the completed branch still
    // performs the jump + prefill. We only drop the popup anchor
    // (rewindTarget) so RewindModalHost unmounts the modal.
    const active = get().activeRewinds.find((item) => item.jobId === jobId);
    if (!active) return;
    set({ rewindTarget: null });
  },

  dismissRewind: (jobId?: string, sessionId?: string) => {
    // Drop only the selected settled job when the modal supplies an id. Keep
    // the legacy no-arg behavior for callers that want to clear all settled
    // entries; in-flight jobs always survive.
    set((s) => ({
      activeRewinds: s.activeRewinds.filter((item) => (
        item.status === 'running' || (jobId ? item.jobId !== jobId : sessionId ? item.sessionId !== sessionId : false)
      )),
    }));
  },

  openRewind: (message: Message) => {
    set({ rewindTarget: message });
  },

  closeRewind: () => {
    set({ rewindTarget: null });
  },

  createNewSession: async (name, workdir, adapter, sessionTemplate, settings) => {
    // Resolve the default here as well as in modal callers so every new-session
    // entry point uses the Workspace scope at the moment its action is invoked.
    const activeWorkspaceId = useUIStore.getState().activeWorkspaceId;
    const initialWorkspaceIds = settings?.workspaceIds ?? [];
    const placeholder: Session = {
      id: beginSessionCreation(name),
      name: '...',
      adapter: adapter || 'cbc',
      model: settings?.model ?? null,
      permissionMode: settings?.permissionMode ?? null,
      alwaysThinkingEnabled: settings?.alwaysThinkingEnabled ?? false,
      effort: settings?.effort || '',
      workspaceIds: [...initialWorkspaceIds],
      history: [],
    };
    set((s) => ({
      sessions: [...s.sessions, placeholder],
      currentSessionId: placeholder.id,
      // 新建会话的聊天面板必须立刻清空旧 session 的消息：currentMessages
      // 不会被下方 set 自动重置，若不在此清空，左侧卡片已切到新 session 但
      // 聊天区仍渲染旧 session 内容，需反复切换才刷新（bug 1）。
      currentMessages: [],
      hasMoreMessages: false,
      historyLoading: false,
      // 新 session 没有 history 需要拉取——清掉可能残留的 initialLoading，
      // 否则空历史的新会话会一直显示转圈而非空态。
      initialLoading: false,
    }));

    try {
      const defaultWorkspaceIds = await getCreationWorkspaceIds(activeWorkspaceId);
      const workspaceIds = settings?.workspaceIds ?? defaultWorkspaceIds;
      const createSettings = { ...settings, workspaceIds };
      set((s) => ({
        sessions: s.sessions.map((se) =>
          se.id === placeholder.id ? { ...se, workspaceIds: [...workspaceIds] } : se,
        ),
      }));
      const session = await createSession(
        name,
        workdir,
        adapter,
        sessionTemplate,
        createSettings,
      );
      set((s) => {
        // Drop the placeholder first — a concurrent loadSessions() (e.g. from
        // a WS event) may have overwritten `sessions` while the create call was
        // in flight, so the placeholder may no longer be present. Blindly using
        // .map() would then fail to insert the real session and it would not
        // appear until a later reload/refresh.
        const withoutPlaceholder = s.sessions.filter(
          (se) => se.id !== placeholder.id,
        );
        // A delete after session.created but before this response wins.
        if (wasSessionRemovedDuringCreation(session.id)) {
          return {
            sessions: withoutPlaceholder.filter(se => se.id !== session.id),
            ...(s.currentSessionId === placeholder.id
              ? { currentSessionId: null, currentMessages: [], initialLoading: false }
              : {}),
          };
        }
        // Only append the real session if a concurrent reload didn't already
        // bring it in (avoids a duplicate row).
        const alreadyLoaded = withoutPlaceholder.some((se) => se.id === session.id);
        // A session.created event can trigger loadSessions before this POST
        // resolves. Keep the refreshed row's runtime fields, but take the
        // membership from the authoritative create response.
        const sessions = alreadyLoaded
          ? withoutPlaceholder.map((se) =>
              se.id === session.id
                ? { ...se, workspaceIds: session.workspaceIds ?? se.workspaceIds }
                : se,
            )
          : [...withoutPlaceholder, session];
        // Only this selected creation owns the selection; null is user intent.
        const wasCurrent =
          s.currentSessionId === placeholder.id;
        return {
          sessions,
          currentSessionId: wasCurrent ? session.id : s.currentSessionId,
          // 真实 session 就绪后，聊天区同步为新 session 的历史（新建为空）。
          // 否则 currentMessages 仍残留上一 session 的内容（bug 1）。
          // 仅当创建流程仍是当前选中时才覆盖——若用户中途切走，保持其当前
          // session 的消息不变，避免把别的 session 的消息区清空。
          currentMessages: wasCurrent ? session.history || [] : s.currentMessages,
          ...(wasCurrent ? { initialLoading: false } : {}),
        };
      });
      return session.id;
    } catch (e) {
      set((s) => ({
        sessions: s.sessions.filter((se) => se.id !== placeholder.id),
        ...(s.currentSessionId === placeholder.id
          ? { currentSessionId: null, currentMessages: [], initialLoading: false }
          : {}),
      }));
      throw e;
    } finally {
      settleSessionCreation(placeholder.id);
    }
  },

  removeSession: async (id: string) => {
    if (id.startsWith('__pending_')) return;
    markSessionRemovedDuringCreation(id);
    // Optimistic removal
    set((s) => ({
      sessions: s.sessions.filter((session) => session.id !== id),
      currentSessionId:
        s.currentSessionId === id ? null : s.currentSessionId,
      currentMessages:
        s.currentSessionId === id ? [] : s.currentMessages,
      _deliveredQueueIds: Object.fromEntries(
        Object.entries(s._deliveredQueueIds ?? {}).filter(([sid]) => sid !== id),
      ),
      _sessionLocalTouchedSeq: Object.fromEntries(
        Object.entries(s._sessionLocalTouchedSeq ?? {}).filter(([sid]) => sid !== id),
      ),
      _sessionSettingsTouchedSeq: Object.fromEntries(
        Object.entries(s._sessionSettingsTouchedSeq ?? {}).filter(([sid]) => sid !== id),
      ),
      sessionSettingMutations: Object.fromEntries(
        Object.entries(s.sessionSettingMutations ?? {}).filter(([sid]) => sid !== id),
      ),
      _sessionEventPatches: Object.fromEntries(
        Object.entries(s._sessionEventPatches ?? {}).filter(([sid]) => sid !== id),
      ),
    }));

    try {
      await deleteSession(id);
      if (get().currentSessionId === id) {
        set({ currentSessionId: null, currentMessages: [] });
      }
      await get().loadSessions();
    } catch {
      await get().loadSessions(); // Recover
    }
  },

  removeSessions: async (ids: string[], cascadeIds: string[] = []) => {
    const selected = new Set(ids.filter((id) => !id.startsWith('__pending_')));
    selected.forEach(markSessionRemovedDuringCreation);
    if (selected.size === 0) return;
    set((s) => ({
      sessions: s.sessions.filter((session) => !selected.has(session.id)),
      currentSessionId: s.currentSessionId && selected.has(s.currentSessionId)
        ? null : s.currentSessionId,
      currentMessages: s.currentSessionId && selected.has(s.currentSessionId)
        ? [] : s.currentMessages,
      selectedIds: new Set(),
      multiSelectMode: false,
      _deliveredQueueIds: Object.fromEntries(
        Object.entries(s._deliveredQueueIds ?? {}).filter(([sid]) => !selected.has(sid)),
      ),
      _sessionLocalTouchedSeq: Object.fromEntries(
        Object.entries(s._sessionLocalTouchedSeq ?? {}).filter(([sid]) => !selected.has(sid)),
      ),
      _sessionSettingsTouchedSeq: Object.fromEntries(
        Object.entries(s._sessionSettingsTouchedSeq ?? {}).filter(([sid]) => !selected.has(sid)),
      ),
      sessionSettingMutations: Object.fromEntries(
        Object.entries(s.sessionSettingMutations ?? {}).filter(([sid]) => !selected.has(sid)),
      ),
      _sessionEventPatches: Object.fromEntries(
        Object.entries(s._sessionEventPatches ?? {}).filter(([sid]) => !selected.has(sid)),
      ),
    }));
    try {
      await batchDeleteSessions([...selected], cascadeIds.filter((id) => selected.has(id)));
      await get().loadSessions();
    } catch {
      await get().loadSessions();
    }
  },

  batchRemoveSessions: async () => {
    const { selectedIds } = get();
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return;
    ids.forEach(markSessionRemovedDuringCreation);

    set((s) => ({
      sessions: s.sessions.filter(
        (session) => !selectedIds.has(session.id),
      ),
      multiSelectMode: false,
      selectedIds: new Set(),
      _sessionSettingsTouchedSeq: Object.fromEntries(
        Object.entries(s._sessionSettingsTouchedSeq ?? {}).filter(([sid]) => !selectedIds.has(sid)),
      ),
      sessionSettingMutations: Object.fromEntries(
        Object.entries(s.sessionSettingMutations ?? {}).filter(([sid]) => !selectedIds.has(sid)),
      ),
    }));

    // Clear current if deleted
    const { currentSessionId } = get();
    if (currentSessionId && selectedIds.has(currentSessionId)) {
      set({ currentSessionId: null, currentMessages: [] });
    }

    try {
      await batchDeleteSessions(ids);
      await get().loadSessions();
    } catch {
      await get().loadSessions();
    }
  },

  rename: async (id: string, name: string) => {
    await renameSession(id, name);
    set((s) => ({
      sessions: s.sessions.map((session) =>
        session.id === id ? { ...session, name } : session,
      ),
    }));
  },

  branch: async (id: string, name: string, runtime) => {
    if (runtime) await branchSession(id, name, runtime);
    else await branchSession(id, name);
    await get().loadSessions();
  },

  reimport: async (id: string, activeWorkspaceId = useUIStore.getState().activeWorkspaceId, confirmationToken) => {
    const session = get().sessions.find((s) => s.id === id);
    if (!session?.cliSessionId) return;

    const args = [id, session.adapter || 'cbc', session.cliSessionId, session.workdir] as const;
    const reimportedSession = confirmationToken
      ? await reimportSession(...args, confirmationToken)
      : await reimportSession(...args);
    const concreteWorkspaceId = activeWorkspaceId
      && activeWorkspaceId !== ALL_WORKSPACES
      && activeWorkspaceId !== UNGROUPED_WORKSPACES
      ? activeWorkspaceId
      : null;
    let newSession = reimportedSession;
    let workspaceIds: string[];

    if (session.managedBy) {
      // Workspace membership is inherited from the managed root. Reimport
      // only replaces history; it must not try to move this child or its root.
      workspaceIds = Object.prototype.hasOwnProperty.call(reimportedSession, 'workspaceIds')
        ? reimportedSession.workspaceIds ?? []
        : session.workspaceIds ?? [];
      newSession = {
        ...reimportedSession,
        managedBy: Object.prototype.hasOwnProperty.call(reimportedSession, 'managedBy')
          ? reimportedSession.managedBy
          : session.managedBy,
        workspaceIds,
      };
    } else if (concreteWorkspaceId) {
      try {
        const membershipUpdate = await setSessionWorkspaces(
          reimportedSession.id,
          [concreteWorkspaceId],
        );
        if (!membershipUpdate
            || membershipUpdate.workspaceIds?.length !== 1
            || membershipUpdate.workspaceIds[0] !== concreteWorkspaceId) {
          throw new Error('The server did not confirm the requested Workspace membership.');
        }
        workspaceIds = membershipUpdate.workspaceIds;
        newSession = {
          ...membershipUpdate,
          ...reimportedSession,
          workspaceIds,
        };
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        set((s) => ({
          sessions: s.sessions.map((item) =>
            item.id === id
              ? { ...reimportedSession, workspaceIds: session.workspaceIds ?? [] }
              : item,
          ),
          currentSessionId: s.currentSessionId === id ? reimportedSession.id : s.currentSessionId,
          initialLoading: false,
        }));
        // The import endpoint already replaced history. Refresh membership in
        // case the update reached the server but its response was lost.
        void get().loadSessions();
        throw new Error(`Session history was reimported, but the Workspace move was not confirmed: ${reason}`);
      }
    } else {
      // All and Ungrouped do not identify a destination, so preserve the
      // current membership even when an older or partial response omits it.
      workspaceIds = session.workspaceIds ?? [];
      newSession = { ...reimportedSession, workspaceIds };
    }

    set((s) => ({
      sessions: s.sessions.map((session) =>
        session.id === id ? { ...newSession, workspaceIds } : session,
      ),
      currentSessionId:
        s.currentSessionId === id ? newSession.id : s.currentSessionId,
      initialLoading: false,
    }));
  },

  setInputDraft: (id: string, draft: string) => {
    set((s) => ({
      inputDrafts: { ...s.inputDrafts, [id]: draft },
      inputDraftRevisions: {
        ...(s.inputDraftRevisions ?? {}),
        [id]: (s.inputDraftRevisions?.[id] ?? 0) + 1,
      },
    }));
  },

  acceptServerEpoch: (epoch) => {
    if (!epoch) return;
    set((s) => {
      if (s.serverEpoch === epoch) return s;
      // A cold socket may deliver scoped live frames before its first
      // snapshot. Learning their already-declared epoch is not a restart.
      // Unknown or conflicting provenance still takes the retirement path.
      if (s.serverEpoch === null
          && Object.values(s.liveStreamBuffers).every(buffer => buffer.serverEpoch === epoch)
          && Object.values(s.terminalWatermarks).every(mark => mark.serverEpoch === epoch)) {
        return {
          serverEpoch: epoch,
          sessionTranscripts: Object.fromEntries(Object.entries(s.sessionTranscripts)
            .map(([id, transcript]) => [id, { ...transcript, serverEpoch: epoch }])),
        };
      }
      // A process restart invalidates runtime-only watermarks and transient
      // live buffers. Durable history, queue projections, and drafts remain.
      const runtimeMessages = Object.values(s.liveStreamBuffers).flatMap(
        (buffer) => buffer.messages,
      );
      const staleIds = new Set(runtimeMessages.flatMap(explicitMessageIdentity));
      const runtimeRefs = new Set(runtimeMessages);
      const runtimeShapes = new Set(runtimeMessages.map(messageShapeKey));
      // Durable rows are the Session's canonical window, not its mirrored
      // history — after a terminal reconcile that projection also contains the
      // runtime rows, and treating those as durable is what would keep a
      // retired epoch's tail alive.
      const durableMessages = s.currentSessionId
        ? durableRowsOf(s, s.currentSessionId)
        : [];
      const durableRefs = new Set(durableMessages);
      const durableIds = new Set(durableMessages.flatMap(explicitMessageIdentity));
      const durableShapeCounts = new Map<string, number>();
      for (const message of durableMessages) {
        const key = messageShapeKey(message);
        durableShapeCounts.set(key, (durableShapeCounts.get(key) ?? 0) + 1);
      }
      const retainedDurableShapes = new Map<string, number>();
      // Runtime rows of the retired epoch must not survive as a canonical tail;
      // their owning transcripts are reset to the durable window.
      const sessionTranscripts = Object.fromEntries(
        Object.entries(s.sessionTranscripts).map(([sid, transcript]) => {
          const session = s.sessions.find((candidate) => candidate.id === sid);
          return [
            sid,
            {
              ...transcript,
              runtime: [],
              anchorOffset: session?.historyTotal
                ?? transcript.window.total
                ?? transcript.anchorOffset,
              serverEpoch: epoch,
            } satisfies SessionTranscript,
          ];
        }),
      );
      const display = s.currentMessages.filter((message) => {
        if (isLocalMarker(message)) return true;
        // A row that carries a canonical offset is durable by construction and
        // must never be evicted here.
        if (isDurableRow(message)) return true;
        const ids = explicitMessageIdentity(message);
        if (runtimeRefs.has(message) && !durableRefs.has(message)) return false;
        if (ids.some((id) => staleIds.has(id))
            && !ids.some((id) => durableIds.has(id))) return false;
        const shape = messageShapeKey(message);
        if (!runtimeShapes.has(shape)) return true;
        const durableCount = durableShapeCounts.get(shape) ?? 0;
        const retained = retainedDurableShapes.get(shape) ?? 0;
        if (retained < durableCount) {
          retainedDurableShapes.set(shape, retained + 1);
          return true;
        }
        return false;
      });
      return {
        serverEpoch: epoch,
        liveStreamBuffers: {},
        terminalWatermarks: {},
        _sessionEventPatches: {},
        ...(runtimeMessages.length > 0
          ? {
              currentMessages: display,
              ...(s.currentSessionId
                ? { sessions: mirrorHistory(s.sessions, s.currentSessionId, display) }
                : {}),
            }
          : {}),
        sessionTranscripts,
      };
    });
  },

  beginUnscopedReplay: (sessionIds) => {
    set(() => ({
      // Keep the marker even when the snapshot has no session list.  The gate
      // below additionally requires replayed:true, so a legitimate unscoped
      // live frame is not permanently swallowed while the marker is pending.
      unscopedReplayPending: Object.fromEntries(
        [['*', true], ...[...new Set(sessionIds)].map((sessionId) => [sessionId, true])],
      ),
    }));
  },

  addMessage: (msg: Message) => {
    const touchSeq = (localTouchSeq += 1);
    set((s) => {
      const sid = s.currentSessionId;
      if (msg.role === 'system') markLocalMarker(msg);
      const row = msg.role === 'system' ? bindRuntimeKey(msg, `marker:${localTouchSeq}`) : msg;
      if (!sid) return { currentMessages: [...s.currentMessages, row] };
      const session = sessionOf(s, sid);
      const base = session
        ? ensureTranscript(s.sessionTranscripts, session)
        : { window: createWindow(), runtime: [], anchorOffset: 0, serverEpoch: null };
      const display = [...s.currentMessages, row];
      return {
        currentMessages: display,
        sessions: mirrorHistory(s.sessions, sid, display),
        ...withTranscript(s, sid, { ...base, runtime: [...base.runtime, row] }),
        _sessionLocalTouchedSeq: {
          ...s._sessionLocalTouchedSeq,
          [sid]: touchSeq,
        },
      };
    });
  },

  appendWorkerResultMarker: (sessionId, marker, meta, coverage, deferUntilCoverage = false) => {
    if (!sessionId || marker.role !== 'system') return false;
    const touchSeq = (localTouchSeq += 1);
    let appended = false;
    set((s) => {
      const session = sessionOf(s, sessionId);
      const base = s.sessionTranscripts[sessionId]
        ?? (session
          ? ensureTranscript(s.sessionTranscripts, session)
          : { window: createWindow(), runtime: [], anchorOffset: 0, serverEpoch: null });
      const markerId = marker.nativeItemId;
      const watermark = s.terminalWatermarks[sessionId];
      if (watermark) {
        const sameTerminal = Boolean(
          (meta.terminalKey && watermark.terminalKey
            && meta.terminalKey === watermark.terminalKey)
          || (meta.resultCursor !== undefined && watermark.resultCursor !== undefined
            && meta.resultCursor === watermark.resultCursor)
          || (meta.taskSeq !== undefined && watermark.taskSeq !== undefined
            && meta.taskSeq === watermark.taskSeq
            && !(meta.taskId && watermark.taskId && meta.taskId !== watermark.taskId)),
        );
        const comparableCursor = meta.resultCursor !== undefined
          && watermark.resultCursor !== undefined;
        const sameCursorDistinctIdentity = meta.taskSeq !== undefined
          && watermark.taskSeq !== undefined && meta.taskSeq === watermark.taskSeq
          && Boolean((meta.terminalKey && watermark.terminalKey
            && meta.terminalKey !== watermark.terminalKey)
            || (meta.taskId && watermark.taskId && meta.taskId !== watermark.taskId));
        if (!sameTerminal && comparableCursor && meta.resultCursor! < watermark.resultCursor!) {
          return s;
        }
        if (!sameTerminal && !comparableCursor && isOlderMeta(meta, watermark)
            && !sameCursorDistinctIdentity) return s;
      }
      if (markerId && (
        base.runtime.some((row) => row.nativeItemId === markerId)
        || (s.currentSessionId === sessionId
          && s.currentMessages.some((row) => row.nativeItemId === markerId))
      )) return s;

      markLocalMarker(marker);
      if (coverage?.historyEpoch && typeof coverage.historyRevision === 'number') {
        (marker as TerminalMarkerMessage)[terminalMarkerBoundary] = {
          historyEpoch: coverage.historyEpoch,
          historyRevision: coverage.historyRevision,
        };
      }
      if (deferUntilCoverage) {
        (marker as TerminalMarkerMessage)[terminalMarkerAwaitCoverage] = true;
      }
      const row = bindRuntimeKey(
        marker,
        markerId ? `marker:${markerId}` : `marker:${touchSeq}`,
      );
      const transcript: SessionTranscript = {
        ...base,
        runtime: [...base.runtime, row],
      };
      appended = true;
      const touched = {
        _sessionLocalTouchedSeq: {
          ...s._sessionLocalTouchedSeq,
          [sessionId]: touchSeq,
        },
      };
      if (s.currentSessionId !== sessionId) {
        return { ...withTranscript(s, sessionId, transcript), ...touched };
      }

      const display = projectTranscript(transcript, s.liveStreamBuffers[sessionId]);
      return {
        currentMessages: display,
        sessions: mirrorHistory(s.sessions, sessionId, display),
        ...withTranscript(s, sessionId, transcript),
        ...touched,
      };
    });
    return appended;
  },

  appendMessages: (msgs: Message[]) => {
    if (!msgs.length) return;
    const touchSeq = (localTouchSeq += 1);
    set((s) => {
      const sid = s.currentSessionId;
      const rows = msgs.map((msg, index) => {
        if (msg.role !== 'system') return msg;
        markLocalMarker(msg);
        return bindRuntimeKey(msg, `marker:${localTouchSeq}:${index}`);
      });
      if (!sid) return { currentMessages: [...s.currentMessages, ...rows] };
      const session = sessionOf(s, sid);
      const base = session
        ? ensureTranscript(s.sessionTranscripts, session)
        : { window: createWindow(), runtime: [], anchorOffset: 0, serverEpoch: null };
      const display = [...s.currentMessages, ...rows];
      return {
        currentMessages: display,
        sessions: mirrorHistory(s.sessions, sid, display),
        ...withTranscript(s, sid, { ...base, runtime: [...base.runtime, ...rows] }),
        _sessionLocalTouchedSeq: { ...s._sessionLocalTouchedSeq, [sid]: touchSeq },
      };
    });
  },

  appendLocalMessage: (sessionId, message) => {
    if (!sessionId || message.role !== 'user' || !message.content) return;
    const localMessage = withLocalUserIdentity(sessionId, message);
    const touchSeq = (localTouchSeq += 1);
    set((s) => {
      const target = s.sessions.find((session) => session.id === sessionId);
      if (!target) return s;
      const history = target.history || [];
      const alreadyInHistory = history.some((candidate) =>
        hasExplicitIdentityOverlap(candidate, localMessage),
      );
      const historyTotal = target.historyTotal ?? history.length;
      rememberLocalMessageOrigin(localMessage, historyTotal);
      const nextHistory = alreadyInHistory ? history : [...history, localMessage];
      const sessions = s.sessions.map((session) => session.id === sessionId
        ? {
            ...session,
            history: nextHistory,
            historyTotal: Math.max(
              session.historyTotal ?? history.length,
              nextHistory.length,
              historyTotal + (alreadyInHistory ? 0 : 1),
            ),
            // Steer HTTP acknowledgement can arrive after its assistant WS
            // summary. This local transcript echo owns no canonical preview.
            lastMessage: typeof session.summaryRevision === 'number'
              ? session.lastMessage : localMessage.content.slice(0, 200),
          }
        : session);
      const alreadyCurrent = s.currentMessages.some((candidate) =>
        hasExplicitIdentityOverlap(candidate, localMessage),
      );
      const appendHere = s.currentSessionId === sessionId && !alreadyCurrent;
      const display = appendHere ? [...s.currentMessages, localMessage] : s.currentMessages;
      const base = ensureTranscript(s.sessionTranscripts, target);
      return {
        sessions,
        _sessionLocalTouchedSeq: {
          ...s._sessionLocalTouchedSeq,
          [sessionId]: touchSeq,
        },
        ...(appendHere
          ? {
              currentMessages: display,
              ...withTranscript(s, sessionId, {
                ...base,
                runtime: [...base.runtime, bindRuntimeKey(localMessage, `local:${localTouchSeq}`)],
              }),
            }
          : {}),
      };
    });
  },

  getLiveStreamMessages: (sessionId, meta) => {
    const buffer = get().liveStreamBuffers[sessionId];
    // A missed result/running pair must not seed the new execution with the
    // previous execution's cumulative items or transient native aliases.
    if (!buffer || (meta && taskScopeKey(sessionId, meta, buffer) !== buffer.taskKey)) return [];
    return buffer.messages.slice();
  },

  canApplyLiveStream: (sessionId, meta) => {
    const state = get();
    if (meta.replayed === true && meta.executionSeq === undefined && meta.taskSeq === undefined && !meta.taskId
        && (state.unscopedReplayPending[sessionId]
          || (state.unscopedReplayPending['*']
            && state.unscopedReplayPending[sessionId] !== false))) return false;
    const terminal = state.terminalWatermarks[sessionId];
    if (isBlockedByTerminal(meta, terminal, 'stream')) return false;
    const previous = state.liveStreamBuffers[sessionId];
    return !previous || !isOlderMeta(meta, previous);
  },

  applyLiveStream: (sessionId, messages, meta) => {
    if (!messages.length) return false;
    let accepted = false;
    set((s) => {
      if (meta.replayed === true && meta.executionSeq === undefined && meta.taskSeq === undefined && !meta.taskId
          && (s.unscopedReplayPending[sessionId]
            || (s.unscopedReplayPending['*']
              && s.unscopedReplayPending[sessionId] !== false))) return s;
      const terminal = s.terminalWatermarks[sessionId];
      if (isBlockedByTerminal(meta, terminal, 'stream')) return s;
      const previous = s.liveStreamBuffers[sessionId];
      if (previous && isOlderMeta(meta, previous)) return s;
      const revision = Math.max(
        previous?.revision ?? 0,
        terminal?.revision ?? 0,
      ) + 1;
      const taskKey = taskScopeKey(sessionId, meta, previous);
      const session = sessionOf(s, sessionId);
      let base = session
        ? ensureTranscript(s.sessionTranscripts, session)
        : { window: createWindow(), runtime: [], anchorOffset: 0, serverEpoch: null };
      const replacing = previous && taskKey !== previous.taskKey;
      if (replacing) {
        base = deferRetiredProjection(base, previous);
        if (previous.messages.length) queueMicrotask(() => { void get().recoverSessionHistory(sessionId); });
      }
      const restoredStart = meta.restoredHistoryStart;
      // A cold client may know about a live turn before it has loaded any
      // history. Keeping its fallback offset of zero puts recovered rows
      // above the first loaded page when that page starts at a later offset.
      // A recovery cut may relocate this run, never an unrelated pending run.
      const canPlaceRecoveredRun = restoredStart !== undefined
        && base.runtime.every(row => runtimeKeyOf(row)?.startsWith(`slot:${taskKey}:`));
      if (canPlaceRecoveredRun) base = { ...base, anchorOffset: restoredStart };
      const buffer: LiveStreamBuffer = {
        ...meta,
        finalItemId: meta.finalItemId ?? (!replacing ? previous?.finalItemId : undefined),
        taskKey,
        historyStartOffset: canPlaceRecoveredRun ? restoredStart
          : replacing ? Math.max(base.window.total, base.anchorOffset)
          : previous?.historyStartOffset ?? base.anchorOffset,
        summaryBaseTotal: (!replacing ? previous?.summaryBaseTotal : undefined)
          ?? Math.max(session?.historyTotal ?? 0, base.window.total, base.anchorOffset),
        revision,
        messages: messages.slice(),
      };
      accepted = true;
      const replayPending = (meta.executionSeq !== undefined || meta.taskSeq !== undefined || Boolean(meta.taskId))
        && (s.unscopedReplayPending[sessionId]
          || s.unscopedReplayPending['*'])
        ? { ...s.unscopedReplayPending, [sessionId]: false }
        : s.unscopedReplayPending;
      // Keep each Session's own display projection in sync while it streams in
      // the background. Rebuilding runtime as `other rows + whole live buffer`
      // moves rows appended during the turn (Steer/queue delivery) in front of
      // stream blocks that had already appeared. Use the target Session's
      // current projection, then retain that exact interleaving in runtime.
      const selected = s.currentSessionId === sessionId;
      const targetDisplay = replacing ? projectTranscript(base) : selected
        ? s.currentMessages
        : previous?.projectionDisplay
          && previous.projectionWindow === base.window
          && previous.projectionRuntime === base.runtime
          ? previous.projectionDisplay
          : projectTranscript(base, previous);
      const projected = projectLiveRows(
        targetDisplay,
        previous,
        taskKey,
        buffer.messages,
        buffer.historyStartOffset ?? base.anchorOffset,
      );
      buffer.projectionIndexes = projected.indexes;
      buffer.projectionRefs = projected.refs;
      const runtime = projected.display.filter((row) => !isDurableRow(row));
      if (!selected) {
        buffer.projectionDisplay = projected.display;
        buffer.projectionWindow = base.window;
        buffer.projectionRuntime = runtime;
      }
      const transcript: SessionTranscript = {
        ...base,
        runtime,
      };
      if (selected) {
        return {
          liveStreamBuffers: { ...s.liveStreamBuffers, [sessionId]: buffer },
          unscopedReplayPending: replayPending,
          currentMessages: projected.display,
          ...withTranscript(s, sessionId, transcript),
        };
      }
      return {
        liveStreamBuffers: { ...s.liveStreamBuffers, [sessionId]: buffer },
        unscopedReplayPending: replayPending,
        ...withTranscript(s, sessionId, transcript),
      };
    });
    return accepted;
  },

  reconcileWorkerResult: (sessionId, event, meta) => {
    let accepted = false;
    let needsRecovery = false;
    set((s) => {
      const terminal = s.terminalWatermarks[sessionId];
      const previousBuffer = s.liveStreamBuffers[sessionId];
      const result = typeof event.result === 'string' ? event.result : '';
      const hasResult = result.trim().length > 0
        && !(event.historyTerminalId && event.status === 'error');
      const status = event.status === 'error'
        ? 'error'
        : event.status === 'cancelled' || event.cancelled
          ? 'cancelled'
          : 'done';
      const incomingTaskKey = taskScopeKey(sessionId, meta, previousBuffer);
      if (terminal) {
        // Backend terminal identity is stronger than taskSeq: reports and
        // compatibility tasks can have no taskSeq, and a cursor can be reused
        // across distinct task identities. resultCursor also lets an older
        // replay be rejected after a newer terminal has already been applied.
        const sameTerminalKey = Boolean(meta.terminalKey && terminal.terminalKey
          && meta.terminalKey === terminal.terminalKey);
        if (sameTerminalKey) return s;
        const hasComparableResultCursor = meta.resultCursor !== undefined
          && terminal.resultCursor !== undefined;
        if (hasComparableResultCursor && meta.resultCursor! <= terminal.resultCursor!) return s;

        const distinctTaskIdentity = Boolean(
          (meta.terminalKey && terminal.terminalKey
            && meta.terminalKey !== terminal.terminalKey)
          || (meta.resultCursor !== undefined && terminal.resultCursor !== undefined
            && meta.resultCursor !== terminal.resultCursor)
          || (meta.taskId && terminal.taskId && meta.taskId !== terminal.taskId),
        );
        const sameCursor = terminal.taskSeq !== undefined && meta.taskSeq !== undefined
          && terminal.taskSeq === meta.taskSeq;
        const sameCursorWithDistinctIdentity = sameCursor && distinctTaskIdentity;
        if (!hasComparableResultCursor && isOlderMeta(meta, terminal)
            && !sameCursorWithDistinctIdentity) return s;
        if (sameCursor && !distinctTaskIdentity) return s;
        if (meta.taskId && terminal.taskId && meta.taskId === terminal.taskId
            && !distinctTaskIdentity) return s;
      }
      if (previousBuffer && isOlderMeta(meta, previousBuffer)) return s;
      const coverage: TerminalCoverage = event.terminalCoverage ?? {
        ...(typeof event.historyEpoch === 'string' ? { historyEpoch: event.historyEpoch } : {}),
        ...(typeof event.historyRevision === 'number'
          ? { historyRevision: event.historyRevision }
          : {}),
      };
      if (coverage.historyEpoch || typeof coverage.historyRevision === 'number') {
        needsRecovery = true;
      }

      const session = sessionOf(s, sessionId);
      const base = session
        ? ensureTranscript(s.sessionTranscripts, session)
        : { window: createWindow(), runtime: [], anchorOffset: 0, serverEpoch: null };
      const markerId = workerResultMarkerId(sessionId, meta);
      if (markerId && (
        base.runtime.some((row) => row.nativeItemId === markerId)
        || (s.currentSessionId === sessionId
          && s.currentMessages.some((row) => row.nativeItemId === markerId))
      )) return s;
      const liveMessages = previousBuffer?.messages ?? [];
      // Native completion order can differ from the items' reserved display
      // order. Use the last completed item's identity, while an unfinished
      // later assistant still owns a result if its completion was missed.
      // Legacy/id-less streams keep their task-local last-assistant rule.
      let finalSlot = -1;
      if (previousBuffer?.finalItemId) {
        finalSlot = liveMessages.findLastIndex(message => message.role === 'assistant'
          && message.nativeItemId === previousBuffer.finalItemId);
        if (liveMessages.slice(finalSlot + 1).some(message =>
          message.role === 'assistant' && !completedLiveRows.has(message))) finalSlot = -1;
      }
      for (let index = liveMessages.length - 1; finalSlot < 0 && index >= 0; index -= 1) {
        if (liveMessages[index]!.role === 'assistant') {
          finalSlot = index;
          break;
        }
      }
      let finalized = liveMessages;
      let appendedResult = false;
      if (hasResult) {
        finalized = liveMessages.map((message, index) => {
          const next = index === finalSlot ? { ...message, content: result, ...(event.rawResult !== undefined || message.rawContent !== undefined ? { rawContent: event.rawResult ?? result } : {}) } : { ...message };
          inheritMessageIdentity(next, message);
          return next;
        });
        if (finalSlot < 0) {
          const row: Message = {
            role: 'assistant',
            content: result,
            ...(event.rawResult !== undefined ? { rawContent: event.rawResult } : {}),
            ...(meta.turnId ? { nativeItemId: `turn:${meta.turnId}` } : {}),
          };
          finalized = [...finalized, row];
          appendedResult = true;
        }
      }
      const finalResultRow = finalSlot >= 0 ? finalized[finalSlot] : finalized.at(-1);
      // Codex plan/diff are live turn summaries and never durable history
      // rows. Their own terminal is sufficient proof to retire them; waiting
      // for complete older history can strand them behind the DONE marker.
      // Keep every ordinary native item under the existing coverage rules.
      finalized = finalized.filter(row => !row.nativeAggregate);
      const revision = Math.max(
        previousBuffer?.revision ?? 0,
        terminal?.revision ?? 0,
      ) + 1;

      // Authoritative convergence for a replayed turn: when the terminal
      // event carries a coverage revision that the loaded durable window
      // already satisfies, the canonical history already holds this task's
      // rows.  The live rows are then a replay/reconnect echo of durable
      // content, not new blocks.  The check is structural — the finalized
      // rows must line up, in order, with the window rows that end at the
      // runtime anchor (anchorOffset - K .. anchorOffset - 1) — and guarded
      // by exact role+content equality, so identity is never guessed from
      // body text or an arbitrary ordinal and a legitimate new delta whose
      // body differs (or that extends past the anchor) is never swallowed.
      // Providers without a coverage revision on the terminal event keep the
      // pre-existing behaviour unchanged.
      let convergedReplay = false;
      if (typeof coverage.historyRevision === 'number'
          && base.window.revision >= coverage.historyRevision
          && finalized.length > 0 && !appendedResult) {
        const start = base.anchorOffset - finalized.length;
        if (start >= 0) {
          let allMatch = true;
          for (let index = 0; index < finalized.length; index += 1) {
            const durable = base.window.rows.get(start + index);
            const row = finalized[index]!;
            if (!durable || durable.role !== row.role
                || durable.content !== row.content) {
              allMatch = false;
              break;
            }
          }
          convergedReplay = allMatch;
        }
      }
      if (convergedReplay) {
        // The window is authoritative and already covers the task: recovery
        // would re-fetch the same rows and converge nothing.
        needsRecovery = false;
      }

      // The task's finalized rows keep their runtime order: rows another path
      // appended while the task was running (a Steer or a delivered user row)
      // stay in front of the result, which is the order the backend persists.
      const previousLiveKeys = new Set(liveMessages.map((row, slot) =>
        liveProjectionKeys(row, { taskKey: previousBuffer?.taskKey ?? incomingTaskKey, slot })[0]!,
      ));
      const keptRuntime = base.runtime.filter((row) => {
        const key = runtimeKeyOf(row);
        return key === null || !previousLiveKeys.has(key);
      });
      const finalizedRuntime = convergedReplay ? [] : finalized.map((row, slot) =>
        bindRuntimeKey(row, liveProjectionKeys(row, { taskKey: incomingTaskKey, slot })[0]!),
      );
      let nextTranscript: SessionTranscript = {
        ...base,
        runtime: [...keptRuntime, ...finalizedRuntime],
      };

      // Re-project in place, keeping display order. Rows that exist only in the
      // rendered projection (seeded state) are adopted so a rebuild keeps them.
      // A converged replay must not adopt: the replayed live rows duplicate
      // rows the window already holds, and adopting them would re-append the
      // very duplication the convergence just removed.
      const isCurrent = s.currentSessionId === sessionId;
      if (isCurrent && !convergedReplay) {
        const tracked = new Set(nextTranscript.runtime);
        const trackedKeys = new Set(
          nextTranscript.runtime
            .map((row) => runtimeKeyOf(row))
            .filter((key): key is string => key !== null),
        );
        // The leading run that already mirrors the window (same order, role and
        // body) is this projection's own copy of those canonical rows, exactly
        // as in applyHistoryPage: adopting it would emit it a second time next
        // to its window row.
        const windowList = windowRows(nextTranscript.window);
        let mirrored = 0;
        while (
          mirrored < s.currentMessages.length
          && mirrored < windowList.length
          && s.currentMessages[mirrored]!.role === windowList[mirrored]!.role
          && s.currentMessages[mirrored]!.content === windowList[mirrored]!.content
        ) {
          mirrored += 1;
        }
        const adopted = s.currentMessages.slice(mirrored).filter((row) => {
          if (isDurableRow(row) || tracked.has(row)) return false;
          // A row that already carries a runtime key is this transcript's own
          // previous version of a row (a superseded live buffer object), not an
          // untracked row that needs adopting.
          const key = runtimeKeyOf(row);
          return key === null || (!trackedKeys.has(key) && !previousLiveKeys.has(key));
        });
        if (adopted.length > 0) {
          nextTranscript = { ...nextTranscript, runtime: [...adopted, ...nextTranscript.runtime] };
        }
      }
      if (previousBuffer?.taskKey && hasResult && coverage.historyEpoch
          && Number.isSafeInteger(coverage.historyRevision)
          && previousBuffer.historyStartOffset !== undefined) {
        const finalRow = finalResultRow;
        if (finalRow?.role === 'assistant') {
          nextTranscript = {
            ...nextTranscript,
            completedRuns: [...(nextTranscript.completedRuns ?? []), {
              taskKey: incomingTaskKey,
              start: previousBuffer.historyStartOffset,
              epoch: coverage.historyEpoch,
              revision: coverage.historyRevision!,
              historyTerminalId: event.historyTerminalId,
              ...(terminal?.historyEpoch === coverage.historyEpoch
                && typeof terminal.historyRevision === 'number'
                && terminal.historyRevision < coverage.historyRevision!
                ? { precedingRevision: terminal.historyRevision } : {}),
              finalRow,
            }],
          };
          nextTranscript = convergeCompletedRuns(nextTranscript);
        }
      }
      const display = isCurrent && finalized.length > 0
        ? projectTranscript(nextTranscript, previousBuffer)
        : s.currentMessages;

      const sessions = s.sessions.map((candidate) => {
        if (candidate.id !== sessionId) return candidate;
        // Only the selected Session has a rendered projection to mirror. A
        // background Session keeps its own canonical history and receives just
        // the finalized rows, so a result for Session B can never rewrite B's
        // history from the chat pane of Session A.
        const history = isCurrent
          ? canonicalHistory(display)
          : appendCanonicalRows(candidate.history ?? [], finalized);
        return {
          ...candidate,
          history,
          historyTotal: Math.max(
            candidate.historyTotal ?? history.length,
            history.length,
            (candidate.historyTotal ?? 0) + (appendedResult ? 1 : 0),
          ),
          lastMessage: hasResult ? result.slice(0, 200) : candidate.lastMessage,
          lastResult: {
            status,
            result,
            timestamp: new Date().toISOString(),
            ...(meta.taskSeq !== undefined ? { taskSeq: meta.taskSeq } : {}),
            ...(meta.taskId !== undefined ? { taskId: meta.taskId } : {}),
          },
          // Mirror the durable terminal this event describes into the bounded
          // per-task index, so a task that just completed gets its own explicit
          // report action immediately instead of waiting for the next list read.
          // The history boundary comes from the terminal coverage, which is the
          // same epoch/revision the server validates the tail block against.
          terminalResults: mergeTerminalIdentity(candidate.terminalResults, {
            status,
            ...(meta.taskId !== undefined ? { taskId: meta.taskId } : {}),
            ...(meta.taskSeq !== undefined ? { taskSeq: meta.taskSeq } : {}),
            ...(meta.terminalKey !== undefined ? { terminalKey: meta.terminalKey } : {}),
            ...(meta.resultCursor !== undefined ? { resultCursor: meta.resultCursor } : {}),
            ...(coverage.historyEpoch ? { historyEpoch: coverage.historyEpoch } : {}),
            ...(typeof coverage.historyRevision === 'number'
              ? { historyRevision: coverage.historyRevision } : {}),
          }),
        };
      });

      accepted = true;
      const needsRecoveryFlag = needsRecovery;
      if (needsRecoveryFlag) {
        // Authoritative recovery: the result's `terminalCoverage` says the
        // durable history now covers this task, so converge the runtime rows
        // onto the canonical rows instead of trusting the stream's shape.
        queueMicrotask(() => {
          // A resync snapshot can supply this durable tail in the same turn.
          // Avoid another HTTP read once the versioned final row is present.
          const window = get().sessionTranscripts[sessionId]?.window;
          if (window && coverage.historyEpoch === window.epoch
              && typeof coverage.historyRevision === 'number'
              && window.revision >= coverage.historyRevision
              && (window.total === 0 || window.rows.has(window.total - 1))) return;
          void get().recoverSessionHistory(sessionId);
        });
      }
      return {
        sessions,
        liveStreamBuffers: Object.fromEntries(
          Object.entries(s.liveStreamBuffers).filter(([id]) => id !== sessionId),
        ),
        terminalWatermarks: {
          ...s.terminalWatermarks,
          [sessionId]: {
            ...meta,
            status,
            revision,
            ...(coverage.historyEpoch ? { historyEpoch: coverage.historyEpoch } : {}),
            ...(typeof coverage.historyRevision === 'number'
              ? { historyRevision: coverage.historyRevision }
              : {}),
          },
        },
        _sessionLocalTouchedSeq: {
          ...s._sessionLocalTouchedSeq,
          [sessionId]: (localTouchSeq += 1),
        },
        ...(s.currentSessionId === sessionId ? { currentMessages: display } : {}),
        ...withTranscript(s, sessionId, nextTranscript),
      };
    });
    return accepted;
  },

  /**
   * Apply an authoritative history page to a Session transcript.
   *
   * Shared by focus refresh, lazy paging, session entry and terminal recovery so
   * there is exactly one place that decides which canonical rows are loaded.
   */
  applyHistoryPage: (sessionId, page: HistoryPage) => {
    let accepted = false;
    set((s) => {
      const session = sessionOf(s, sessionId);
      if (!session) return s;
      const base = ensureTranscript(s.sessionTranscripts, session);
      // Reuse this merge: copying and tagging a long loaded window twice
      // contributes no additional authority check inside the same store set.
      const merged = mergeWindowPage(base.window, page);
      accepted = merged.accepted;
      return applyHistoryPageToState(s, sessionId, page, base, merged);
    });
    return accepted;
  },

  /** Recover the canonical tail after a terminal event's coverage boundary. */
  recoverSessionHistory: async (sessionId) => {
    if (isLocalSessionIdentity(sessionId)) return;
    const requestSeq = (get()._historyRefreshSeq[sessionId] ?? 0) + 1;
    set((s) => ({
      _historyRefreshSeq: { ...s._historyRefreshSeq, [sessionId]: requestSeq },
    }));
    try {
      const data = await fetchSessionHistory(sessionId, 0, historyPageSize());
      if (get()._historyRefreshSeq[sessionId] !== requestSeq) return;
      get().applyHistoryPage(sessionId, data as HistoryPage);
    } catch {
      // Recovery is best effort; the runtime rows remain visible and a later
      // refresh (focus/reconnect) converges them.
    }
  },

  applyWorkerStatus: (sessionId, status, meta, terminal = false) => {
    if (!sessionId) return false;
    let accepted = false;
    set((s) => {
      const watermark = s.terminalWatermarks[sessionId];
      if (isBlockedByTerminal(meta, watermark, status || 'idle')) return s;
      const previous = s.liveStreamBuffers[sessionId];
      const captureHistoryBoundary = (): number => {
        const session = sessionOf(s, sessionId);
        if (!session) return 0;
        const transcript = ensureTranscript(s.sessionTranscripts, session);
        return Math.max(
          session.historyTotal ?? session.history?.length ?? 0,
          transcript.window.total,
          transcript.anchorOffset,
        );
      };
      // A late status must not move the Session projection back to an older
      // task while the current live buffer remains authoritative.  Keep the
      // legacy/taskId-only path compatible by applying this guard only when a
      // taskSeq is present on either side.
      if (previous
          && (meta.executionSeq !== undefined || previous.executionSeq !== undefined
            || meta.taskSeq !== undefined || previous.taskSeq !== undefined)
          && isOlderMeta(meta, previous)) return s;
      if (previous && status === 'running'
          && ((meta.executionSeq !== undefined
            && (!sameWorkerGeneration(meta, previous)
              || previous.executionSeq === undefined || meta.executionSeq > previous.executionSeq))
            || (meta.executionSeq === undefined && meta.taskSeq !== undefined
              && previous.taskSeq !== undefined && meta.taskSeq > previous.taskSeq))) {
        // A new task on the same worker starts a fresh transient turn. Keep an
        // empty task-scoped watermark instead of deleting the buffer outright:
        // a late old delta must be rejected during the gap before the first
        // new-task delta arrives.
        const revision = Math.max(
          previous.revision,
          s.terminalWatermarks[sessionId]?.revision ?? 0,
        ) + 1;
        const nextBuffers = { ...s.liveStreamBuffers };
        nextBuffers[sessionId] = {
          workerId: meta.workerId,
          generation: meta.generation,
          taskSeq: meta.taskSeq,
          executionSeq: meta.executionSeq,
          taskId: meta.taskId,
          taskKey: taskScopeKey(sessionId, meta),
          historyStartOffset: captureHistoryBoundary(),
          revision,
          messages: [],
        };
        accepted = true;
        const base = s.sessionTranscripts[sessionId];
        const transcript = base ? deferRetiredProjection(base, previous) : undefined;
        if (previous.messages.length) queueMicrotask(() => { void get().recoverSessionHistory(sessionId); });
        return {
          liveStreamBuffers: nextBuffers,
          ...(transcript ? {
            ...withTranscript(s, sessionId, transcript),
            ...(s.currentSessionId === sessionId ? { currentMessages: projectTranscript(transcript) } : {}),
          } : {}),
          sessions: s.sessions.map((session) => session.id === sessionId
            ? { ...session, workerId: meta.workerId ?? session.workerId, workerStatus: status,
                ...workerStatusMetadata(meta) }
            : session),
          _sessionWsTouchedSeq: { ...s._sessionWsTouchedSeq, [sessionId]: (wsTouchSeq += 1) },
        };
      }
      accepted = true;
      const next = {
        sessions: s.sessions.map((session) => session.id === sessionId
          ? {
              ...session,
              workerId: terminal ? null : meta.workerId ?? session.workerId,
              workerStatus: status,
              ...workerStatusMetadata(meta),
            }
          : session),
        _sessionWsTouchedSeq: { ...s._sessionWsTouchedSeq, [sessionId]: (wsTouchSeq += 1) },
      };
      if (!terminal && status === 'running' && !previous
          && (meta.executionSeq !== undefined || meta.taskSeq !== undefined || Boolean(meta.taskId))) {
        const nextBuffers = { ...s.liveStreamBuffers };
        nextBuffers[sessionId] = {
          ...meta,
          taskKey: taskScopeKey(sessionId, meta),
          historyStartOffset: captureHistoryBoundary(),
          revision: Math.max(0, watermark?.revision ?? 0) + 1,
          messages: [],
        };
        return { ...next, liveStreamBuffers: nextBuffers };
      }
      if (!terminal && status === 'running' && previous
          && previous.historyStartOffset === undefined
          && (meta.taskSeq === undefined || previous.taskSeq === meta.taskSeq)) {
        return {
          ...next,
          liveStreamBuffers: {
            ...s.liveStreamBuffers,
            [sessionId]: {
              ...previous,
              historyStartOffset: captureHistoryBoundary(),
            },
          },
        };
      }
      if (terminal) {
        const revision = Math.max(
          previous?.revision ?? 0,
          watermark?.revision ?? 0,
        ) + 1;
        const nextBuffers = { ...s.liveStreamBuffers };
        delete nextBuffers[sessionId];
        const base = s.sessionTranscripts[sessionId];
        const transcript = base && previous ? retireLiveProjection(base, previous) : base;
        if (previous?.messages.length) queueMicrotask(() => { void get().recoverSessionHistory(sessionId); });
        return {
          ...next,
          liveStreamBuffers: nextBuffers,
          ...(transcript && transcript !== base ? {
            ...withTranscript(s, sessionId, transcript),
            ...(s.currentSessionId === sessionId ? { currentMessages: projectTranscript(transcript) } : {}),
          } : {}),
          terminalWatermarks: {
            ...s.terminalWatermarks,
            [sessionId]: { ...meta, status: status || 'terminal', revision },
          },
        };
      }
      return next;
    });
    return accepted;
  },

  clearLiveStream: (sessionId) => {
    set((s) => {
      const buffer = s.liveStreamBuffers[sessionId];
      if (!buffer) return s;
      const liveStreamBuffers = { ...s.liveStreamBuffers };
      delete liveStreamBuffers[sessionId];
      // Lifecycle replacement ends this live projection even without a result.
      // Preserve durable window rows and locally owned user/queue rows; only
      // the interrupted buffer's task slots cease to be authoritative.
      const base = s.sessionTranscripts[sessionId];
      if (!base) return { liveStreamBuffers };
      const transcript = retireLiveProjection(base, buffer);
      if (buffer.messages.length) queueMicrotask(() => { void get().recoverSessionHistory(sessionId); });
      return { liveStreamBuffers, ...withTranscript(s, sessionId, transcript),
        ...(s.currentSessionId === sessionId ? { currentMessages: projectTranscript(transcript) } : {}),
      };
    });
  },

  appendQueuedMessage: (sessionId, item) => {
    if (!item.id || !item.text.trim()) return;
    const touchSeq = (localTouchSeq += 1);
    const localMessage: Message = {
      role: 'user',
      content: item.text,
      ...(item.parts ? { parts: item.parts } : {}),
      queueItemIds: [item.id],
    };
    set((s) => {
      const target = s.sessions.find((session) => session.id === sessionId);
      if (!target) return s;
      const history = target.history || [];
      const historyHasItem = history.some((message) =>
        queueIds(message).some((id) => queueIdMatches(id, item.id)),
      );
      const currentHasItem = s.currentSessionId === sessionId
        && s.currentMessages.some((message) =>
          queueIds(message).some((id) => queueIdMatches(id, item.id)),
        );
      const historyTotal = target.historyTotal ?? history.length;
      rememberLocalMessageOrigin(localMessage, historyTotal);
      const nextHistory = historyHasItem ? history : [...history, localMessage];
      const existingHistoryMessage = history.find((message) =>
        queueIds(message).some((id) => queueIdMatches(id, item.id)),
      );
      const currentMessage = existingHistoryMessage ?? localMessage;
      const base = ensureTranscript(s.sessionTranscripts, target);
      const runtimeHasItem = base.runtime.some(message =>
        queueIds(message).some(id => queueIdMatches(id, item.id)));
      const sessions = s.sessions.map((session) => session.id === sessionId
        ? {
            ...session,
            history: nextHistory,
            historyTotal: typeof session.summaryRevision === 'number' ? session.historyTotal : Math.max(
              session.historyTotal ?? history.length,
              nextHistory.length,
              historyTotal + (historyHasItem ? 0 : 1),
            ),
            lastMessage: typeof session.summaryRevision === 'number' ? session.lastMessage : item.text.slice(0, 200),
          }
        : session);
      return {
        sessions,
        ...(!runtimeHasItem && !historyHasItem
          ? withTranscript(s, sessionId, { ...base,
              runtime: [...base.runtime, bindRuntimeKey(currentMessage, `queued:${sessionId}:${item.id}`)],
            })
          : {}),
        _pendingQueueIds: {
          ...s._pendingQueueIds,
          [sessionId]: new Set([
            ...(s._pendingQueueIds[sessionId] ?? []),
            canonicalQueueId(item.id),
          ]),
        },
        _sessionLocalTouchedSeq: {
          ...s._sessionLocalTouchedSeq,
          [sessionId]: touchSeq,
        },
        ...(s.currentSessionId === sessionId && !currentHasItem
          ? { currentMessages: [...s.currentMessages, currentMessage] }
          : {}),
      };
    });
  },

  updateQueuedMessage: (sessionId, item) => {
    if (!sessionId || !item.id || !item.text.trim()) return;
    const update = (message: Message, pendingIds: Set<string>): Message => {
      if (!queueIds(message).some((id) => queueSetMatches(pendingIds, id))) return message;
      if (!queueIds(message).some((id) => queueIdMatches(id, item.id))) return message;
      const next: Message = {
        ...message,
        content: item.text,
        ...(item.parts ? { parts: item.parts } : {}),
      };
      if (!item.parts) delete next.parts;
      copyLocalMessageOrigin(next, message);
      inheritMessageIdentity(next, message);
      const key = runtimeKeyOf(message);
      if (key !== null) bindRuntimeKey(next, key);
      return next;
    };
    set((s) => {
      const target = s.sessions.find((session) => session.id === sessionId);
      if (!target) return s;
      const pendingIds = s._pendingQueueIds[sessionId] ?? new Set<string>();
      const history = (target.history || []).map((message) => update(message, pendingIds));
      const currentMessages = s.currentSessionId === sessionId
        ? s.currentMessages.map((message) => update(message, pendingIds))
        : s.currentMessages;
      const changed = history.some((message, index) => message !== target.history?.[index])
        || (s.currentSessionId === sessionId
          && currentMessages.some((message, index) => message !== s.currentMessages[index]));
      if (!changed) return s;
      return {
        sessions: s.sessions.map((session) => session.id === sessionId
          ? { ...session, history, lastMessage: typeof session.summaryRevision === 'number' ? session.lastMessage : item.text.slice(0, 200) }
          : session),
        ...(s.sessionTranscripts[sessionId] ? withTranscript(s, sessionId, {
          ...s.sessionTranscripts[sessionId]!,
          runtime: s.sessionTranscripts[sessionId]!.runtime.map(message => update(message, pendingIds)),
        }) : {}),
        ...(s.currentSessionId === sessionId ? { currentMessages } : {}),
        _sessionLocalTouchedSeq: {
          ...s._sessionLocalTouchedSeq,
          [sessionId]: (localTouchSeq += 1),
        },
      };
    });
  },

  removeQueuedMessage: (sessionId, queueItemId) => {
    if (!sessionId || !queueItemId) return;
    set((s) => {
      const removePending = (message: Message): Message | null => {
        const pendingIds = s._pendingQueueIds[sessionId] ?? new Set<string>();
        if (!queueIds(message).some((id) => queueSetMatches(pendingIds, id))) return message;
        if (!queueIds(message).some((id) => queueIdMatches(id, queueItemId))) return message;
        return null;
      };
      const target = s.sessions.find((session) => session.id === sessionId);
      if (!target) return s;
      const history = (target.history || []).map(removePending).filter(
        (message): message is Message => message !== null,
      );
      const currentMessages = s.currentSessionId === sessionId
        ? s.currentMessages.map(removePending).filter(
          (message): message is Message => message !== null,
        )
        : s.currentMessages;
      const nextPendingIds = new Set(s._pendingQueueIds[sessionId] ?? []);
      for (const pendingId of nextPendingIds) {
        if (queueIdMatches(pendingId, queueItemId)) nextPendingIds.delete(pendingId);
      }
      if (history.length === (target.history || []).length
          && currentMessages.length === s.currentMessages.length
          && nextPendingIds.size === (s._pendingQueueIds[sessionId] ?? new Set()).size) return s;
      return {
        sessions: s.sessions.map((session) => session.id === sessionId
          ? { ...session, history }
          : session),
        ...(s.sessionTranscripts[sessionId] ? withTranscript(s, sessionId, {
          ...s.sessionTranscripts[sessionId]!,
          runtime: s.sessionTranscripts[sessionId]!.runtime.map(removePending).filter(
            (message): message is Message => message !== null),
        }) : {}),
        ...(s.currentSessionId === sessionId ? { currentMessages } : {}),
        _pendingQueueIds: { ...s._pendingQueueIds, [sessionId]: nextPendingIds },
        _sessionLocalTouchedSeq: {
          ...s._sessionLocalTouchedSeq,
          [sessionId]: (localTouchSeq += 1),
        },
      };
    });
  },

  appendDeliveredMessages: (sessionId: string, msgs: Message[], meta?: LiveStreamMeta, summary?: Partial<Session>) => {
    if (!msgs.length) return;
    const touchSeq = (localTouchSeq += 1);
    const localMessages = msgs.map((message) => ({
      ...(message.role === 'user' ? withLocalUserIdentity(sessionId, message) : message),
    }));
    set((s) => {
      const pendingIds = s._pendingQueueIds[sessionId] ?? new Set<string>();
      const selected = s.currentSessionId === sessionId;
      const base = sessionOf(s, sessionId)
        ? ensureTranscript(s.sessionTranscripts, sessionOf(s, sessionId)!)
        : { window: createWindow(), runtime: [], anchorOffset: 0, serverEpoch: null };
      const selectedMessages = selected
        ? [...s.currentMessages]
        : projectTranscript(base, s.liveStreamBuffers[sessionId]);
      const existingIds = new Set(
        selectedMessages.flatMap((message) => explicitMessageIdentity(message)),
      );
      const currentAppend: Message[] = [];
      let currentChanged = false;
      for (const message of localMessages) {
        const ids = explicitMessageIdentity(message);
        const queueMatch = selectedMessages.findIndex((candidate) =>
          queueIds(candidate).some((candidateId) =>
            queueIds(message).some((incomingId) => queueIdMatches(candidateId, incomingId)),
          ),
        );
        if (queueMatch >= 0 && queueIds(selectedMessages[queueMatch]!).some((id) => queueSetMatches(pendingIds, id))) {
          const updated = { ...selectedMessages[queueMatch], ...message };
          copyLocalMessageOrigin(updated, selectedMessages[queueMatch]!);
          inheritMessageIdentity(updated, selectedMessages[queueMatch]!);
          const key = runtimeKeyOf(selectedMessages[queueMatch]!);
          if (key !== null) bindRuntimeKey(updated, key);
          selectedMessages[queueMatch] = updated;
          currentChanged = true;
          continue;
        }
        // A duplicate WS delivery event must not render the same hand-off
        // twice. Distinct queue/native ids are allowed to carry identical
        // text, so sameMessage() is intentionally not used here.
        if (ids.some((id) => existingIds.has(id))) continue;
        currentAppend.push(message);
        ids.forEach((id) => existingIds.add(id));
      }

      const deliveredIds = new Set(s._deliveredQueueIds?.[sessionId] ?? []);
      const previouslyDelivered = new Set(deliveredIds);
      localMessages
        .flatMap((message) => queueIds(message))
        .forEach((id) => deliveredIds.add(canonicalQueueId(id)));
      const sessions = s.sessions.map((session) => {
        if (session.id !== sessionId) return session;
        const history = session.history || [];
        const nextHistory = history.slice();
        const historyIds = new Set(history.flatMap((message) => explicitMessageIdentity(message)));
        const historyAppend: Message[] = [];
        let added = 0;
        for (const message of localMessages) {
          const ids = explicitMessageIdentity(message);
          const queueMatch = nextHistory.findIndex((candidate) =>
            queueIds(candidate).some((candidateId) =>
              queueIds(message).some((incomingId) => queueIdMatches(candidateId, incomingId)),
            ),
          );
          if (queueMatch >= 0 && queueIds(nextHistory[queueMatch]!).some((id) => queueSetMatches(pendingIds, id))) {
            const updated = { ...nextHistory[queueMatch], ...message };
            copyLocalMessageOrigin(updated, nextHistory[queueMatch]!);
            inheritMessageIdentity(updated, nextHistory[queueMatch]!);
            const key = runtimeKeyOf(nextHistory[queueMatch]!);
            if (key !== null) bindRuntimeKey(updated, key);
            nextHistory[queueMatch] = updated;
            continue;
          }
          if (queueIds(message).some((id) => queueSetMatches(previouslyDelivered, id))) continue;
          if (ids.some((id) => historyIds.has(id))) continue;
          rememberLocalMessageOrigin(
            message,
            (session.historyTotal ?? history.length) + added,
          );
          historyAppend.push(message);
          ids.forEach((id) => historyIds.add(id));
          added += 1;
        }
        // Keep the local projection even for summary=1 cards.  The rows carry
        // transient queue identity and are reconciled against the next
        // canonical history response; leaving the projection empty is what
        // made A→B→A erase an otherwise successful hand-off.
        nextHistory.push(...historyAppend);
        const last = localMessages[localMessages.length - 1];
        const next = preserveNewerSummary(session, {
          ...session,
          history: nextHistory,
          historyTotal: Math.max(
            (session.historyTotal ?? history.length) + added,
            nextHistory.length,
          ),
          lastMessage: last?.content.slice(0, 200) ?? session.lastMessage,
          ...(summary ?? {}),
        }, s.terminalWatermarks[sessionId], summary ?? {});
        const live = s.liveStreamBuffers[sessionId];
        // write/drain can yield to stdout before the input receipt is sent.
        // This exact execution's input prefix precedes its streamed response,
        // even when the receipt advances the history/summary revisions later.
        // A Steer/unrelated execution or a summary covering later history does
        // not qualify. Keep the input's canonical cursor and lastUserPreview.
        if (live && meta?.executionSeq !== undefined && live.executionSeq === meta.executionSeq
            && meta.workerId && live.workerId === meta.workerId
            && meta.generation !== undefined && live.generation === meta.generation
            && (live.summaryBaseTotal ?? live.historyStartOffset) !== undefined && typeof summary?.historyTotal === 'number'
            && summary.historyTotal <= (live.summaryBaseTotal ?? live.historyStartOffset)! + localMessages.length) {
          const response = live.messages.findLast(row => row.role === 'assistant' && row.content);
          if (response) return { ...next, lastMessage: response.content.slice(0, 200),
            lastDisplayPreview: response.content.slice(0, 200), lastAssistantPreview: response.content.slice(0, 200) };
        }
        return next;
      });

      const deliveredRuntime = base.runtime.map(row => {
        const incoming = localMessages.find(message => queueIds(message).some(id =>
          queueIds(row).some(existing => queueIdMatches(existing, id))));
        if (!incoming) return row;
        const updated = { ...row, ...incoming };
        copyLocalMessageOrigin(updated, row);
        inheritMessageIdentity(updated, row);
        const key = runtimeKeyOf(row);
        if (key !== null) bindRuntimeKey(updated, key);
        return updated;
      });
      const runtimeRows = currentAppend.length > 0
        ? currentAppend.map((row, index) =>
            bindRuntimeKey(row, `delivered:${touchSeq}:${index}`),
          )
        : [];
      const deliveryDisplay = [...selectedMessages, ...currentAppend];
      const display = placeDeliveredInput(deliveryDisplay, localMessages,
        s.liveStreamBuffers[sessionId], meta);
      const runtime = placeDeliveredInput([...deliveredRuntime, ...runtimeRows], localMessages,
        s.liveStreamBuffers[sessionId], meta);
      return {
        sessions,
        _pendingQueueIds: {
          ...s._pendingQueueIds,
          [sessionId]: new Set(
            [...pendingIds].filter((pendingId) => !queueSetMatches(deliveredIds, pendingId)),
          ),
        },
        _deliveredQueueIds: {
          ...(s._deliveredQueueIds ?? {}),
          [sessionId]: deliveredIds,
        },
        _sessionLocalTouchedSeq: {
          ...s._sessionLocalTouchedSeq,
          [sessionId]: touchSeq,
        },
        ...(selected && (currentAppend.length || currentChanged || display !== deliveryDisplay)
          ? { currentMessages: display }
          : {}),
        ...withTranscript(s, sessionId, { ...base, runtime }),
      };
    });
  },

  patchSessionSettings: async (sessionId, patch, persist) => {
    const current = get().sessions.find((session) => session.id === sessionId);
    if (!current) throw new Error('Session not found');
    const previous = get().sessionSettingMutations[sessionId];
    const sequence = (previous?.sequence ?? 0) + 1;
    const rollback = pickSessionSettings(current);
    const authoritative = previous?.authoritative ?? rollback;
    const touchSeq = (settingsTouchSeq += 1);

    set((s) => ({
      sessions: s.sessions.map((session) =>
        session.id === sessionId ? mergeSessionSettingPatch(session, patch) : session,
      ),
      sessionSettingMutations: {
        ...s.sessionSettingMutations,
        [sessionId]: {
          sequence,
          pending: true,
          patch,
          rollback,
          authoritative,
          error: null,
        },
      },
      _sessionSettingsTouchedSeq: {
        ...s._sessionSettingsTouchedSeq,
        [sessionId]: touchSeq,
      },
    }));

    try {
      const response = await persist(sessionId, patch as SettingsBody);
      const responsePatch =
        response && 'id' in response && response.id === sessionId
          ? pickSessionSettings(response)
          : {};
      const latest = get().sessionSettingMutations[sessionId];
      if (!latest || latest.sequence !== sequence) {
        // An A response may improve the rollback baseline, but it must never
        // replace the newer optimistic B value rendered by the store.
        if (latest?.pending && Object.keys(responsePatch).length > 0) {
          set((s) => ({
            sessionSettingMutations: {
              ...s.sessionSettingMutations,
              [sessionId]: { ...latest, authoritative: responsePatch },
            },
          }));
        }
        return { response, applied: false, stale: true };
      }

      const settled = { ...patch, ...responsePatch };
      const settledTouchSeq = (settingsTouchSeq += 1);
      set((s) => ({
        sessions: s.sessions.map((session) =>
          session.id === sessionId ? mergeSessionSettingPatch(session, settled) : session,
        ),
        sessionSettingMutations: {
          ...s.sessionSettingMutations,
          [sessionId]: {
            ...latest,
            pending: false,
            patch: undefined,
            authoritative: settled,
            error: null,
          },
        },
        _sessionSettingsTouchedSeq: {
          ...s._sessionSettingsTouchedSeq,
          [sessionId]: settledTouchSeq,
        },
      }));
      return { response, applied: true, stale: false };
    } catch (error) {
      const message = errorMessage(error);
      const latest = get().sessionSettingMutations[sessionId];
      if (!latest || latest.sequence !== sequence) {
        // An old failure is obsolete too: it must not toast or roll back B.
        return {
          response: { error: message },
          applied: false,
          stale: true,
        };
      }
      const rollbackTouchSeq = (settingsTouchSeq += 1);
      set((s) => ({
        sessions: s.sessions.map((session) =>
          session.id === sessionId
            ? mergeSessionSettingPatch(session, latest.authoritative)
            : session,
        ),
        sessionSettingMutations: {
          ...s.sessionSettingMutations,
          [sessionId]: {
            ...latest,
            pending: false,
            patch: undefined,
            error: message,
          },
        },
        _sessionSettingsTouchedSeq: {
          ...s._sessionSettingsTouchedSeq,
          [sessionId]: rollbackTouchSeq,
        },
      }));
      throw error;
    }
  },

  applySessionSnapshots: (snapshots) => {
    const incomingById = new Map(snapshots.map(session => [session.id, session]));
    set((s) => {
      const touches = { ...s._sessionWsTouchedSeq };
      let changed = false;
      const sessions = s.sessions.map(current => {
        const incoming = incomingById.get(current.id);
        if (!incoming) return current;
        const patch: Partial<Session> = { ...incoming };
        // Summary snapshots never own the loaded history window.
        delete patch.history;
        delete patch.historyStart;
        delete patch.historyTruncated;
        delete patch.historyEpoch;
        delete patch.historyRevision;
        const next = preserveNewerSummary(current, mergeSessionSettingPatch(
          { ...current, ...patch },
          s.sessionSettingMutations[current.id]?.pending
            ? s.sessionSettingMutations[current.id]?.patch : undefined,
        ), s.terminalWatermarks[current.id], incoming);
        if (sameSessionSnapshot(current, next, patch as Session)) return current;
        changed = true;
        touches[current.id] = (wsTouchSeq += 1);
        return next;
      });
      return changed ? { sessions, _sessionWsTouchedSeq: touches } : s;
    });
  },

  updateSession: (id: string, data: Partial<Session>, preserveOnSnapshot = false) => {
    const touchSeq = (wsTouchSeq += 1);
    set((s) => ({
      sessions: s.sessions.map((session) =>
        session.id === id
          ? preserveNewerSummary(
              session,
              mergeSessionSettingPatch(
                { ...session, ...data },
                s.sessionSettingMutations[id]?.pending
                  ? s.sessionSettingMutations[id].patch
                  : undefined,
              ),
              s.terminalWatermarks[id],
              data,
            )
          : session,
      ),
      _sessionWsTouchedSeq: { ...s._sessionWsTouchedSeq, [id]: touchSeq },
      ...(preserveOnSnapshot
        ? {
            _sessionEventPatches: {
              ...s._sessionEventPatches,
              [id]: { ...(s._sessionEventPatches?.[id] ?? {}), ...data },
            },
          }
        : {}),
    }));
  },

  applyPinnedSnapshot: (snapshot) => {
    const currentRevision = get().sessions.reduce(
      (revision, session) => Math.max(revision, session.pinRevision ?? 0),
      0,
    );
    if (snapshot.pinRevision < currentRevision) return false;
    const orderById = new Map(snapshot.sessionIds.map((id, index) => [id, index]));
    set((state) => ({
      sessions: state.sessions.map((session) => {
        const pinOrder = orderById.get(session.id);
        return {
          ...session,
          pinned: pinOrder !== undefined,
          pinOrder: pinOrder ?? null,
          pinRevision: snapshot.pinRevision,
        };
      }),
      _pinStateTouchedSeq: (state._pinStateTouchedSeq ?? 0) + 1,
    }));
    return true;
  },

  ackSessionUnread: async (id, observedGeneration) => {
    const session = get().sessions.find((item) => item.id === id);
    if (!session) return;
    const generation = normalizedUnreadCount(session.unreadDoneGeneration);
    const readGeneration = normalizedUnreadCount(session.unreadDoneReadGeneration);
    const displayCount = normalizedUnreadCount(session.unreadDoneCount);
    const observed = observedGeneration === undefined
      ? generation
      : normalizedUnreadCount(observedGeneration);
    // 没有 generation 游标（旧服务端/不完整载荷）或没有新的已观察代时不 ack：
    // 绝不用裸计数清零充当竞态边界。
    if (generation <= 0 || observed <= 0) return;
    if (displayCount <= 0 || observed <= readGeneration) return;
    if (isMockMode()) {
      set((s) => ({
        sessions: s.sessions.map((item) =>
          item.id === id ? { ...item, unreadDoneCount: 0 } : item),
      }));
      return;
    }
    // 记录清零意图（在途期间的重复触发取最大 generation 合并，完成后继续收敛）。
    unreadAckWanted.set(id, Math.max(unreadAckWanted.get(id) ?? 0, observed));
    if (unreadAckInFlight.has(id)) return;
    unreadAckInFlight.add(id);
    try {
      for (;;) {
        const wanted = unreadAckWanted.get(id) ?? 0;
        const current = get().sessions.find((item) => item.id === id);
        const currentGeneration = normalizedUnreadCount(current?.unreadDoneGeneration);
        const currentRead = normalizedUnreadCount(current?.unreadDoneReadGeneration);
        // ack 边界 = min(意图, 当前显示 generation)：只推进调用方已观察的代，
        // 在途期间新到的 generation 不会被旧意图超量吞掉。
        const ackBoundary = Math.min(wanted, currentGeneration);
        if (!current || ackBoundary <= 0) break;
        if (ackBoundary <= currentRead) {
          // 意图已无新代可清（例如其它路径已完成同一 ack）→ 清理后结束。
          unreadAckWanted.delete(id);
          break;
        }
        unreadAckWanted.delete(id);
        // 乐观清零只改显示计数，不动游标：服务端真源与版本比较会把状态收敛
        // 回来，不会把未确认的游标写进本地版本时钟。
        set((s) => ({
          sessions: s.sessions.map((item) =>
            item.id === id ? { ...item, unreadDoneCount: 0 } : item),
        }));
        try {
          const response = await ackSessionUnreadApi(id, ackBoundary);
          const responseGeneration = normalizedUnreadCount(response.unreadDoneGeneration);
          const responseRead = normalizedUnreadCount(response.unreadDoneReadGeneration);
          const responseCount = normalizedUnreadCount(response.unreadDoneCount);
          set((s) => ({
            sessions: s.sessions.map((item) => {
              if (item.id !== id) return item;
              const storeGeneration = normalizedUnreadCount(item.unreadDoneGeneration);
              const storeRead = normalizedUnreadCount(item.unreadDoneReadGeneration);
              // 过期响应（期间已有更新的 WS 计数/游标）不得降级本地状态。
              const responseIsNewer = responseGeneration > storeGeneration
                || (responseGeneration === storeGeneration && responseRead >= storeRead);
              if (!responseIsNewer) return item;
              return {
                ...item,
                unreadDoneCount: responseCount,
                unreadDoneGeneration: responseGeneration,
                unreadDoneReadGeneration: responseRead,
              };
            }),
          }));
        } catch (error) {
          // 失败：清掉本次意图（不按旧响应忙重试），以服务端为真源回源恢复；
          // 后续是否重试由列表/WS 状态变化重新触发。
          unreadAckWanted.delete(id);
          console.warn('[sessionStore] ackSessionUnread failed', id, error);
          try {
            await get().loadSessions();
          } catch {
            // 列表也拉取失败时保留乐观清零；下一次列表/WS 快照会重新对齐。
          }
          break;
        }
        // 是否续作由“最新 wanted + 当前 store 游标”决定，而不是旧响应的
        // count：ack 在途期间到达的更大 generation（其旧响应会被版本保护
        // 跳过）必须在此继续收敛，否则意图滞留。
        const nextWanted = unreadAckWanted.get(id) ?? 0;
        const latest = get().sessions.find((item) => item.id === id);
        const latestGeneration = normalizedUnreadCount(latest?.unreadDoneGeneration);
        const latestRead = normalizedUnreadCount(latest?.unreadDoneReadGeneration);
        if (Math.min(nextWanted, latestGeneration) <= latestRead) {
          // 没有新的已观察代：清理滞留意图后结束。
          if (nextWanted > 0) unreadAckWanted.delete(id);
          break;
        }
      }
    } finally {
      unreadAckInFlight.delete(id);
    }
  },

  setSessionPinned: async (id, pinned) => {
    const mutationSeq = ++pinMutationSeq;
    if (isMockMode()) {
      const state = get();
      const ordered = state.sessions
        .filter((session) => session.pinned && session.id !== id)
        .sort((a, b) => (a.pinOrder ?? Number.MAX_SAFE_INTEGER) - (b.pinOrder ?? Number.MAX_SAFE_INTEGER))
        .map((session) => session.id);
      if (pinned) ordered.push(id);
      const pinRevision = Math.max(0, ...state.sessions.map((session) => session.pinRevision ?? 0)) + 1;
      applyMockPinnedOrder(ordered, pinRevision);
      state.applyPinnedSnapshot({ pinRevision, sessionIds: ordered });
      return;
    }
    let response;
    try {
      response = await setSessionPinnedApi(id, pinned);
    } catch (error) {
      await get().loadSessions();
      throw error;
    }
    if (mutationSeq !== pinMutationSeq) {
      await get().loadSessions();
      return;
    }
    if (!get().applyPinnedSnapshot(response)) {
      await get().loadSessions();
    }
  },

  reorderPinned: async (ids) => {
    const mutationSeq = ++pinMutationSeq;
    if (isMockMode()) {
      const state = get();
      const current = state.sessions
        .filter((session) => session.pinned)
        .sort((a, b) => (a.pinOrder ?? Number.MAX_SAFE_INTEGER) - (b.pinOrder ?? Number.MAX_SAFE_INTEGER))
        .map((session) => session.id);
      const requested = new Set(ids);
      const slots = current.flatMap((id, index) => requested.has(id) ? [index] : []);
      const ordered = current.slice();
      slots.forEach((slot, index) => { ordered[slot] = ids[index]!; });
      const pinRevision = Math.max(0, ...state.sessions.map((session) => session.pinRevision ?? 0)) + 1;
      applyMockPinnedOrder(ordered, pinRevision);
      state.applyPinnedSnapshot({ pinRevision, sessionIds: ordered });
      return;
    }
    const pinRevision = get().sessions.reduce(
      (revision, session) => Math.max(revision, session.pinRevision ?? 0),
      0,
    );
    let response;
    try {
      response = await reorderPinnedSessionsApi(ids, pinRevision);
    } catch (error) {
      await get().loadSessions();
      throw error;
    }
    if (mutationSeq !== pinMutationSeq) {
      await get().loadSessions();
      return;
    }
    if (!get().applyPinnedSnapshot(response)) {
      await get().loadSessions();
    }
  },

  applyResultToSession: (id, e) => {
    const status = e.status === 'error'
      ? 'error'
      : e.status === 'cancelled' || e.cancelled
        ? 'cancelled'
        : 'done';
    const result = e.result;
    const touchSeq = (localTouchSeq += 1);
    set((s) => {
      const sessions = s.sessions.map((x) => {
        if (x.id !== id) return x;
        const history = (x.history || []).slice();
        let historyTotal = x.historyTotal ?? history.length;
        // 镜像后端 _read_stdout 的去重：结果文本若已是最后一条 assistant 则
        // 不重复追加（防止流式末尾块 + result 文本双份）。
        if (typeof result === 'string' && result.trim()) {
          const last = history[history.length - 1];
          if (!(last && last.role === 'assistant' && last.content === result)) {
            history.push({ role: 'assistant', content: result, ...(e.rawResult !== undefined ? { rawContent: e.rawResult } : {}) });
            historyTotal += 1;
          }
        }
        // 防内存膨胀：就地追加可能脱离服务端 last-50，这里封顶；全量兜底
        // loadSessions 会把 history 纠正为服务端最新 tail。
        const bounded = history.length > 500 ? history.slice(-500) : history;
        return {
          ...x,
          history: bounded,
          historyTotal,
          // Card preview is summary-driven (lastMessage); keep it in sync with
          // the in-place append so the sidebar updates immediately.
          lastMessage:
            typeof result === 'string' && result.trim()
              ? result.slice(0, 200)
              : x.lastMessage,
          lastResult: {
            status,
            result: result ?? '',
            timestamp: new Date().toISOString(),
          },
        };
      });
      return {
        sessions,
        _sessionLocalTouchedSeq: {
          ...s._sessionLocalTouchedSeq,
          [id]: touchSeq,
        },
      };
    });
  },

  toggleMultiSelect: (initId?: string) => {
    set((s) => {
      const isActive = !s.multiSelectMode;
      return {
        multiSelectMode: isActive,
        selectedIds: isActive && initId ? new Set([initId]) : new Set<string>(),
      };
    });
  },

  toggleSelection: (id: string) => {
    set((s) => {
      const next = new Set(s.selectedIds);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return { selectedIds: next };
    });
  },

  exitMultiSelect: () => {
    set({ multiSelectMode: false, selectedIds: new Set() });
  },

  setRendering: (v: boolean) => {
    set({ rendering: v });
  },
}));

// Custom hook: derive currentSession from sessions + currentSessionId.
// We cannot use a getter (killed by Zustand's Object.assign) nor a
// subscribe+setState pattern (triggers React #185 nested-update guard).
// Instead, each consumer calls this hook which uses a pure Zustand selector.
export function useCurrentSession() {
  return useSessionStore((s) =>
    s.currentSessionId
      ? s.sessions.find((session) => session.id === s.currentSessionId) ?? null
      : null,
  );
}

// ── E2E inspection seam ─────────────────────────────────────────────────────
// The read-only browser verification
// (audit/run-e2e-consistency.mjs) must export the *store* order alongside the
// server canonical history and the DOM order. The store is intentionally not a
// global, so it is exposed only when the page is opened with an explicit
// `?panE2E=1` query parameter. Normal app URLs never set it and the bundle
// behaves exactly as before.
if (typeof window !== 'undefined'
    && new URLSearchParams(window.location.search).has('panE2E')) {
  (window as unknown as Record<string, unknown>).__panSessionStore = useSessionStore;
}

/** Exact authority boundary for disposable speculative history pages. */
export function getHistoryPrefetchContext(): HistoryPrefetchContext | null {
  const state = useSessionStore.getState();
  const sid = state.currentSessionId;
  if (!sid || !state.hasMoreMessages || state.historyLoadEnd <= 0) return null;
  const session = state.sessions.find((item) => item.id === sid);
  const window = state.sessionTranscripts[sid]?.window;
  // A replacement may reset the revision counter. Do not reuse the old
  // window's pages while a newer summary advertises a different epoch.
  if (window?.epoch && session?.historyEpoch && window.epoch !== session.historyEpoch) return null;
  const epoch = window?.epoch ?? session?.historyEpoch;
  const revision = Math.max(window?.revision ?? 0, session?.historyRevision ?? 0);
  if (typeof epoch !== 'string' || !epoch || !Number.isSafeInteger(revision) || revision < 0) return null;
  return { sessionId: sid, selection: state._selectionSeq[sid] ?? 0, serverEpoch: state.serverEpoch,
    historyEpoch: epoch, historyRevision: revision, limit: historyPageSize() };
}
