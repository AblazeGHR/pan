import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { AutoRotationPanel } from './AutoRotationPanel';
import { RefreshCw, Check, Play, Plug, Search, UserRound, Layers3, ExternalLink, GripVertical, Clock } from 'lucide-react';
import { usePluginPanelStore } from '@/stores/pluginPanelStore';
import { invokePluginPanel } from '@/services/api';
import type { AccountQuota, AccountSnapshot, PluginPanel } from '@/types/pluginPanels';
import {
  QUOTA_REFRESH_CONCURRENCY, bumpSnapshotVersion, captureQuotaVersions, currentQuotaVersion,
  currentSnapshotVersion, dedupeQuotaRequest, markQuotaVersion, mergeSnapshots, needsQuotaRefresh,
  capturePanelScope, isPanelScopeCurrent, readCachedSnapshot, runLimited, startListRequest, writeCachedSnapshot,
  type ListTicket, type PanelScope, type QuotaResult,
} from './pluginPanelRuntime';
import { useAutomationAuth } from '@/stores/automationStore';

const button = 'inline-flex items-center justify-center gap-2 rounded-lg border border-border-default px-3 py-2 text-sm disabled:opacity-40 hover:bg-bg-hover';
/** Compact icon-only row action: a 32px target with a visible keyboard focus
 *  ring; the accessible name always comes from aria-label, never the glyph. */
const iconButton = 'inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-transparent text-text-secondary hover:bg-bg-hover hover:text-text-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-40';
const smallButton = 'inline-flex items-center justify-center rounded-lg border border-border-default px-2 py-1 text-xs hover:bg-bg-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-40';

/** Local clock driving the relative quota times. Ticking only recomputes the
 *  displayed durations from Date.now(); it never triggers quota reads or any
 *  other request, so a stale tick can never look like a refresh. */
function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs]);
  return now;
}

/** "Xd Yh Zmin" duration: the day part is omitted below one day and the hour
 *  part below one hour; null when the value is negative or not finite, so
 *  callers can state expiry explicitly. */
export function formatClockDuration(milliseconds: number): string | null {
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return null;
  const minutes = Math.floor(milliseconds / 60_000);
  const days = Math.floor(minutes / (24 * 60));
  const hours = Math.floor(minutes / 60) % 24;
  if (days > 0) return `${days}d ${hours}h ${minutes % 60}min`;
  return hours > 0 ? `${hours}h ${minutes % 60}min` : `${minutes}min`;
}

type InitialList = () => ListTicket | null;

export default function PluginPanelView({ takeInitialList }: { takeInitialList?: InitialList }) {
  const context = useAutomationAuth(state => state.cacheContext);
  const { pluginId, panelId } = useParams();
  const [search, setSearch] = useSearchParams();
  const { panels, error, loaded, load } = usePluginPanelStore();
  useEffect(() => { void load(); }, [load]);
  const panel = panels.find((item) => item.pluginId === pluginId && item.id === panelId);
  if (!panel) return <div className="p-6 text-text-secondary" role="status">
    {error || (loaded ? '插件面板不存在、未启用或尚未构建。请在设置 → 插件中构建并启用。' : '正在加载插件面板…')}
    <button className={button + ' ml-3'} onClick={() => void load(true)}>重新加载</button>
  </div>;
  if (panel.renderer === 'web-app/v1') return <WebAppPanel panel={panel} />;
  if (panel.renderer !== 'account-switcher/v1') return <div className="p-6">此版本不支持该面板</div>;
  if (!panel.actions.rotation_status) return <AccountSwitcher key={context + '/' + panel.pluginId + '/' + panel.id} panel={panel} takeInitialList={takeInitialList} />;
  const rotation = search.get('page') === 'auto-rotation';
  return <div className="h-full min-h-0 flex flex-col">
    <nav aria-label="CC Switch 子页" className="flex flex-wrap gap-2 border-b border-border-default p-3 pl-14 sm:pl-3">
      <button type="button" className={button} aria-current={!rotation ? 'page' : undefined} onClick={() => setSearch({})}>账号配置</button>
      <button type="button" className={button} aria-current={rotation ? 'page' : undefined} onClick={() => setSearch({ page: 'auto-rotation' })}>Auto Rotation</button>
    </nav>
    <div className="min-h-0 flex-1">{rotation ? <AutoRotationPanel key={context + panel.path} panel={panel} />
      : <AccountSwitcher key={context + panel.path} panel={panel} takeInitialList={takeInitialList} />}</div>
  </div>;
}

/** Free-form plugin UI. The host only provides the container and the build's
 *  asset origin; links, storage and remote resources stay the plugin's choice. */
function WebAppPanel({ panel }: { panel: PluginPanel }) {
  if (!panel.assetPath) return <div className="p-6 text-text-secondary" role="status">
    Panel build URL is unavailable. Rebuild and enable the panel.
  </div>;
  return <section className="h-full min-h-0" aria-label={panel.title}>
    <iframe key={panel.assetPath} title={panel.title} src={panel.assetPath}
      className="h-full w-full border-0 bg-bg-primary" />
  </section>;
}

type SnapshotMap = Record<string, AccountSnapshot | null>;
type PanelFailure = { message: string; code?: string };
const EMPTY_PROVIDERS: AccountSnapshot['providers'] = [];

const CLI_REPO_URL = 'https://github.com/AblazeGHR/cc-switch-pan';
/** Only these host-provided codes mean the CLI itself is missing, unusable,
 *  or incompatible. Ordinary execution and quota failures keep their own
 *  message and must not be presented as an installation problem. */
const CLI_GUIDANCE_CODES = new Set(['cli_not_found', 'cli_unavailable', 'cli_incompatible']);

function failureOf(reason: unknown, fallback: string): PanelFailure {
  const message = reason instanceof Error && reason.message ? reason.message : fallback;
  const code = reason && typeof reason === 'object' && typeof (reason as { code?: unknown }).code === 'string'
    ? (reason as { code: string }).code : undefined;
  return code ? { message, code } : { message };
}

function hasCliCode(failure: PanelFailure | null | undefined): failure is PanelFailure {
  return !!failure?.code && CLI_GUIDANCE_CODES.has(failure.code);
}

