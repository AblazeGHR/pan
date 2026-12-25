import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Copy } from 'lucide-react';
import { Modal } from '@/components/ui/Modal';
import {
  fetchCodexQuota,
  fetchSession,
  fetchSessionUsage,
  markSessionIllegal,
  markSessionSafelyOffline,
  patchSession,
} from '@/services/api';
import { useSessionStore } from '@/stores/sessionStore';
import { useAppSettingsStore } from '@/stores/appSettingsStore';
import { useUIStore } from '@/stores/uiStore';
import type { Session, SessionUsageView } from '@/types';
import { copyText } from '@/utils/clipboard';
import { normalizeCodexQuotaProjection, type CodexQuotaWindow } from '@/utils/codexRateLimits';
import { getSessionUsageCache, setSessionUsageCache } from './sessionUsageCache';
import { FreshnessSkeleton, FreshnessStatus, type FreshnessState } from './FreshnessStatus';

interface SessionDetailsModalProps {
  session: Session | null;
  onClose: () => void;
}

// Session Details is mounted across close/open transitions. Keep the last
// successful projection by Session so a slow provider refresh cannot blank an
// already-known Usage view on the next open. Every open still starts a fresh
// request; this cache is a render fast path, not an offline truth source.
function usageWithQuotaRefreshError(
  usage: SessionUsageView,
  message: string,
): SessionUsageView {
  if (!usage.codexQuota) return usage;
  return {
    ...usage,
    codexQuota: {
      ...usage.codexQuota,
      stale: true,
      refreshError: message,
    },
  };
}

function displayValue(value: string | null | undefined, empty = '暂无 / 未建立'): string {
  return value || empty;
}