export function AccountSwitcher({ panel, takeInitialList }: { panel: PluginPanel; takeInitialList?: InitialList }) {
  const scope: PanelScope = useMemo(() => capturePanelScope(panel.pluginId, panel.id),
    [panel.pluginId, panel.id]);
  const [app, setApp] = useState('codex');
  // Reading the module cache during the first render is what makes a re-entry
  // instant: the last snapshot of each app is shown before the list returns.
  const [snapshots, setSnapshots] = useState<SnapshotMap>(() => ({
    codex: readCachedSnapshot(scope, 'codex'),
    claude: readCachedSnapshot(scope, 'claude'),
    gemini: readCachedSnapshot(scope, 'gemini'),
  }));
  const [listLoading, setListLoading] = useState<Record<string, boolean>>({});
  const [listErrors, setListErrors] = useState<Record<string, PanelFailure | null>>({});
  const [confirmed, setConfirmed] = useState<Record<string, boolean>>({});
  const confirmedRef = useRef<Record<string, boolean>>({});
  const confirm = (targetApp: string, value: boolean) => {
    confirmedRef.current[targetApp] = value;
    setConfirmed(current => ({ ...current, [targetApp]: value }));
  };
  /** Read/write failures are kept per app so a CLI issue on one app cannot
   *  follow the user to another; `uncertain` remains the shared write fence. */
  const [actionErrors, setActionErrors] = useState<Record<string, PanelFailure | null>>({});
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [refreshing, setRefreshing] = useState<string[]>([]);
  const [quotaErrors, setQuotaErrors] = useState<Record<string, PanelFailure>>({});
  const [gateErrors, setGateErrors] = useState<Record<string, PanelFailure | null>>({});
  const [gateSaving, setGateSaving] = useState<Record<string, boolean>>({});
  const [query, setQuery] = useState('');
  /** Pending full order while the user drags or moves rows with the keyboard.
   *  Nothing is written until the explicit save, so cancelling leaves the
   *  persisted priority untouched. */
  const [orderDraft, setOrderDraft] = useState<string[] | null>(null);
  const [orderSaving, setOrderSaving] = useState(false);
  const [orderError, setOrderError] = useState<PanelFailure | null>(null);
  const [orderNotice, setOrderNotice] = useState<string | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [grabbedId, setGrabbedId] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');

  const admitted = useRef(false);
  const mounted = useRef(true);
  const appRef = useRef(app);
  appRef.current = app;
  const snapshotsRef = useRef(snapshots);
  /** One token per app and snapshot-producing request; a late list response
   *  cannot roll back a switch that was requested after it. */
  const viewTokens = useRef<Record<string, number>>({});
  /** Providers already auto-queried during this app visit, so a failed read is
   *  reported once and retried explicitly instead of looping. */
  const autoAttempted = useRef<Set<string>>(new Set());
  /** Current draft mirrored for pointer handlers, which can fire before React
   *  re-renders between two moves. */
  const orderDraftRef = useRef<string[] | null>(null);
  const orderSavingRef = useRef(false);
  const providerSetRef = useRef('');
  const rowRefs = useRef(new Map<string, HTMLLIElement>());
  const layoutVersionRef = useRef(0);
  const dragRef = useRef<{ id: string; pointerId: number; startY: number; active: boolean;
    centers: Map<string, number>; before: string[] | null; layoutVersion: number } | null>(null);

  const snapshot = snapshots[app] ?? null;
  const now = useNow();

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const mergeInto = useCallback((next: AccountSnapshot, keepQuota?: (providerId: string) => boolean) => {
    // The shared cache is the source of truth: another mount may have switched
    // providers after this component captured its own last snapshot.
    const previous = readCachedSnapshot(scope, next.app) ?? snapshotsRef.current[next.app];
    const merged = mergeSnapshots(previous ?? null, next, keepQuota);
    snapshotsRef.current = { ...snapshotsRef.current, [next.app]: merged };
    writeCachedSnapshot(scope, merged);
    setSnapshots((current) => ({ ...current, [next.app]: merged }));
    return merged;
  }, [scope]);

  /** A successful CLI call from any source proves the availability problem is
   *  gone. Strip only the CLI code and keep the ordinary message/retry state;
   *  `uncertain` and request de-duplication are untouched. */
  const clearCliGuidance = useCallback((targetApp: string, source: 'list' | 'action' | 'quota') => {
    const withoutCode = (failure: PanelFailure | null | undefined) => hasCliCode(failure)
      ? { message: failure.message } : failure;
    if (source !== 'list') {
      setListErrors((current) => {
        const next = withoutCode(current[targetApp]);
        return next === current[targetApp] ? current : { ...current, [targetApp]: next ?? null };
      });
    }
    if (source !== 'action') {
      setActionErrors((current) => {
        const next = withoutCode(current[targetApp]);
        return next === current[targetApp] ? current : { ...current, [targetApp]: next ?? null };
      });
    }
    if (source !== 'quota') {
      setQuotaErrors((current) => {
        let changed = false;
        const next = { ...current };
        for (const key of Object.keys(next)) {
          const failure = next[key];
          if (key.startsWith(targetApp + ':') && failure && hasCliCode(failure)) {
            next[key] = { message: failure.message };
            changed = true;
          }
        }
        return changed ? next : current;
      });
    }
  }, []);

  const refreshQuota = useCallback(async (targetApp: string, providerId: string) => {
    const key = `${targetApp}:${providerId}`;
    const { promise, reused } = dedupeQuotaRequest(scope, targetApp, providerId,
      () => invokePluginPanel<QuotaResult>(panel.pluginId, panel.id, 'quota', { app: targetApp, id: providerId }));
    if (!reused) setRefreshing((current) => current.includes(key) ? current : [...current, key]);
    try {
      const value = await promise;
      // Patch the latest shared snapshot, not this mount's last copy: the panel
      // may have been unmounted, and a newer mount may already have switched.
      const shared = readCachedSnapshot(scope, targetApp);
      const base = shared ?? (mounted.current ? snapshotsRef.current[targetApp] : null);
      if (base?.providers.some((provider) => provider.id === value.id)) {
        const merged = {
          ...base,
          providers: base.providers.map((provider) =>
            provider.id === value.id ? { ...provider, quota: value.quota } : provider),
        };
        writeCachedSnapshot(scope, merged);
        markQuotaVersion(scope, targetApp, value.id);
        if (mounted.current) {
          snapshotsRef.current = { ...snapshotsRef.current, [targetApp]: merged };
          setSnapshots((current) => ({ ...current, [targetApp]: merged }));
        }
      }
      if (mounted.current) {
        setQuotaErrors((current) => {
          if (!(key in current)) return current;
          const next = { ...current };
          delete next[key];
          return next;
        });
        clearCliGuidance(targetApp, 'quota');
      }
    } catch (reason) {
      if (mounted.current) {
        setQuotaErrors((current) => ({ ...current,
          [key]: failureOf(reason, '额度刷新失败') }));
      }
    } finally {
      if (!reused && mounted.current) {
        setRefreshing((current) => current.filter((entry) => entry !== key));
      }
    }
  }, [scope, panel.pluginId, panel.id, clearCliGuidance]);

  /** Query only providers whose last real query is unknown or older than five
   *  minutes. Called on entry and after the entry list, never on a timer. */
  const autoRefresh = useCallback((target: AccountSnapshot) => {
    const clock = Date.now();
    const stale = target.providers.filter((provider) =>
      needsQuotaRefresh(provider.quota, clock) && !autoAttempted.current.has(`${target.app}:${provider.id}`));
    if (stale.length === 0) return;
    for (const provider of stale) autoAttempted.current.add(`${target.app}:${provider.id}`);
    void runLimited(stale.map((provider) => () => refreshQuota(target.app, provider.id)),
      QUOTA_REFRESH_CONCURRENCY);
  }, [refreshQuota]);

  const initialList = useRef<ListTicket | null>(null);
  const loadSnapshot = useCallback(async (targetApp: string, refreshQuotaAfter: boolean) => {
    confirm(targetApp, false);
    viewTokens.current[targetApp] = (viewTokens.current[targetApp] ?? 0) + 1;
    const token = viewTokens.current[targetApp];
    setListLoading((current) => ({ ...current, [targetApp]: true }));
    setListErrors((current) => ({ ...current, [targetApp]: null }));
    try {
      const useInitial = refreshQuotaAfter && targetApp === 'codex';
      if (useInitial) initialList.current ??= takeInitialList?.() ?? null;
      const initial = useInitial ? initialList.current : null;
      const ticket = (initial?.snapshotVersion === currentSnapshotVersion(scope, targetApp) ? initial : null)
        ?? startListRequest(scope, targetApp, () =>
        invokePluginPanel<AccountSnapshot>(panel.pluginId, panel.id, 'list', { app: targetApp }));
      const value = await ticket.promise;
      if (!mounted.current || viewTokens.current[targetApp] !== token) return;
      // A write completed after this request started, even when a newer mount
      // reused the same promise: its result must not restore the old state.
      if (ticket.snapshotVersion !== currentSnapshotVersion(scope, targetApp)) return;
      const keepQuota = (providerId: string) => currentQuotaVersion(scope, targetApp, providerId)
        > (ticket.quotaVersions[providerId] ?? 0);
      const merged = mergeInto(value, keepQuota);
      confirm(targetApp, true);
      if (appRef.current === targetApp) setUncertain(false);
      clearCliGuidance(targetApp, 'list');
      if (refreshQuotaAfter) autoRefresh(merged);
    } catch (reason) {
      if (!mounted.current || viewTokens.current[targetApp] !== token) return;
      setListErrors((current) => ({ ...current,
        [targetApp]: failureOf(reason, '读取失败') }));
    } finally {
      if (mounted.current && viewTokens.current[targetApp] === token) {
        if (targetApp === 'codex') initialList.current = null;
        setListLoading((current) => ({ ...current, [targetApp]: false }));
      }
    }
  }, [scope, panel.pluginId, panel.id, mergeInto, autoRefresh, clearCliGuidance, takeInitialList]);

  const sourceProviders = snapshot?.providers ?? EMPTY_PROVIDERS;
  const displayProviders = useMemo(() => {
    if (!orderDraft) return sourceProviders;
    const byId = new Map(sourceProviders.map((provider) => [provider.id, provider]));
    const ordered = orderDraft.map((id) => byId.get(id)).filter((provider) => provider !== undefined);
    // Never hide a row just because a stale draft did not know it yet.
    return ordered.length === sourceProviders.length ? ordered : sourceProviders;
  }, [orderDraft, sourceProviders]);
  const sourceOrder = sourceProviders.map((provider) => provider.id);
  const orderDirty = orderDraft !== null
    && orderDraft.join('\u0000') !== sourceOrder.join('\u0000');
  // Rotation priority is a Codex concept; other apps keep their plain list and
  // the gate/switch actions they already had.
  const canReorder = app === 'codex' && panel.actions.order !== undefined;
  // A save disables new moves through the ref guard instead of the disabled
  // attribute, so the keyboard handle keeps focus while the request is in flight.
  const reorderDisabled = !canReorder || query.trim() !== '' || !confirmed[app] || uncertain;

  /** A provider added or removed elsewhere invalidates a drafted full order:
   *  drop it explicitly instead of saving a sequence with a missing row. */
  const providerSetKey = [...sourceOrder].sort().join('\u0000');
  useEffect(() => { layoutVersionRef.current += 1; }, [sourceProviders]);
  useEffect(() => {
    if (providerSetRef.current === providerSetKey) return;
    const initial = providerSetRef.current === '';
    providerSetRef.current = providerSetKey;
    if (!initial && orderDraftRef.current) {
      orderDraftRef.current = null;
      setOrderDraft(null);
      setOrderError(null);
      setGrabbedId(null);
      setOrderNotice('账号列表已变化，未保存的顺序已丢弃；请核对后重新调整。');
    }
  }, [providerSetKey]);

  const currentOrder = () => orderDraftRef.current ?? sourceProviders.map((provider) => provider.id);

  const moveInDraft = (id: string, target: number) => {
    const ids = currentOrder();
    const from = ids.indexOf(id);
    if (from < 0) return;
    const to = Math.max(0, Math.min(ids.length - 1, target));
    if (to === from) return;
    const next = [...ids];
    next.splice(from, 1);
    next.splice(to, 0, id);
    orderDraftRef.current = next;
    setOrderDraft(next);
    setOrderError(null);
    setOrderNotice(null);
    const name = sourceProviders.find((provider) => provider.id === id)?.name ?? id;
    setAnnouncement(`${name} 已移动到第 ${to + 1} 位，共 ${ids.length} 位。`);
  };

  const cancelOrder = () => {
    orderDraftRef.current = null;
    setOrderDraft(null);
    setGrabbedId(null);
    setDraggingId(null);
    setOrderError(null);
    setOrderNotice('已取消，顺序未保存。');
    setAnnouncement('已取消顺序调整，顺序未保存。');
  };

  const saveOrder = async () => {
    const ids = orderDraftRef.current;
    if (!ids || orderSaving || orderSavingRef.current || !confirmedRef.current[app] || !isPanelScopeCurrent(scope)) return;
    const targetApp = app;
    if (ids.join('\u0000') === sourceProviders.map((provider) => provider.id).join('\u0000')) {
      cancelOrder();
      return;
    }
    const current = readCachedSnapshot(scope, targetApp) ?? snapshotsRef.current[targetApp] ?? null;
    if (!current || typeof current.revision !== 'number') {
      setOrderError({ message: '当前列表缺少设置版本，请刷新列表后重试' });
      return;
    }
    setOrderSaving(true);
    orderSavingRef.current = true;
    setOrderError(null);
    setOrderNotice(null);
    setGrabbedId(null);
    const startVersion = currentSnapshotVersion(scope, targetApp);
    try {
      // One request carries the whole order and the observed revision, so an
      // interruption cannot persist half a sequence.
      const value = await invokePluginPanel<AccountSnapshot>(panel.pluginId, panel.id, 'order',
        { app: targetApp, ids, expectedRevision: current.revision }, crypto.randomUUID());
      if (!mounted.current) return;
      if (currentSnapshotVersion(scope, targetApp) !== startVersion) return;
      bumpSnapshotVersion(scope, targetApp);
      mergeInto(value);
      orderDraftRef.current = null;
      setOrderDraft(null);
      setOrderNotice('顺序已保存。');
      setAnnouncement('顺序已保存。');
    } catch (reason) {
      if (!mounted.current) return;
      const failure = failureOf(reason, '保存顺序失败');
      if (failure.code === 'settings_conflict') {
        // Another window changed the settings: this draft cannot be applied
        // without overwriting that decision, so drop it and re-read.
        orderDraftRef.current = null;
        setOrderDraft(null);
        setOrderError(failure);
        setOrderNotice('设置已被其他窗口修改，已重新读取列表；未保存的顺序已丢弃。');
        void loadSnapshot(targetApp, false);
      } else {
        setOrderError(failure);
      }
    } finally {
      orderSavingRef.current = false;
      if (mounted.current) setOrderSaving(false);
    }
  };

  const measureRows = () => {
    const centers = new Map<string, number>();
    for (const [id, element] of rowRefs.current) {
      const rect = element.getBoundingClientRect();
      centers.set(id, rect.top + rect.height / 2);
    }
    return centers;
  };

  const beginDrag = (event: React.PointerEvent<HTMLButtonElement>, id: string) => {
    if (reorderDisabled || orderSavingRef.current) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    // Measure once: reordering during pointermove must not chase its own
    // moving rows. A quota result can still reflow the rows mid-drag, so the
    // measurement is refreshed when provider data changes (see dragMove).
    dragRef.current = { id, pointerId: event.pointerId, startY: event.clientY, active: false,
      centers: measureRows(), before: orderDraftRef.current, layoutVersion: layoutVersionRef.current };
    setGrabbedId(null);
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const dragMove = (event: React.PointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (!drag.active) {
      if (Math.abs(event.clientY - drag.startY) < 4) return;
      drag.active = true;
      setDraggingId(drag.id);
      setOrderNotice(null);
    }
    event.preventDefault();
    if (drag.layoutVersion !== layoutVersionRef.current) {
      drag.centers = measureRows();
      drag.layoutVersion = layoutVersionRef.current;
    }
    const ids = currentOrder();
    if (!orderDraftRef.current) {
      orderDraftRef.current = ids;
      setOrderDraft(ids);
    }
    const others = ids.filter((other) => other !== drag.id);
    let target = 0;
    for (const other of others) {
      const center = drag.centers.get(other);
      if (center !== undefined && event.clientY > center) target += 1;
    }
    const next = [...others];
    next.splice(target, 0, drag.id);
    if (next.join('\u0000') !== ids.join('\u0000')) {
      orderDraftRef.current = next;
      setOrderDraft(next);
      setOrderError(null);
    }
  };

  const endDrag = (event: React.PointerEvent<HTMLButtonElement>, cancelled: boolean) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setDraggingId(null);
    try { event.currentTarget.releasePointerCapture?.(drag.pointerId); } catch { /* already released */ }
    if (!drag.active) return;
    if (cancelled) {
      orderDraftRef.current = drag.before;
      setOrderDraft(drag.before);
      setAnnouncement('已取消本次拖动，顺序未保存。');
      return;
    }
    const ids = orderDraftRef.current;
    if (!ids || ids.join('\u0000') === sourceProviders.map((provider) => provider.id).join('\u0000')) {
      orderDraftRef.current = null;
      setOrderDraft(null);
      setAnnouncement('顺序未改变。');
      return;
    }
    setAnnouncement('顺序已调整，尚未保存；请选择保存顺序或取消。');
  };

  const handleOrderKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, id: string) => {
    if (!canReorder || orderSavingRef.current) return;
    if (event.key === 'Escape') {
      if (dragRef.current) {
        const drag = dragRef.current;
        dragRef.current = null;
        setDraggingId(null);
        try { event.currentTarget.releasePointerCapture?.(drag.pointerId); } catch { /* already released */ }
        orderDraftRef.current = drag.before;
        setOrderDraft(drag.before);
        setAnnouncement('已取消本次拖动，顺序未保存。');
        event.preventDefault();
        return;
      }
      if (orderDraftRef.current) { cancelOrder(); event.preventDefault(); }
      return;
    }
    if (event.key === ' ' || event.key === 'Enter') {
      if (grabbedId === id) {
        event.preventDefault();
        if (orderDirty) void saveOrder();
        else { setGrabbedId(null); setAnnouncement('顺序未改变。'); }
        return;
      }
      if (reorderDisabled) return;
      event.preventDefault();
      setGrabbedId(id);
      const ids = currentOrder();
      const name = sourceProviders.find((provider) => provider.id === id)?.name ?? id;
      setAnnouncement(`已拿起 ${name}，第 ${ids.indexOf(id) + 1} 位，共 ${ids.length} 位。`
        + ' 方向键移动，空格或回车保存，Esc 取消。');
      return;
    }
    if (grabbedId !== id) return;
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown' || event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      const ids = currentOrder();
      const from = ids.indexOf(id);
      const to = event.key === 'Home' ? 0
        : event.key === 'End' ? ids.length - 1
        : from + (event.key === 'ArrowUp' ? -1 : 1);
      moveInDraft(id, to);
    }
  };

  // Entry and app switch are the only automatic trigger. The cached snapshot is
  // already on screen; stale quotas start immediately while the list refreshes.
  useEffect(() => {
    autoAttempted.current = new Set();
    // A different app owns a different order; never carry a draft across.
    orderDraftRef.current = null;
    setOrderDraft(null);
    setOrderError(null);
    setOrderNotice(null);
    setGrabbedId(null);
    setDraggingId(null);
    setAnnouncement('');
    const cached = readCachedSnapshot(scope, app);
    if (cached) autoRefresh(cached);
    void loadSnapshot(app, true);
  }, [app, scope, autoRefresh, loadSnapshot]);

  const act = async (action: string, id?: string) => {
    if (action === 'quota') {
      if (id) await refreshQuota(app, id);
      return;
    }
    if (action === 'list') {
      await loadSnapshot(app, false);
      return;
    }
    if (admitted.current || busy || !confirmedRef.current[app] || !isPanelScopeCurrent(scope)) return;
    const targetApp = app;
    admitted.current = true; setBusy(true);
    setActionErrors((current) => ({ ...current, [targetApp]: null }));
    const writing = panel.actions[action]?.effect === 'write_external';
    viewTokens.current[targetApp] = (viewTokens.current[targetApp] ?? 0) + 1;
    const token = viewTokens.current[targetApp];
    const versions = captureQuotaVersions(scope, targetApp);
    const startVersion = currentSnapshotVersion(scope, targetApp);
    try {
      const current = readCachedSnapshot(scope, targetApp) ?? snapshotsRef.current[targetApp] ?? null;
      const args: Record<string, unknown> = { app: targetApp, ...(id ? { id } : {}) };
      if (writing) args.expectedCurrentId = action === 'default_account'
        ? current?.accounts.find((account) => account.isDefault)?.id ?? null
        : current?.currentProviderId ?? null;
      const value = await invokePluginPanel<AccountSnapshot>(
        panel.pluginId, panel.id, action, args, writing ? crypto.randomUUID() : undefined);
      if (!isPanelScopeCurrent(scope)) return;
      // Another write finished first; its snapshot is the newer shared truth.
      if (currentSnapshotVersion(scope, targetApp) !== startVersion) return;
      bumpSnapshotVersion(scope, targetApp);
      const keepQuota = (providerId: string) => currentQuotaVersion(scope, targetApp, providerId)
        > (versions[providerId] ?? 0);
      mergeInto(value, keepQuota);
      clearCliGuidance(targetApp, 'action');
      if (mounted.current && viewTokens.current[targetApp] === token) setUncertain(false);
    } catch (reason) {
      if (!mounted.current) return;
      setActionErrors((current) => ({ ...current,
        [targetApp]: failureOf(reason, '操作失败') }));
      if (writing) setUncertain(true);
    } finally { admitted.current = false; setBusy(false); }
  };

  /** Save the single non-manual gate for one profile.
   *
   *  The Panel is the manual path, so the row stays switchable; only the agent
   *  and automation projections lose the profile. The observed settings
   *  revision travels with the write so a stale window cannot overwrite a
   *  newer decision made elsewhere. */
  const saveGate = async (providerId: string, disabled: boolean) => {
    const key = `${app}:${providerId}`;
    if (busy || gateSaving[key] || !confirmedRef.current[app] || !isPanelScopeCurrent(scope)) return;
    const targetApp = app;
    const current = readCachedSnapshot(scope, targetApp) ?? snapshotsRef.current[targetApp] ?? null;
    if (!current || typeof current.revision !== 'number') {
      setGateErrors((errors) => ({ ...errors, [key]: { message: '当前列表缺少设置版本，请刷新列表后重试' } }));
      return;
    }
    setGateErrors((errors) => ({ ...errors, [key]: null }));
    setGateSaving((saving) => ({ ...saving, [key]: true }));
    const startVersion = currentSnapshotVersion(scope, targetApp);
    try {
      const value = await invokePluginPanel<AccountSnapshot>(panel.pluginId, panel.id, 'config',
        { app: targetApp, id: providerId, nonManualDisabled: disabled, expectedRevision: current.revision },
        crypto.randomUUID());
      if (!mounted.current || currentSnapshotVersion(scope, targetApp) !== startVersion) return;
      bumpSnapshotVersion(scope, targetApp);
      mergeInto(value);
    } catch (reason) {
      if (!mounted.current) return;
      const failure = failureOf(reason, '保存设置失败');
      setGateErrors((errors) => ({ ...errors, [key]: failure }));
      if (failure.code === 'settings_conflict') void loadSnapshot(targetApp, false);
    } finally {
      if (mounted.current) setGateSaving((saving) => ({ ...saving, [key]: false }));
    }
  };

  const listError = listErrors[app] ?? null;
  const actionError = actionErrors[app] ?? null;
  const listCliIssue = listError && hasCliCode(listError) ? listError : null;
  const actionCliIssue = actionError && hasCliCode(actionError) ? actionError : null;
  const quotaCliIssue = Object.entries(quotaErrors)
    .find(([key, failure]) => key.startsWith(app + ':') && hasCliCode(failure))?.[1] ?? null;
  const cliIssue = listCliIssue ?? actionCliIssue ?? quotaCliIssue;
  const refreshingHere = refreshing.filter((key) => key.startsWith(app + ':'));

  return <section className="h-full overflow-auto p-4 sm:p-6 text-text-primary" aria-label={panel.title}>
    <div className="mx-auto max-w-6xl space-y-5">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div><h1 className="text-xl font-semibold flex items-center gap-2"><Plug size={22} />{panel.title}</h1>
          <p className="mt-1 text-sm text-text-tertiary">管理应用配置与 ChatGPT 账号，和 CC Switch 共享账号数据。</p></div>
        <button className={button} disabled={busy || listLoading[app] === true} onClick={() => void act('list')}><RefreshCw size={15} />刷新列表</button>
      </header>
      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border-default bg-bg-secondary p-2" role="group" aria-label="应用">
        {['codex', 'claude', 'gemini'].map((value) => <button key={value} className={button + (app === value ? ' bg-accent/15 text-accent' : '')}
          aria-pressed={app === value} disabled={busy} onClick={() => setApp(value)}>{value === 'codex' ? 'Codex' : value === 'claude' ? 'Claude' : 'Gemini'}</button>)}
      </div>
      <label className="flex items-center gap-2 rounded-xl border border-border-default bg-bg-secondary px-3 focus-within:border-accent">
        <Search size={16} className="shrink-0 text-text-tertiary" />
        <input aria-label="搜索配置或账号" placeholder="搜索配置名称、备注、账号或地址…" value={query} onChange={(event) => setQuery(event.target.value)}
          className="min-w-0 w-full bg-transparent py-3 text-sm outline-none" />
      </label>
      {actionError && !actionCliIssue && <div role="alert" className="rounded-lg border border-red-500/40 p-3 text-sm break-words">{actionError.message}</div>}
      {cliIssue ? <CliGuidance failure={cliIssue} retained={snapshot !== null} /> : listError &&
        <div role="alert" className="rounded-lg border border-red-500/40 p-3 text-sm break-words">读取列表失败：{listError.message}（已保留上次数据，可重试）</div>}
      {uncertain && <p role="status" className="text-sm text-amber-500">切换结果尚未确认。请先刷新列表并核对实际状态，再发起新的切换。</p>}
      {refreshingHere.length > 0 && <p role="status" className="text-sm text-text-tertiary">正在刷新 {refreshingHere.length} 个过期额度…</p>}
      {listLoading[app] === true && snapshot && <p role="status" className="text-sm text-text-tertiary">正在后台更新列表…</p>}
      {snapshot && !confirmed[app] && <p role="status" className="text-sm text-text-secondary">正在显示上次成功数据；实时确认前暂停账号与设置变更。</p>}
      {!snapshot && !cliIssue && <p role="status" className="text-text-tertiary">{listLoading[app] === true ? '正在读取账号信息…' : '尚未读取到数据'}</p>}
      {snapshot && <>
        <div className="flex flex-wrap gap-x-6 gap-y-2 text-sm text-text-secondary">
          <span className="inline-flex items-center gap-2"><Layers3 size={16} />{snapshot.providers.length} 个配置</span>
          {app === 'codex' && <span className="inline-flex items-center gap-2"><UserRound size={16} />{snapshot.accounts.length} 个账号</span>}
          <span>当前：{snapshot.providers.find((provider) => provider.isCurrent)?.name || '未启用配置'}</span>
        </div>
        <div className="space-y-2" aria-label="配置列表">
          {snapshot.providers.length === 0 && <p className="p-5 text-text-tertiary">此应用还没有配置，请在 cc-switch 中添加。</p>}
          {snapshot.providers.length > 0 && <>
            {canReorder && <p className="text-xs text-text-tertiary">越靠上越优先；拖动把手调整顺序。</p>}
            {canReorder && <span id="cc-switch-order-keys" className="sr-only">
              空格拿起，方向键移动，回车保存，Esc 取消。</span>}
            {canReorder && query.trim() !== '' && <p role="status" className="text-xs text-amber-500">
              搜索时无法调整完整顺序；清空搜索后可拖动排序。</p>}
            {panel.actions.config && <span id="cc-switch-gate-hint" className="sr-only">
              开启后 Agent 与自动轮换不再包含此配置；在面板中手动启用仍然允许。</span>}
            {orderError && <p role="alert" className="text-xs text-amber-500">保存顺序失败：{orderError.message}
              {orderError.code === 'settings_conflict' ? '（已重新读取列表，请核对后再试）' : '（可重试）'}</p>}
            {(orderDirty || orderSaving) && <div role="group" aria-label="顺序调整"
              className="flex flex-wrap items-center gap-2 rounded-lg border border-accent/40 bg-accent/5 px-2 py-1.5 text-xs">
              <span className="text-text-secondary">{orderSaving ? '正在保存顺序…' : '顺序未保存'}</span>
              <button type="button" className={smallButton} disabled={orderSaving || !confirmed[app]} onClick={() => void saveOrder()}>保存顺序</button>
              <button type="button" className={smallButton} disabled={orderSaving} onClick={cancelOrder}>取消</button>
            </div>}
            <p className="sr-only" role="status" aria-live="polite">{announcement}</p>
            {orderNotice && <p role="status" className="text-xs text-text-tertiary">{orderNotice}</p>}
          </>}
          <ul className="space-y-2">
            {displayProviders.filter((provider) => `${provider.name} ${provider.id} ${provider.origin || ''} ${provider.notes || ''} ${provider.category || ''}`.toLowerCase().includes(query.toLowerCase())).map((provider) => {
              const index = displayProviders.findIndex((item) => item.id === provider.id);
              const gateKey = `${app}:${provider.id}`;
              const gated = provider.nonManualDisabled === true;
              const refreshingQuota = refreshing.includes(gateKey);
              return <li key={provider.id}
                ref={(element) => { if (element) rowRefs.current.set(provider.id, element); else rowRefs.current.delete(provider.id); }}
                className={'grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-2 gap-y-1 rounded-xl border bg-bg-secondary px-2 py-1.5 '
                  + (provider.isCurrent ? 'border-accent' : 'border-border-default')
                  + (draggingId === provider.id ? ' opacity-70 ring-2 ring-accent/40' : '')}>
                {canReorder && <button type="button"
                  aria-label={`调整 ${provider.name} 顺序：第 ${index + 1} 位，共 ${displayProviders.length} 位`}
                  title={query.trim() !== '' ? '清空搜索后可调整顺序'
                    : '拖动或用键盘调整顺序（空格拿起、方向键移动、回车保存、Esc 取消）'}
                  aria-pressed={grabbedId === provider.id}
                  aria-describedby="cc-switch-order-keys"
                  disabled={reorderDisabled}
                  onPointerDown={(event) => beginDrag(event, provider.id)}
                  onPointerMove={dragMove}
                  onPointerUp={(event) => endDrag(event, false)}
                  onPointerCancel={(event) => endDrag(event, true)}
                  onKeyDown={(event) => handleOrderKeyDown(event, provider.id)}
                  className={'col-start-1 row-start-1 inline-flex h-9 w-7 shrink-0 touch-none select-none items-center justify-center rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-30 '
                    + (grabbedId === provider.id ? 'cursor-grabbing bg-accent/10 text-accent' : 'cursor-grab text-text-tertiary hover:text-text-primary')}>
                  <GripVertical size={16} aria-hidden="true" />
                </button>}
                <div className="col-start-2 row-start-1 min-w-0 self-center">
                  <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                    <h2 className="min-w-0 [overflow-wrap:anywhere] text-sm font-semibold"
                      title={[provider.name, provider.notes, provider.origin].filter(Boolean).join(' · ')}
                      aria-label={provider.name}>{provider.name}</h2>
                    {provider.isCurrent && <span className="inline-flex items-center gap-1 text-xs text-accent">
                      <Check size={13} aria-hidden="true" />当前</span>}
                    {provider.category && <span className="rounded bg-bg-primary px-1.5 text-[11px] text-text-tertiary [overflow-wrap:anywhere]">{provider.category}</span>}
                    {gated && <span className="rounded bg-amber-500/10 px-1.5 text-[11px] text-amber-500">Agent 已隐藏</span>}
                  </div>
                </div>
                <div className="col-start-3 row-start-1 flex items-center gap-1 self-center">
                  {provider.isCurrent
                    ? <span role="img" aria-label={`${provider.name}：当前配置`} title="当前配置"
                      className="inline-flex h-8 w-8 items-center justify-center text-accent"><Check size={16} aria-hidden="true" /></span>
                    : <button type="button" className={iconButton} aria-label={`启用配置：${provider.name}`}
                      title={`启用 ${provider.name}`} disabled={busy || uncertain || !confirmed[app]}
                      onClick={() => void act('switch', provider.id)}><Play size={15} aria-hidden="true" /></button>}
                  <button type="button" className={iconButton} aria-label={`刷新 ${provider.name} 额度`}
                    title={`刷新 ${provider.name} 额度`} aria-busy={refreshingQuota}
                    disabled={busy || refreshingQuota} onClick={() => void act('quota', provider.id)}>
                    <RefreshCw size={15} aria-hidden="true" className={refreshingQuota ? 'animate-spin' : undefined} />
                  </button>
                  {panel.actions.config && <button type="button" role="switch" aria-checked={gated}
                    aria-label={`${provider.name}：禁止非手动切换`}
                    aria-describedby="cc-switch-gate-hint"
                    title={`${provider.name}：禁止非手动切换（开启后 Agent 与自动轮换不再包含此配置）`}
                    disabled={busy || gateSaving[gateKey] === true || !confirmed[app]}
                    onClick={() => void saveGate(provider.id, provider.nonManualDisabled !== true)}
                    className="inline-flex h-8 w-10 shrink-0 items-center justify-center rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-40">
                    <span aria-hidden="true" className={'relative inline-flex h-5 w-9 items-center rounded-full transition-colors '
                      + (gated ? 'bg-accent' : 'border border-border-default bg-bg-primary')}>
                      <span aria-hidden="true" className={'inline-block h-4 w-4 rounded-full bg-white shadow transition-transform '
                        + (gated ? 'translate-x-4' : 'translate-x-0.5')} />
                    </span>
                  </button>}
                </div>
                <div className="col-span-2 col-start-2 row-start-2 min-w-0">
                  <QuotaSummary quota={provider.quota} now={now} />
                  {gateErrors[gateKey] && <p role="alert" className="mt-0.5 text-xs text-amber-500">
                    保存设置失败：{gateErrors[gateKey]?.message}
                    {gateErrors[gateKey]?.code === 'settings_conflict' ? '（已重新读取列表，请核对后再试）' : '（可重试）'}
                  </p>}
                  <QuotaError failure={quotaErrors[gateKey]} />
                </div>
              </li>;
            })}
          </ul>
        </div>
        {app === 'codex' && <section className="rounded-xl border border-border-default p-4 space-y-3" aria-label="ChatGPT 账号">
          <h2 className="font-semibold">ChatGPT 默认账号</h2>
          <p className="text-xs text-text-tertiary">仅影响使用默认账号的配置；绑定了特定账号的配置保持其绑定。额度在上方关联配置中查询。</p>
          {snapshot.accountError && <p role="status" className="text-sm text-text-tertiary">{snapshot.accountError}</p>}
          {snapshot.accounts.some((account) => account.reauthRequired) && <p role="status" className="rounded-lg bg-amber-500/10 p-3 text-sm text-amber-500">部分账号需要重新登录。请在 CC Switch GUI 中恢复有效备份或重新授权，之后刷新列表。</p>}
          {!snapshot.accountError && snapshot.accounts.length === 0 && <p className="text-sm text-text-tertiary">没有已登录账号，请在 cc-switch 中登录。</p>}
          {snapshot.accounts.filter((account) => `${account.login} ${account.id}`.toLowerCase().includes(query.toLowerCase())).map((account) => <div key={account.id} className="flex flex-wrap items-center gap-3 border-t border-border-default pt-3">
            <span className="min-w-0 flex-1 break-all text-sm">{account.login}</span>
            {account.reauthRequired && <span className="text-sm text-amber-500">需要重新登录</span>}
            {account.isDefault ? <span className="text-accent text-sm">默认账号</span> : <button className={button} disabled={busy || uncertain || account.reauthRequired || !confirmed[app]}
              onClick={() => void act('default_account', account.id)}>设为默认账号</button>}
          </div>)}
        </section>}
        <p className="text-xs text-text-tertiary">列表读取于 {new Date(snapshot.observedAt).toLocaleString()}。切换不会自动重启 Pan Worker。</p>
      </>}
    </div>
  </section>;
}

function CliGuidance({ failure, retained }: { failure: PanelFailure; retained: boolean }) {
  const heading = failure.code === 'cli_incompatible' ? '当前 cc-switch CLI 不兼容'
    : failure.code === 'cli_unavailable' ? '无法启动 cc-switch CLI' : '未找到 cc-switch CLI';
  return <section role="alert" aria-label="cc-switch CLI 安装指引"
    className="space-y-2 rounded-xl border border-amber-500/40 bg-amber-500/5 p-4 text-sm">
    <h2 className="font-semibold text-amber-500">{heading}</h2>
    <p className="text-text-secondary">此面板依赖带兼容 CLI 的 cc-switch 分支；Pan 不捆绑 CLI，也不会自动下载或安装。请按仓库说明安装或构建控制台入口，再把插件 <code>settings.json</code> 的 <code>executable</code> 指向它，或让 <code>cc-switch</code> 出现在 Pan 进程的 PATH 中。</p>
    <p className="break-words text-text-secondary">{retained ? '上次读取的数据已保留；' : ''}修复后点击“刷新列表”重试。{failure.message}</p>
    <a href={CLI_REPO_URL} target="_blank" rel="noopener noreferrer"
      className="inline-flex min-w-0 items-center gap-1 break-all text-accent underline">
      打开 AblazeGHR/cc-switch-pan<ExternalLink size={14} className="shrink-0" />
    </a>
  </section>;
}