function formatAmount(value: number): string {
  return Number.isInteger(value) ? value.toLocaleString('en-US') : value.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

function formatMetric(value: number | null | undefined): string {
  return value == null ? '暂无数据' : formatAmount(value);
}

function fallbackUsage(session: Session): SessionUsageView {
  const total = session.totalUsage ?? {};
  const input = total.prompt_tokens ?? total.input_tokens ?? null;
  const output = total.completion_tokens ?? total.output_tokens ?? null;
  const cacheRead = total.prompt_cache_hit_tokens ?? total.cache_read_tokens ?? total.cached_input_tokens ?? null;
  const cacheWrite = total.prompt_cache_miss_tokens ?? total.cache_write_tokens ?? total.cache_write_input_tokens ?? null;
  return {
    sessionId: session.id,
    adapter: session.adapter || '',
    input,
    output,
    cache: {
      read: cacheRead,
      write: cacheWrite,
      total: cacheRead != null && cacheWrite != null ? cacheRead + cacheWrite : null,
    },
    total: {
      tokens: input != null && output != null ? input + output : null,
      credit: total.credit ?? total.cost ?? null,
    },
  };
}

function formatResetTime(value: number | undefined): string | undefined {
  if (value === undefined) return undefined;
  const milliseconds = value < 1_000_000_000_000 ? value * 1000 : value;
  const date = new Date(milliseconds);
  return Number.isNaN(date.getTime()) ? undefined : date.toLocaleString();
}

function quotaDetails(window: CodexQuotaWindow): string[] {
  const details: string[] = [];
  if (window.usedPercent !== undefined) details.push(`已使用 ${window.usedPercent}%`);
  if (window.remainingPercent !== undefined) details.push(`剩余 ${window.remainingPercent}%`);
  if (window.usedAmount) details.push(`已使用 ${formatAmount(window.usedAmount.value)} ${window.usedAmount.unit}`);
  if (window.remainingAmount) details.push(`剩余 ${formatAmount(window.remainingAmount.value)} ${window.remainingAmount.unit}`);
  const reset = formatResetTime(window.resetsAt);
  if (reset) details.push(`重置于 ${reset}`);
  return details.length > 0 ? details : ['暂无可用额度字段'];
}

function hasQuotaDetails(window: CodexQuotaWindow | undefined): window is CodexQuotaWindow {
  return Boolean(window && (
    window.usedPercent !== undefined ||
    window.remainingPercent !== undefined ||
    window.usedAmount !== undefined ||
    window.remainingAmount !== undefined ||
    window.resetsAt !== undefined
  ));
}

export function SessionDetailsModal({ session, onClose }: SessionDetailsModalProps) {
  const showToast = useUIStore((s) => s.showToast);
  const globalBehavior = useAppSettingsStore((s) => s.behavior);
  const sessionId = session?.id;
  const liveSession = useSessionStore(state => state.sessions.find(item => item.id === sessionId));
  const [usageExpanded, setUsageExpanded] = useState(false);
  const [activeTab, setActiveTab] = useState<'details' | 'behavior'>('details');
  const [usage, setUsage] = useState<SessionUsageView | null>(null);
  const [usageLoading, setUsageLoading] = useState(false);
  const [usageRefreshing, setUsageRefreshing] = useState(false);
  const [quotaLoading, setQuotaLoading] = useState(false);
  const [usageError, setUsageError] = useState<string | null>(null);
  const [systemPromptExpanded, setSystemPromptExpanded] = useState(false);
  const [detailSession, setDetailSession] = useState<Session | null>(null);
  const usageRequestId = useRef(0);
  const detailRequestId = useRef(0);
  const legalStateRequestId = useRef(0);
  const legalStateBusyRef = useRef(false);
  const activeSessionIdRef = useRef(sessionId);
  activeSessionIdRef.current = sessionId;
  const detailCache = useRef(new Map<string, Session>());
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailRefreshing, setDetailRefreshing] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailRetrySeq, setDetailRetrySeq] = useState(0);
  const [usageRetrySeq, setUsageRetrySeq] = useState(0);
  const [legalStateBusy, setLegalStateBusy] = useState(false);
  const [legalSyncFeedback, setLegalSyncFeedback] = useState<{
    kind: 'success' | 'error';
    message: string;
  } | null>(null);
  const [behaviorSaving, setBehaviorSaving] = useState(false);

  useEffect(() => {
    usageRequestId.current += 1;
    legalStateRequestId.current += 1;
    legalStateBusyRef.current = false;
    const cached = sessionId ? getSessionUsageCache(sessionId) : undefined;
    setUsageExpanded(false);
    setActiveTab('details');
    setUsage(cached?.usage ?? null);
    setUsageLoading(false);
    setUsageRefreshing(false);
    setQuotaLoading(false);
    setUsageError(null);
    setSystemPromptExpanded(false);
    setDetailSession(sessionId ? detailCache.current.get(sessionId) ?? null : null);
    setDetailLoading(false);
    setDetailRefreshing(false);
    setDetailError(null);
    setLegalStateBusy(false);
    setLegalSyncFeedback(null);
    setBehaviorSaving(false);
  }, [sessionId]);

  useEffect(() => {
    if (!sessionId) return;
    const requestId = ++detailRequestId.current;
    const cached = detailCache.current.get(sessionId);
    let active = true;
    setDetailLoading(!cached);
    setDetailRefreshing(Boolean(cached));
    setDetailError(null);
    fetchSession(sessionId)
      .then((full) => {
        if (!active || detailRequestId.current !== requestId || full.id !== sessionId) return;
        detailCache.current.set(sessionId, full);
        setDetailSession(full);
        setDetailLoading(false);
        setDetailRefreshing(false);
      })
      .catch((error) => {
        if (!active || detailRequestId.current !== requestId) return;
        setDetailLoading(false);
        setDetailRefreshing(false);
        setDetailError(error instanceof Error ? error.message : 'Session details unavailable');
      });
    return () => {
      active = false;
    };
  }, [sessionId, detailRetrySeq]);

  useEffect(() => {
    if (!usageExpanded || !sessionId) return;
    const requestId = ++usageRequestId.current;
    const cached = getSessionUsageCache(sessionId);
    let active = true;
    const isCurrent = () => active && usageRequestId.current === requestId;
    setUsageLoading(!cached);
    setUsageRefreshing(Boolean(cached));
    setQuotaLoading(false);
    setUsageError(null);

    fetchSessionUsage(sessionId)
      .then((result) => {
        if (!isCurrent() || result.sessionId !== sessionId) return;
        // Do not discard a last-known quota if a cache-only backend read is
        // temporarily unavailable while the independent refresh is running.
        const merged = result.codexQuota || !cached?.usage.codexQuota
          ? result
          : { ...result, codexQuota: cached.usage.codexQuota };
        setSessionUsageCache(sessionId, merged);
        setUsage(merged);
        setUsageLoading(false);
        setUsageRefreshing(false);

        if (result.adapter !== 'codex') return;
        setQuotaLoading(true);
        fetchCodexQuota(sessionId)
          .then((quota) => {
            if (!isCurrent()) return;
            setUsage((current) => {
              if (!current || current.sessionId !== sessionId) return current;
              const refreshed = { ...current, codexQuota: quota };
              setSessionUsageCache(sessionId, refreshed);
              return refreshed;
            });
          })
          .catch((error) => {
            if (!isCurrent()) return;
            const message = error instanceof Error ? error.message : 'Quota 刷新失败';
            setUsage((current) => {
              if (!current || current.sessionId !== sessionId) return current;
              const stale = usageWithQuotaRefreshError(current, message);
              setSessionUsageCache(sessionId, stale);
              return stale;
            });
            setUsageError(`Quota 刷新失败：${message}`);
          })
          .finally(() => {
            if (isCurrent()) setQuotaLoading(false);
          });
      })
      .catch((error) => {
        if (!isCurrent()) return;
        setUsageError(error instanceof Error ? error.message : 'Usage 加载失败');
        setUsageLoading(false);
        setUsageRefreshing(false);
      })
      .finally(() => {
        if (isCurrent()) setUsageLoading(false);
      });
    return () => { active = false; };
  }, [sessionId, usageExpanded, usageRetrySeq]);

  if (!session) return null;

  // Sidebar sessions come from summary=1 and intentionally omit detail-only
  // fields such as systemPrompt. Render that snapshot immediately, then use
  // the complete session fetched for this open modal once it arrives.
  const currentDetailSession = detailSession?.id === sessionId ? detailSession : null;
  const displayedSession = currentDetailSession ?? session;
  const legalitySession = liveSession?.legalityDiagnostics
    && liveSession.legalityDiagnostics.revision > (currentDetailSession?.legalityDiagnostics?.revision ?? -1)
    ? liveSession : currentDetailSession;
  const usageView = usage ?? fallbackUsage(displayedSession);
  const quotaRefreshError = usageView.codexQuota?.refreshError;
  const detailFreshness: FreshnessState = detailError
    ? 'error'
    : detailLoading
      ? 'loading'
      : detailRefreshing
        ? 'refreshing'
        : currentDetailSession
          ? 'updated'
          : 'cached';
  const detailSource = currentDetailSession ? 'session metadata' : 'session summary cache';
  const usageCache = sessionId ? getSessionUsageCache(sessionId) : undefined;
  const usageFreshness: FreshnessState = usageError
    ? 'error'
    : usageLoading
      ? usageRefreshing
        ? 'refreshing'
        : 'loading'
      : usage
        ? 'updated'
        : 'unknown';
  const usageSource = usage
    ? typeof usage.source === 'string'
      ? usage.source
      : (usage.source as { kind?: string } | null | undefined)?.kind || 'persisted usage projection'
    : usageCache
      ? 'session usage cache'
      : 'unknown';
  const usageUpdatedAt = usage?.updatedAt ?? usageCache?.cachedAt ?? null;
  const retryUsage = () => setUsageRetrySeq((value) => value + 1);
  const runLegalStateAction = async (
    action: () => ReturnType<typeof markSessionSafelyOffline>,
    successLabel: (state: string, runtimeStatus?: string) => string,

  ) => {
    if (!sessionId || !currentDetailSession || legalStateBusyRef.current) return;
    const targetSessionId = sessionId;
    const requestId = ++legalStateRequestId.current;
    legalStateBusyRef.current = true;
    setLegalStateBusy(true);
    setLegalSyncFeedback(null);
    try {
      const result = await action();
      if (legalStateRequestId.current !== requestId
          || activeSessionIdRef.current !== targetSessionId) return;
      if (result.sessionId !== targetSessionId) {
        setLegalSyncFeedback({ kind: 'error', message: 'Legal state update returned a different Session.' });
      } else if (result.status === 'updated' && typeof result.illegalOffline === 'boolean') {
        const latest = detailCache.current.get(targetSessionId) ?? currentDetailSession;
        const patch = { legalOffline: result.legalOffline, illegalOffline: result.illegalOffline, legalityDiagnostics: result.legalityDiagnostics };
        const updated = { ...latest, ...patch };
        detailCache.current.set(targetSessionId, updated);
        useSessionStore.getState().updateSession(
          targetSessionId,
          patch,
          true,
        );
        setDetailSession((current) => current?.id === targetSessionId
          ? { ...current, ...patch }
          : current);
        // A metadata request that started before the sync must not overwrite
        // the helper's newer persisted result when it settles later.
        detailRequestId.current += 1;
        setLegalSyncFeedback({
          kind: 'success',
          message: successLabel(result.illegalOffline ? "Illegal / Pending recovery" : "Safely offline", result.runtimeWorkerStatus),
        });
      } else {
        setLegalSyncFeedback({
          kind: 'error',
          message: result.error || 'Could not update execution legality.',
        });
      }
    } catch (error) {
      if (legalStateRequestId.current !== requestId
          || activeSessionIdRef.current !== targetSessionId) return;
      setLegalSyncFeedback({
        kind: 'error',
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      if (legalStateRequestId.current === requestId
          && activeSessionIdRef.current === targetSessionId) {
        legalStateBusyRef.current = false;
        setLegalStateBusy(false);
      }
    }
  };
  const syncLegalState = () => runLegalStateAction(
    () => markSessionSafelyOffline(sessionId!),
    (state, runtimeStatus) => `Session marked: ${state}`
      + (runtimeStatus ? ` (runtime: ${runtimeStatus})` : ''),
  );
  const setLegalStateRunning = () => runLegalStateAction(
    () => markSessionIllegal(sessionId!),
    (state) => `Session marked: ${state}`,
  );
  const currentBehavior = (liveSession?.behavior?.revision ?? -1) > (displayedSession.behavior?.revision ?? -1)
    ? liveSession?.behavior : displayedSession.behavior;
  const sessionBehavior = currentBehavior ?? {
    syncWithGlobal: true,
    autoLockIllegalQueue: true,
    revision: 0,
  };
  const saveSessionBehavior = async (syncWithGlobal: boolean, autoLockIllegalQueue: boolean) => {
    if (!sessionId || behaviorSaving) return;
    setBehaviorSaving(true);
    try {
      const updated = await patchSession(sessionId, { behavior: { syncWithGlobal, autoLockIllegalQueue, expectedRevision: sessionBehavior.revision } });
      if (activeSessionIdRef.current !== sessionId) return;
      detailRequestId.current += 1;
      detailCache.current.set(sessionId, updated);
      setDetailSession(updated);
      useSessionStore.getState().updateSession(sessionId, { behavior: updated.behavior }, true);
    } catch (error) {
      if (activeSessionIdRef.current !== sessionId) return;
      showToast(error instanceof Error ? error.message : 'Behavior save failed', 'error');
      setDetailRetrySeq((value) => value + 1);
    } finally { setBehaviorSaving(false); }
  };
  const copyValue = (label: string, value: string | undefined) => {
    if (!value) {
      showToast(`${label} 暂无可复制内容`, 'error');
      return;
    }
    try {
      copyText(value)
        .then(() => showToast(`${label} 已复制`))
        .catch(() => showToast('复制失败', 'error'));
    } catch {
      showToast('复制失败', 'error');
    }
  };

  const rows: Array<{ label: string; value: string; rawValue?: string }> = [
    { label: 'Session name', value: displayValue(displayedSession.name), rawValue: displayedSession.name || undefined },
    { label: '工作目录', value: displayValue(displayedSession.workdir), rawValue: displayedSession.workdir },
    { label: 'Session ID', value: displayedSession.id, rawValue: displayedSession.id },
    { label: 'CLI ID', value: displayValue(displayedSession.cliSessionId), rawValue: displayedSession.cliSessionId ?? undefined },
  ];

  const isCodex = displayedSession.adapter === 'codex';
  const normalizedQuotaWindows = isCodex ? normalizeCodexQuotaProjection(usageView.codexQuota) : {};
  const quotaWindows = {
    fiveHour: hasQuotaDetails(normalizedQuotaWindows.fiveHour) ? normalizedQuotaWindows.fiveHour : undefined,
    weekly: hasQuotaDetails(normalizedQuotaWindows.weekly) ? normalizedQuotaWindows.weekly : undefined,
    monthly: hasQuotaDetails(normalizedQuotaWindows.monthly) ? normalizedQuotaWindows.monthly : undefined,
  };
  const quotaIsCached = Boolean(usageView.codexQuota);

  const renderQuotaWindow = (label: string, window: CodexQuotaWindow | undefined) => (
    <div key={label} className="min-w-0">
      <div className="text-xs text-text-tertiary mb-1">{label}</div>
      <div className="text-sm text-text-primary break-words">
        {window ? quotaDetails(window).join(' · ') : null}
      </div>
    </div>
  );

  return (
    // Mobile: the shared Modal renders this as a viewport-filling page instead
    // of a centered window (< md breakpoint only). Desktop keeps size="lg".
    <Modal open title="Session Details" onClose={onClose} size="lg" mobileFullscreen>
      <div className="space-y-3">
        <div role="tablist" aria-label="Session details settings" className="flex gap-3 border-b border-border-default">
          <button type="button" role="tab" aria-selected={activeTab === 'details'} onClick={() => setActiveTab('details')} className="px-2 py-2 text-sm">Details</button>
          <button type="button" role="tab" aria-selected={activeTab === 'behavior'} onClick={() => setActiveTab('behavior')} className="px-2 py-2 text-sm">Behavior</button>
        </div>
        <div hidden={activeTab !== 'details'} className="space-y-3">
        <FreshnessStatus
          state={detailFreshness}
          updatedAt={displayedSession.updatedAt}
          source={detailSource}
          error={detailError}
          onRetry={detailError ? () => setDetailRetrySeq((value) => value + 1) : undefined}
        />
        {rows.map((row) => {
          const copyable = true;
          return (
            <div key={row.label} className="min-w-0">
              <div className="text-xs text-text-tertiary mb-1">{row.label}</div>
              <div className="flex items-start gap-2 min-w-0">
                <div className="flex-1 min-w-0 text-sm text-text-primary break-words whitespace-pre-wrap" title={row.rawValue}>
                  {row.value}
                </div>
                {copyable && (
                  <button
                    type="button"
                    aria-label={`复制${row.label}`}
                    title={`复制${row.label}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      copyValue(row.label, row.rawValue);
                    }}
                    className="shrink-0 p-1 text-text-tertiary hover:text-text-primary hover:bg-bg-tertiary rounded transition-colors"
                  >
                    <Copy size={14} />
                  </button>
                )}
              </div>
            </div>
          );
        })}
        </div>
        <section hidden={activeTab !== 'behavior'} role="tabpanel" className="rounded border border-border-default overflow-hidden" aria-label="Behavior">
          <div className="px-3 py-2 text-sm font-medium text-text-primary border-b border-border-default">Behavior</div>
          <div className="space-y-3 px-3 py-3">
            <label className="flex items-start gap-2 text-sm text-text-primary">
              <input type="checkbox" checked={sessionBehavior.syncWithGlobal} disabled={behaviorSaving || !currentDetailSession}
                onChange={(event) => void saveSessionBehavior(event.target.checked, sessionBehavior.syncWithGlobal ? globalBehavior.autoLockIllegalQueue : sessionBehavior.autoLockIllegalQueue)} />
              <span><span className="block">Sync with global behavior</span><span className="block text-xs text-text-tertiary">When enabled, this Session follows App Settings.</span></span>
            </label>
            <label className="flex items-start gap-2 text-sm text-text-primary">
              <input type="checkbox" checked={sessionBehavior.syncWithGlobal ? globalBehavior.autoLockIllegalQueue : sessionBehavior.autoLockIllegalQueue} disabled={behaviorSaving || sessionBehavior.syncWithGlobal || !currentDetailSession}
                onChange={(event) => void saveSessionBehavior(false, event.target.checked)} />
              <span><span className="block">Automatically lock queued messages when Illegal</span><span className="block text-xs text-text-tertiary">Locks messages already queued when this Session enters Illegal and new messages added while Illegal. Turning this off does not unlock existing locks.</span></span>
            </label>
          </div>
        </section>
        <div hidden={activeTab !== 'details'} className="space-y-3">
        <section aria-label="Execution legality" className="rounded border border-border-default px-3 py-2">
          <div className="flex flex-col items-start justify-between gap-3 sm:flex-row">
            <div className="min-w-0">
              <div className="text-xs text-text-tertiary mb-1">Execution legality</div>
              <div className="text-sm text-text-primary break-words">
                {currentDetailSession
                  ? legalitySession?.illegalOffline ? 'Illegal' : legalitySession?.legalOffline === true ? 'Safe' : 'Unresolved execution'
                  : detailLoading ? 'Loading Session metadata…' : 'Unavailable'}
              </div>
            </div>
            <div className="flex flex-wrap items-start justify-end gap-2">
              <button
                type="button"
                onClick={() => void syncLegalState()}
                disabled={!currentDetailSession || detailLoading || legalStateBusy}
                className="shrink-0 rounded border border-border-default px-2.5 py-1.5 text-[11px] text-text-secondary hover:bg-bg-hover disabled:cursor-not-allowed disabled:opacity-50"
              >
                {legalStateBusy ? 'Updating…' : 'Mark as safely offline'}
              </button>
              <button
                type="button"
                aria-label="Mark as Illegal / Pending recovery"
                aria-describedby="execution-legality-actions-help"
                onClick={() => void setLegalStateRunning()}
                disabled={!currentDetailSession || detailLoading || legalStateBusy}
                className="shrink-0 rounded border border-border-default px-2.5 py-1.5 text-[11px] text-text-secondary hover:bg-bg-hover disabled:cursor-not-allowed disabled:opacity-50"
              >
                Mark as Illegal / Pending recovery
              </button>
            </div>
          </div>
          <p id="execution-legality-actions-help" className="mt-2 text-[11px] text-text-tertiary">
            Illegal means pending recovery. Marking safely offline clears prior Illegal incidents and their automatic locks; Manual locks remain. Neither action starts a Worker.
          </p>
          {legalitySession?.legalityDiagnostics && (
            <div className="mt-2 text-xs text-text-secondary" aria-label="Legality diagnostics">
              <p>Scope: {legalitySession.legalityDiagnostics.coverage}; revision: {legalitySession.legalityDiagnostics.revision}</p>
              {legalitySession.legalityDiagnostics.migrationUncertainty && <p>{legalitySession.legalityDiagnostics.migrationUncertainty}</p>}
              {legalitySession.legalityDiagnostics.outstanding.map(op => (
                <p key={op.operationId}>{op.kind}: {op.state} — {op.reason || 'Awaiting safe completion'} ({op.operationId})</p>
              ))}
            </div>
          )}
          {legalSyncFeedback && (
            <p
              role={legalSyncFeedback.kind === 'error' ? 'alert' : 'status'}
              className={`mt-2 text-[11px] ${legalSyncFeedback.kind === 'error' ? 'text-danger' : 'text-success'}`}
            >
              {legalSyncFeedback.message}
            </p>
          )}
        </section>
        <section className="rounded border border-border-default overflow-hidden" aria-label="System prompt">
          <button
            type="button"
            aria-expanded={systemPromptExpanded}
            aria-controls="session-system-prompt"
            onClick={() => setSystemPromptExpanded((expanded) => !expanded)}
            className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-sm text-text-primary hover:bg-bg-tertiary transition-colors"
          >
            <span className="font-medium">System prompt</span>
            <span className="flex items-center gap-1 text-xs text-text-tertiary">
              {systemPromptExpanded ? '收起' : '展开'}
              {systemPromptExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            </span>
          </button>
          {systemPromptExpanded && (
            <div id="session-system-prompt" role="region" aria-label="System prompt content" className="border-t border-border-default px-3 py-3">
              {displayedSession.systemPrompt?.trim() ? (
                <div className="whitespace-pre-wrap break-words text-sm text-text-primary">{displayedSession.systemPrompt}</div>
              ) : (
                <div className="text-sm text-text-tertiary">暂无 / 未建立</div>
              )}
            </div>
          )}
        </section>
        <section className="rounded border border-border-default overflow-hidden" aria-label="Usage">
          <button
            type="button"
            aria-expanded={usageExpanded}
            aria-controls="session-usage-details"
            onClick={() => setUsageExpanded((expanded) => !expanded)}
            className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-sm text-text-primary hover:bg-bg-tertiary transition-colors"
          >
            <span className="font-medium">Usage</span>
            <span className="flex items-center gap-1 text-xs text-text-tertiary">
              {usageLoading ? '加载中…' : usageRefreshing || quotaLoading ? '更新中…' : usageExpanded ? '收起' : '展开'}
              {usageExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            </span>
          </button>
          {usageExpanded && (
            <div id="session-usage-details" role="region" aria-label="Usage details" className="space-y-3 border-t border-border-default px-3 py-3">
              <FreshnessStatus
                state={usageFreshness}
                updatedAt={usageUpdatedAt}
                source={usageSource}
                error={null}
                onRetry={usageError || quotaRefreshError ? retryUsage : undefined}
              />
              {usageLoading && !usage && displayedSession.totalUsage == null && (
                <FreshnessSkeleton label="Loading usage" />
              )}
              {usageError && !quotaRefreshError && <div className="text-xs text-text-tertiary">{usageError}，当前显示已有数据</div>}
              {displayedSession.adapter === 'agy' && (
                <div className="text-xs text-text-secondary">
                  {usageView.contextWindow
                    ? `AGY context: ${usageView.contextWindow.used.toLocaleString()} / ${usageView.contextWindow.size.toLocaleString()} tokens`
                    : 'AGY has not reported context usage for the current connection.'}
                  {' '}Account quota is shown by the official AGY CLI.
                </div>
              )}
              {isCodex ? (
                <div className="space-y-3" role="region" aria-label="Codex quota">
                  <div className="text-xs text-text-tertiary">
                    {quotaIsCached
                      ? `Quota${usageView.codexQuota?.stale ? '（最近缓存，可能已过期）' : '（最近缓存）'}`
                      : 'Quota'}
                  </div>
                  {quotaRefreshError && (
                    <div className="text-xs text-text-tertiary">
                      Quota 刷新失败：{quotaRefreshError}，当前显示缓存
                    </div>
                  )}
                  {quotaLoading && !quotaIsCached ? (
                    <div className="text-sm text-text-tertiary">Quota 加载中…</div>
                  ) : quotaWindows.fiveHour || quotaWindows.weekly || quotaWindows.monthly ? (
                    <>
                      {quotaWindows.fiveHour && renderQuotaWindow('五小时额度', quotaWindows.fiveHour)}
                      {quotaWindows.weekly && renderQuotaWindow('周额度', quotaWindows.weekly)}
                      {quotaWindows.monthly && renderQuotaWindow('月额度', quotaWindows.monthly)}
                    </>
                  ) : (
                    <div className="text-sm text-text-tertiary">当前没有可用的五小时/周/月 quota 缓存</div>
                  )}
                </div>
              ) : (
                <div className="min-w-0">
                  <div className="text-xs text-text-tertiary mb-1">Credits（累计）</div>
                  <div className="text-sm text-text-primary break-words">{formatMetric(usageView.total.credit)}</div>
                </div>
              )}
              <div className="grid grid-cols-1 gap-3 border-t border-border-muted pt-3 sm:grid-cols-3">
                <div><div className="text-xs text-text-tertiary mb-1">输入 Token</div><div className="text-sm text-text-primary">{formatMetric(usageView.input)}</div></div>
                <div><div className="text-xs text-text-tertiary mb-1">输出 Token</div><div className="text-sm text-text-primary">{formatMetric(usageView.output)}</div></div>
                <div><div className="text-xs text-text-tertiary mb-1">缓存 Token</div><div className="text-sm text-text-primary break-words">{[usageView.cache.total != null ? `总计 ${formatMetric(usageView.cache.total)}` : null, usageView.cache.read != null ? `读 ${formatMetric(usageView.cache.read)}` : null, usageView.cache.write != null ? `写 ${formatMetric(usageView.cache.write)}` : null].filter(Boolean).join(' · ') || '暂无数据'}</div></div>
              </div>
            </div>
          )}
        </section>
        </div>
      </div>
    </Modal>
  );
}