function QuotaError({ failure }: { failure?: PanelFailure }) {
  return failure
    ? <p role="status" className="mt-0.5 text-xs text-amber-500">额度刷新失败：{failure.message}（可重试）</p>
    : null;
}

/** Short tier label: the two quota windows drive rotation, so they read as
 *  "5 小时" / "每周"; any other tier keeps the provider's own name. */
function tierLabel(name: string): string {
  if (/5\s*(小时|h)|five.?hour/i.test(name)) return '5 小时';
  if (/7\s*天|周|week|seven.?day/i.test(name)) return '每周';
  return name;
}

/** Compact reset text; the full absolute time and countdown stay in the title. */
function resetShort(resetsAt: string | null, now: number): string {
  const time = resetsAt == null ? NaN : new Date(resetsAt).getTime();
  if (Number.isNaN(time)) return '重置时间未知';
  const remaining = formatClockDuration(time - now);
  return remaining ? `重置 ${remaining}` : '已到期';
}

/** Short window label for narrow rows; the full label stays in the accessible
 *  name and in the desktop text. */
/** The console reports consumption; the Panel reads "剩余" so an exhausted
 *  account is an explicit 0% remaining instead of a red 100% used. */
function tierRemaining(tier: { usedPercent: number }): number {
  return Math.max(0, Math.min(100, 100 - tier.usedPercent));
}

/** Tooltip/accessible summary: windows, reset details and the real query time.
 *  The row itself stays free of the repeated query line. */
function quotaHint(quota: AccountQuota, now: number): string {
  const parts = quota.tiers.map((tier) =>
    `${tierLabel(tier.name)}：剩余 ${tierRemaining(tier)}%，${resetLabel(tier.resetsAt, now)}`);
  for (const balance of quota.balances) {
    parts.push(`${balance.planName || '余额'}剩余 ${balance.remaining ?? '未知'} / `
      + `${balance.total ?? '未知'} ${balance.unit || ''}`.trim());
  }
  if (parts.length === 0) {
    parts.push(quota.message || (quota.available ? '未返回额度明细' : '此配置暂无可用额度数据'));
  }
  parts.push(queriedLabel(quota, now));
  return parts.join('；');
}

function QuotaSummary({ quota, now }: { quota: AccountQuota | null; now: number }) {
  const base = 'flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 rounded text-xs text-text-secondary focus:outline-none focus-visible:ring-2 focus-visible:ring-accent';
  if (!quota) return <div className={base + ' text-text-tertiary'}>
    <span>额度未查询</span><span>上次刷新：暂无记录</span></div>;
  const hint = quotaHint(quota, now);
  return <div className={base} tabIndex={0} title={hint} aria-label={hint}>
    {quota.tiers.map((tier, index) => {
      const remaining = tierRemaining(tier);
      return <span key={index} className="inline-flex min-w-0 flex-wrap items-center gap-x-1 [overflow-wrap:anywhere]"
        title={resetLabel(tier.resetsAt, now)} aria-label={`${tierLabel(tier.name)}：剩余 ${remaining}%`}>
        <span className="text-text-tertiary">{tierLabel(tier.name)}</span>
        <span className={remaining <= 0 ? 'text-red-400' : 'text-accent'}>剩余 <strong>{remaining}%</strong></span>
        <span className="inline-flex items-center gap-1 text-text-tertiary">
          <Clock size={11} aria-hidden="true" />{resetShort(tier.resetsAt, now)}</span>
      </span>;
    })}
    {quota.balances.map((balance, index) => <span key={index} className="min-w-0 [overflow-wrap:anywhere]">
      {balance.planName || '余额'} 剩余 {balance.remaining ?? '未知'} / {balance.total ?? '未知'} {balance.unit || ''}</span>)}
    {quota.tiers.length === 0 && quota.balances.length === 0 && <span className="text-text-tertiary">
      {quota.message || (quota.available ? '未返回额度明细' : '此配置暂无可用额度数据')}</span>}
    <span className="text-text-tertiary">
      上次刷新：{quota.queriedAt != null && Number.isFinite(quota.queriedAt)
        ? <time dateTime={new Date(quota.queriedAt).toISOString()}>{new Date(quota.queriedAt).toLocaleString()}</time>
        : '时间未知'}
    </span>
  </div>;
}

/** One reset window: the raw absolute time stays viewable in the existing locale
 *  format, followed by a live countdown, an explicit expiry, or an explicit
 *  unknown when the provider returned no usable reset time. */
function resetLabel(resetsAt: string | null, now: number): string {
  const time = resetsAt == null ? NaN : new Date(resetsAt).getTime();
  if (Number.isNaN(time)) return '重置时间未知';
  const absolute = new Date(time).toLocaleString();
  const remaining = formatClockDuration(time - now);
  return remaining ? `重置于 ${absolute} · 距现在剩余 ${remaining}` : `重置于 ${absolute} · 已到期`;
}

/** Last quota query. The elapsed duration is measured from the quota's own
 *  queriedAt — the real query time carried by fresh results and cached entries
 *  alike — never from component mount or cache-read time. A queriedAt in the
 *  future (clock skew) shows no elapsed claim instead of a negative one. */
function queriedLabel(quota: AccountQuota, now: number): string {
  if (quota.queriedAt == null || !Number.isFinite(quota.queriedAt)) return `查询时间：未知 · ${quota.status}`;
  const absolute = new Date(quota.queriedAt).toLocaleString();
  const elapsed = formatClockDuration(now - quota.queriedAt);
  return `查询时间：${absolute}${elapsed ? ` · 距现在已过去 ${elapsed}` : ''} · ${quota.status}`;
}
