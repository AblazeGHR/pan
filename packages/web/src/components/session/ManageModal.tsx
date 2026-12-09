import { useEffect, useMemo, useRef, useState } from 'react';
import { Modal } from '@/components/ui/Modal';
import { useSessionStore } from '@/stores/sessionStore';
import { useWorkerStore } from '@/stores/workerStore';
import { useUIStore } from '@/stores/uiStore';
import {
  claimSession,
  unclaimSession,
  reportSubscribe,
  reportUnsubscribe,
  setSessionReadonly,
  fetchSession,
  fetchMcpServers,
  patchSession,
} from '@/services/api';
import type { McpServerInfo, PanAccess, PluginBinding, Session } from '@/types';
import { PluginSelection } from './PluginSelection';
import { Search, Star, Check, Bell, Unlink, Lock, Unlock, Folder, Layers } from 'lucide-react';
import { FreshnessSkeleton, FreshnessStatus, type FreshnessState } from './FreshnessStatus';
import { effectiveWorkspaceIds } from '@/utils/sessionFilters';
import { confirmWorkspaceManagerChange } from '@/utils/workspaceMoveConfirmation';
import { useWorkspaceStore } from '@/stores/workspaceStore';
import { useAppSettingsStore } from '@/stores/appSettingsStore';
import { buildManagerEdges, collectDescendants } from './sessionDrag';
import { PAN_ACCESS_ROWS } from '@/utils/panAccessRows';

const SHOW_LIMIT = 20;

interface ManageModalProps {
  open: boolean;
  onClose: () => void;
  /** Id of the managing session; its `managed` ids drive the checked state. */
  sessionId: string | null;
  /** Open a related Session in this same Manage surface. */
  onViewRelationship?: (sessionId: string) => void;
}

/** Manage surfaces are tabbed: relationship, workspaces, access, MCP. */
type ManageTab = 'relationship' | 'workspaces' | 'access' | 'mcp';

const MANAGE_TABS: ManageTab[] = ['relationship', 'workspaces', 'access', 'mcp'];

const MANAGE_TAB_LABELS: Record<ManageTab, string> = {
  relationship: 'Relationship',
  workspaces: 'Workspaces',
  access: 'Access',
  mcp: 'MCP and Plugins',
};

interface ManageSessionsPanelProps {
  /** When true, per-open state is reset and the full session + MCP catalog are
   *  fetched. The modal passes its `open`; the full page always passes `true`. */
  open: boolean;
  /** Id of the managing session; its `managed` ids drive the checked state. */
  sessionId: string | null;
  /** Open a related Session in the current desktop modal or mobile page. */
  onViewRelationship?: (sessionId: string) => void;
}

function SectionHeader({ title, subtitle }: { title: string; subtitle: string }) {
  return (
    <div className="border-b border-border-muted pb-1">
      <div className="text-xs font-semibold text-text-primary">{title}</div>
      <div className="text-[11px] text-text-tertiary">{subtitle}</div>
    </div>
  );
}

function SwitchRow({
  label,
  hint,
  desc,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  hint: string;
  desc: string;
  checked: boolean;
  disabled: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className="w-full flex items-start justify-between gap-3 rounded px-2.5 py-2 text-left transition-colors hover:bg-bg-tertiary disabled:opacity-60 disabled:pointer-events-none"
    >
      <span className="min-w-0">
        <span className="block text-xs text-text-primary">
          {label}
          <span className="ml-1.5 text-[10px] text-text-tertiary font-mono">{hint}</span>
        </span>
        <span className="block text-[11px] text-text-tertiary mt-0.5">{desc}</span>
      </span>
      <span
        className={`relative inline-flex w-8 h-[18px] shrink-0 rounded-full transition-colors ${
          checked ? 'bg-accent' : 'bg-bg-hover'
        }`}
      >
        <span
          className={`absolute top-[2px] left-[2px] h-[14px] w-[14px] rounded-full bg-white shadow transition-transform ${
            checked ? 'translate-x-[14px]' : 'translate-x-0'
          }`}
        />
      </span>
    </button>
  );
}

/**
 * Workspaces tab: the workspace the Session's management tree lives in.
 *
 * Persistence rule (unchanged): only a tree ROOT stores the membership
 * (`workspaceIds`); a managed child inherits the root's workspace through the
 * `managedBy` chain and its own stored value is ignored. Moving a managed
 * child therefore goes through `workspaceStore.moveSessions`, which asks for
 * the usual confirmation, detaches the child from its manager and only then
 * writes the root membership. Declining that confirmation sends nothing.
 */
function ManageWorkspacesSection({
  sessionId,
  fallbackSession,
}: {
  sessionId: string;
  /** Detail snapshot used only when the summary list has no such Session. */
  fallbackSession: Session | null;
}) {
  const sessions = useSessionStore((s) => s.sessions);
  const showToast = useUIStore((s) => s.showToast);
  const workspaces = useWorkspaceStore((s) => s.workspaces);
  const workspacesLoaded = useWorkspaceStore((s) => s.loaded);
  const workspacesLoading = useWorkspaceStore((s) => s.loading);
  const workspacesError = useWorkspaceStore((s) => s.error);
  const loadWorkspaces = useWorkspaceStore((s) => s.loadWorkspaces);
  const moveSessions = useWorkspaceStore((s) => s.moveSessions);
  const [moving, setMoving] = useState(false);
  const requested = useRef(false);

  // moveSessions resolves ownership from the session list, so prefer the list
  // entry over the detail snapshot to keep the shown state and the move equal.
  const session = sessions.find((item) => item.id === sessionId) ?? fallbackSession;

  // Lazy-load the catalog once per mount; a failure surfaces with a Retry
  // button instead of re-requesting forever.
  useEffect(() => {
    if (workspacesLoaded || workspacesLoading || requested.current) return;
    requested.current = true;
    void loadWorkspaces();
  }, [workspacesLoaded, workspacesLoading, loadWorkspaces]);

  const retry = () => {
    requested.current = true;
    void loadWorkspaces();
  };

  // Effective ownership: inherited along the manage chain for a managed child.
  const effectiveWorkspaceId = session
    ? (effectiveWorkspaceIds(session, sessions)[0] ?? null)
    : null;
  const managerName = session?.managedBy
    ? (sessions.find((item) => item.id === session.managedBy)?.name ?? session.managedBy)
    : null;
  const workspaceName = (id: string | null) =>
    id ? (workspaces.find((workspace) => workspace.id === id)?.name ?? id) : 'Ungrouped';

  const move = async (workspaceId: string | null) => {
    if (!session || moving) return;
    setMoving(true);
    try {
      const changed = await moveSessions([session.id], workspaceId);
      // An empty result means the confirmation was declined — nothing was sent
      // server-side — or the membership already matched. Both stay silent.
      if (changed.length === 0) return;
      const followed = changed.length - 1;
      const target = workspaceId
        ? (workspaces.find((workspace) => workspace.id === workspaceId)?.name ?? '工作区')
        : null;
      if (!target) showToast(`已将「${session.name}」移出工作区（未分组）`);
      else if (followed > 0) showToast(`已将「${session.name}」及其 ${followed} 个子孙会话移入「${target}」`);
      else showToast(`已将「${session.name}」移入「${target}」`);
    } catch (e) {
      showToast(e instanceof Error ? e.message : '移动失败', 'error');
    } finally {
      setMoving(false);
    }
  };

  return (
    <section className="flex flex-col gap-2">
      <SectionHeader
        title="Workspaces"
        subtitle="Only the tree root stores the workspace; managed children inherit it along the manage chain."
      />
      {!session ? (
        <div className="py-4 text-center text-sm text-text-tertiary">Session not found</div>
      ) : (
        <>
          <div className="rounded border border-border-muted bg-bg-primary px-2.5 py-2">
            <div className="text-sm text-text-primary">{workspaceName(effectiveWorkspaceId)}</div>
            <div className="mt-0.5 text-[11px] text-text-tertiary">
              {session.managedBy
                ? `Inherited from "${managerName}" — moving this session detaches it from its manager.`
                : 'Stored on this session (management tree root).'}
            </div>
          </div>

          {workspacesError && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-border-muted bg-bg-primary px-2.5 py-2 text-[11px] text-danger">
              <span>Workspaces unavailable: {workspacesError}</span>
              <button
                type="button"
                className="rounded border border-border-default px-1.5 py-0.5 text-text-secondary hover:bg-bg-tertiary"
                onClick={retry}
              >
                Retry
              </button>
            </div>
          )}

          {!workspacesError && !workspacesLoaded && (
            <div className="py-3 text-center text-[11px] text-text-tertiary">
              Loading workspaces…
            </div>
          )}

          {!workspacesError && workspacesLoaded && (
            <>
              {workspaces.length === 0 && (
                <div className="py-2 text-center text-[11px] text-text-tertiary">
                  No workspaces yet
                </div>
              )}
              <div
                className={`flex flex-col gap-0.5 rounded border border-border-muted bg-bg-primary p-1 ${
                  moving ? 'pointer-events-none opacity-70' : ''
                }`}
              >
                <button
                  type="button"
                  aria-pressed={effectiveWorkspaceId === null}
                  disabled={moving || effectiveWorkspaceId === null}
                  onClick={() => void move(null)}
                  className={`flex w-full items-center gap-2 rounded px-2.5 py-1.5 text-left text-xs transition-colors disabled:pointer-events-none ${
                    effectiveWorkspaceId === null
                      ? 'bg-accent/10 text-accent'
                      : 'text-text-primary hover:bg-bg-tertiary'
                  }`}
                >
                  <Layers size={12} className="shrink-0 text-text-tertiary" />
                  Ungrouped
                  {effectiveWorkspaceId === null && <Check size={12} className="ml-auto shrink-0" />}
                </button>
                {workspaces.map((workspace) => (
                  <button
                    key={workspace.id}
                    type="button"
                    aria-pressed={effectiveWorkspaceId === workspace.id}
                    disabled={moving || effectiveWorkspaceId === workspace.id}
                    onClick={() => void move(workspace.id)}
                    title={workspace.name}
                    className={`flex w-full items-center gap-2 rounded px-2.5 py-1.5 text-left text-xs transition-colors disabled:pointer-events-none ${
                      effectiveWorkspaceId === workspace.id
                        ? 'bg-accent/10 text-accent'
                        : 'text-text-primary hover:bg-bg-tertiary'
                    }`}
                  >
                    <Folder size={12} className="shrink-0 text-text-tertiary" />
                    <span className="min-w-0 truncate">{workspace.name}</span>
                    {effectiveWorkspaceId === workspace.id && (
                      <Check size={12} className="ml-auto shrink-0" />
                    )}
                  </button>
                ))}
              </div>
            </>
          )}
        </>
      )}
    </section>
  );
}

/**
 * Session relationship + capability panel, split into four tabs:
 *   1. "Relationship"      — "Managed by" (who manages this session and how to
 *                            break the link) + "Manages" (claim / unclaim and
 *                            report subscriptions of other sessions).
 *   2. "Workspaces"        — where the management tree lives (root-stored,
 *                            inherited by managed children).
 *   3. "Access"            — "Pan Access" MCP-only capability flags (PATCH).
 *   4. "MCP and Plugins"   — MCP server selection for this session.
 * All mutations hit the backend and then reload the session list so
 * `managed` / `managedBy` stay in sync.
 *
 * Shared by the desktop ManageModal (popup) and the mobile full-page
 * ManageView so both stay visually identical.
 */
export function ManageSessionsPanel({ open, sessionId, onViewRelationship }: ManageSessionsPanelProps) {
  const livePluginRestart = useWorkerStore((state) => sessionId ? state.delayedRestarts[sessionId] : undefined);
  const sessions = useSessionStore((s) => s.sessions);
  const loadSessions = useSessionStore((s) => s.loadSessions);
  const showToast = useUIStore((s) => s.showToast);

  const session = useSessionStore((s) =>
    sessionId ? (s.sessions.find((x) => x.id === sessionId) ?? null) : null,
  );

  const [query, setQuery] = useState('');
  const [showAll, setShowAll] = useState(false);
  /** Active Manage tab. Reset to the relationship tab on every open. */
  const [activeTab, setActiveTab] = useState<ManageTab>('relationship');
  const [busyId, setBusyId] = useState<string | null>(null);
  // Busy flag shared by the three "Managed by" actions (unmanage / reports /
  // readonly) so they cannot race each other.
  const [managedBusy, setManagedBusy] = useState(false);
  // Full session of the manager shown in section 1. The managed session's own
  // summary/detail never says whether its manager subscribes to its reports
  // (that state lives on the manager), so fetch the manager to mirror the
  // exact toggle the manager's own row would show for this session.
  const [managerDetail, setManagerDetail] = useState<Session | null>(null);
  const [savingFlag, setSavingFlag] = useState<keyof PanAccess | null>(null);
  // Catalog of all manifest-declared MCP servers (for the multi-select list).
  const [mcpServers, setMcpServers] = useState<McpServerInfo[]>([]);
  // True when the manifest catalog could not be loaded (empty + loaded:false).
  const [mcpCatalogLoaded, setMcpCatalogLoaded] = useState(false);
  const [mcpError, setMcpError] = useState<string | null>(null);
  const [mcpRetrySeq, setMcpRetrySeq] = useState(0);
  // Busy flag scoped to the MCP section's save calls.
  const [savingMcp, setSavingMcp] = useState(false);
  // Force-release of a "never" template lock after user confirmation. Local
  // to this modal-open only — reopening the modal re-arms the template lock.
  const [mcpForced, setMcpForced] = useState(false);
  // Full session fetched on open — the sidebar list is summary=1 driven and
  // does NOT carry `managed` / `reportSubscriptions` / `panAccess`, so we pull
  // them on demand (and only for the session whose modal is open).
  const [detailSession, setDetailSession] = useState<Session | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailRefreshing, setDetailRefreshing] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailRetrySeq, setDetailRetrySeq] = useState(0);
  const [managerLoading, setManagerLoading] = useState(false);
  const [managerError, setManagerError] = useState<string | null>(null);
  const detailRequestSeq = useRef(0);
  const managerRequestSeq = useRef(0);
  const mcpRequestSeq = useRef(0);
  const detailCache = useRef(new Map<string, Session>());
  const managerCache = useRef(new Map<string, Session>());
  const mcpCache = useRef<McpServerInfo[] | null>(null);

  // Reset on open + fetch the full session (managed / reportSubscriptions /
  // managedBy / panAccess).
  useEffect(() => {
    if (open && sessionId) {
      setActiveTab('relationship');
      setQuery('');
      setShowAll(false);
      setBusyId(null);
      setManagedBusy(false);
      setManagerDetail(null);
      setSavingFlag(null);
      setDetailSession(null);
      setMcpServers([]);
      setMcpCatalogLoaded(false);
      setMcpError(null);
      setSavingMcp(false);
      setMcpForced(false);
      const detailRequest = ++detailRequestSeq.current;
      const cachedDetail = detailCache.current.get(sessionId);
      setDetailSession(cachedDetail ?? null);
      setDetailLoading(!cachedDetail);
      setDetailRefreshing(Boolean(cachedDetail));
      setDetailError(null);
      fetchSession(sessionId)
        .then((full) => {
          if (detailRequestSeq.current !== detailRequest) return;
          detailCache.current.set(sessionId, full);
          setDetailSession(full);
          setDetailLoading(false);
          setDetailRefreshing(false);
        })
        .catch((error) => {
          if (detailRequestSeq.current !== detailRequest) return;
          setDetailLoading(false);
          setDetailRefreshing(false);
          setDetailError(error instanceof Error ? error.message : 'Session metadata unavailable');
          // Keep a prior metadata snapshot when the refresh fails.
          setDetailSession(detailCache.current.get(sessionId) ?? null);
        });
      // Pull the full MCP server catalog (independent of the session fetch).
      const mcpRequest = ++mcpRequestSeq.current;
      const cachedMcp = mcpCache.current;
      if (cachedMcp) {
        setMcpServers(cachedMcp);
        setMcpCatalogLoaded(true);
      }
      fetchMcpServers()
        .then((list) => {
          if (mcpRequestSeq.current !== mcpRequest) return;
          mcpCache.current = list;
          setMcpError(null);
          setMcpServers(list);
          setMcpCatalogLoaded(true);
        })
        .catch((error) => {
          if (mcpRequestSeq.current !== mcpRequest) return;
          setMcpError(error instanceof Error ? error.message : 'MCP catalog unavailable');
          setMcpServers(cachedMcp ?? []);
          setMcpCatalogLoaded(false);
        });
    }
  }, [open, sessionId, detailRetrySeq, mcpRetrySeq]);

  const managerId = detailSession?.id ?? session?.id ?? null;
  const snapshotRestart = detailSession?.pluginRestart;
  const pluginRestart = livePluginRestart && (!snapshotRestart || livePluginRestart.revision >= snapshotRestart.revision)
    ? livePluginRestart : snapshotRestart;

  // The detail snapshot is the live source once fetched (we patch it locally
  // after each mutation); before that fall back to the summary list entry.
  const managedBy = detailSession
    ? (detailSession.managedBy ?? null)
    : (session?.managedBy ?? null);
  const managedByLabel = useMemo(() => {
    if (!managedBy) return null;
    const m = sessions.find((s) => s.id === managedBy);
    return m ? m.name || 'Untitled' : null;
  }, [managedBy, sessions]);

  // Fetch the manager's full session while this session is managed by someone
  // else, so section 1 can mirror the manager's row controls for this session
  // (report subscription state only lives on the manager).
  useEffect(() => {
    if (open && managedBy && managerId && managedBy !== managerId) {
      const requestId = ++managerRequestSeq.current;
      const cached = managerCache.current.get(managedBy);
      setManagerDetail(cached ?? null);
      setManagerLoading(!cached);
      setManagerError(null);
      fetchSession(managedBy)
        .then((m) => {
          if (managerRequestSeq.current !== requestId) return;
          managerCache.current.set(managedBy, m);
          setManagerDetail(m);
          setManagerLoading(false);
        })
        .catch((error) => {
          if (managerRequestSeq.current !== requestId) return;
          setManagerLoading(false);
          setManagerError(error instanceof Error ? error.message : 'Manager metadata unavailable');
        });
    } else {
      ++managerRequestSeq.current;
      setManagerDetail(null);
      setManagerLoading(false);
      setManagerError(null);
    }
  }, [open, managedBy, managerId]);

  const detailFreshness: FreshnessState = detailError
    ? 'error'
    : detailLoading
      ? 'loading'
      : detailRefreshing
        ? 'refreshing'
        : detailSession
          ? 'updated'
          : session
            ? 'cached'
            : 'unknown';

  // Section 1 state — mirrors the row the manager would see for this session:
  //   - managedBy set  → the manager's "Managed" toggle is on → offer Unmanage.
  //   - managerDetail.reportSubscriptions includes us → manager's "Subscribed"
  //     toggle is on → offer Stop reports (claim auto-subscribes, so default on
  //     while the manager snapshot is still loading).
  //   - our own readonlySession → "Block agent control" row toggle is on.
  const managerSubscribesToSelf =
    !!managedBy &&
    (managerDetail
      ? (managerDetail.reportSubscriptions ?? []).includes(managerId ?? '')
      : true);
  const isManagedReadonly =
    (detailSession?.readonlySession ?? session?.readonlySession) === true;

  const panAccess: PanAccess = detailSession?.panAccess ?? {};

  // Live set of sessions this manager already claims.
  const managedIds = useMemo(() => new Set<string>(detailSession?.managed ?? []), [detailSession]);

  // Live set of sessions this manager subscribes to completion reports.
  // (Claim auto-subscribes on the backend, so these usually overlap with
  // `managed` — the subscribe checkbox independently controls them.)
  const subscribedIds = useMemo(
    () => new Set<string>(detailSession?.reportSubscriptions ?? []),
    [detailSession],
  );

  // Candidate sessions: everything except the manager itself, pending
  // placeholders, and sessions already managed by a *different* manager
  // (the backend refuses to claim those). Already-managed ones float first.
  const candidates = useMemo(() => {
    if (!managerId) return [];
    return sessions
      .filter((s) => {
        if (s.id === managerId) return false;
        if (s.id.startsWith('__pending_')) return false;
        if (s.managedBy && s.managedBy !== managerId) return false;
        return true;
      })
      .sort((a, b) => {
        const aManaged = managedIds.has(a.id) ? 0 : 1;
        const bManaged = managedIds.has(b.id) ? 0 : 1;
        if (aManaged !== bManaged) return aManaged - bManaged;
        return (a.name || '').localeCompare(b.name || '');
      });
  }, [sessions, managerId, managedIds]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return candidates;
    return candidates.filter(
      (s) => s.name.toLowerCase().includes(q) || s.id.toLowerCase().includes(q),
    );
  }, [candidates, query]);

  const visible = showAll ? filtered : filtered.slice(0, SHOW_LIMIT);

  // ── Section 1 actions (mirror the manager's row controls for this session) ──

  // Unmanage: break the incoming manage link. Mirrors the manager's "Managed"
  // row toggle for this session. The backend only checks that the passed
  // managerId matches this session's current manager — it does not require the
  // manager itself to be the caller, so the managed session can detach.
  const cancelManagedBy = async () => {
    if (!managerId || !managedBy || managedBusy) return;
    setManagedBusy(true);
    try {
      await unclaimSession(managedBy, managerId);
      setDetailSession((d) => (d ? { ...d, managedBy: null } : d));
      showToast(`No longer managed by "${managedByLabel || managedBy}"`);
      await loadSessions();
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Unclaim failed', 'error');
    } finally {
      setManagedBusy(false);
    }
  };

  // Reports: mirror the manager's Subscribe row toggle — start/stop the
  // manager receiving this session's completion reports. This must only touch
  // the report subscription: it never changes the managedBy relationship.
  const toggleManagedReports = async (next: boolean) => {
    if (!managerId || !managedBy || managedBusy) return;
    setManagedBusy(true);
    const label = managedByLabel || managedBy;
    try {
      if (next) {
        await reportSubscribe(managedBy, managerId);
        showToast(`Now reporting to "${label}"`);
      } else {
        await reportUnsubscribe(managedBy, managerId);
        showToast(`Stopped reports to "${label}"`);
      }
      // Keep the manager snapshot honest so the button reflects the new state
      // even before a reload (summary lists carry no reportSubscriptions).
      setManagerDetail((m) => {
        if (!m) return m;
        const subs = new Set(m.reportSubscriptions ?? []);
        if (next) subs.add(managerId!);
        else subs.delete(managerId!);
        return { ...m, reportSubscriptions: [...subs] };
      });
      await loadSessions();
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Report update failed', 'error');
    } finally {
      setManagedBusy(false);
    }
  };

  // Block all Agent control; user changes are confirmed by the server.
  const toggleManagedReadonly = async (enabled: boolean) => {
    if (!managerId || managedBusy) return;
    setManagedBusy(true);
    try {
      await setSessionReadonly(managedBy, managerId, enabled, isManagedReadonly);
      setDetailSession((d) => (d ? { ...d, readonlySession: enabled } : d));
      useSessionStore.getState().updateSession(managerId, {
        readonlySession: enabled,
      });
      showToast(enabled ? 'Block agent control enabled' : 'Block agent control disabled');
      await loadSessions();
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Block agent control update failed', 'error');
    } finally {
      setManagedBusy(false);
    }
  };

  const togglePanAccess = async (key: keyof PanAccess, next: boolean) => {
    if (!managerId || !detailSession || savingFlag) return;
    setSavingFlag(key);
    // Send only the toggled flag — the backend patches it in place and leaves
    // the other two capability flags untouched.
    const patch: PanAccess = {};
    patch[key] = next;
    try {
      const updated = await patchSession(managerId, { panAccess: patch });
      setDetailSession((d) => {
        if (!d || d.id !== managerId) return d;
        const merged: PanAccess = { ...(d.panAccess ?? {}), ...patch };
        return { ...d, panAccess: updated.panAccess ?? merged };
      });
      const label = PAN_ACCESS_ROWS.find((r) => r.key === key)?.label ?? key;
      showToast(`${label} ${next ? 'enabled' : 'disabled'}`);
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Update failed', 'error');
    } finally {
      setSavingFlag(null);
    }
  };

  // Live set of MCP server names currently enabled for this session.
  const enabledMcp = useMemo(
    () => new Set<string>(detailSession?.mcpServers ?? []),
    [detailSession],
  );

  // Template lock state: mcpLockReason tells always ("locked ON") from never
  // ("locked OFF"); null/undefined = no lock info. A "never" lock can be
  // force-released after confirmation (mcpForced); while a template lock
  // exists every MCP patch must carry forceMcp so the backend skips its
  // always/never check.
  const mcpLockReason = detailSession?.mcpLockReason ?? null;
  const mcpLocked = detailSession?.mcpLocked === true;
  const mcpForceUnlocked = mcpLocked && mcpLockReason === 'never' && mcpForced;
  // An `always` template locks MCP on, but the server membership remains
  // editable. Keep the catalog visible and prevent removing the final server.
  // `never` remains locked until the explicit force-enable flow is confirmed.
  const mcpSelectionLocked =
    mcpLocked && mcpLockReason !== 'always' && !mcpForceUnlocked;
  const mcpEditable = !mcpSelectionLocked;

  // Toggle one MCP server in/out of the session's enabled set and persist the
  // full name list. Empty list clears them (backend supports [] / null).
  const updatePlugin = async (binding: PluginBinding) => {
    const { plugin_id: name, enabled: checked } = binding;
    if (!managerId || !detailSession || savingMcp || !mcpEditable) return;
    // Keep the backend's always-on invariant intact even during a render
    // transition or if an event is triggered programmatically.
    if (mcpLockReason === 'always' && !checked && enabledMcp.size <= 1) return;
    const next = new Set(enabledMcp);
    if (checked) next.add(name);
    else next.delete(name);
    const names = [...next];
    const bindings = [...(detailSession.pluginBindings ?? [...enabledMcp].map((plugin_id): PluginBinding =>
      ({ plugin_id, enabled: true, mode: 'standalone' }))).filter((item) => item.plugin_id !== name), binding];
    const useBindings = mcpServers.some((server) => server.supportedModes);
    setSavingMcp(true);
    try {
      const updated = await patchSession(
        managerId,
        { ...(useBindings ? { pluginBindings: bindings, expectedPluginRevision: detailSession.pluginSelectionRevision ?? 0 }
          : { mcpServers: names }), ...(mcpLocked ? { forceMcp: true } : {}) },
      );
      setDetailSession((d) => {
        if (!d) return d;
        return d.id === managerId ? { ...d, ...updated, mcpServers: updated.mcpServers ?? names } : d;
      });
      useSessionStore.getState().updateSession(managerId, updated);
      if (updated.pluginRestart) useWorkerStore.getState().applyDelayedRestart(updated.pluginRestart);
      showToast(useBindings ? (updated.pluginApplyStatus === 'pending' ? '已保存 · 等待空闲后重启'
        : updated.pluginApplyStatus === 'failed' ? `已保存 · 重启失败：${updated.restartError ?? '请重试'}`
        : updated.pluginApplyStatus === 'next_start' ? '已保存 · 下次启动生效' : '已生效')
        : checked ? `Enabled MCP server "${name}"` : `Disabled MCP server "${name}"`);
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Update failed', 'error');
    } finally {
      setSavingMcp(false);
    }
  };

  // Force-enable entry for a "never" template lock: confirm, then reveal the
  // server list with patches carrying forceMcp (the lock itself stays armed).
  const forceEnableMcp = () => {
    if (!confirm('This template locks MCP off. Force-enable anyway?')) return;
    setMcpForced(true);
  };

  const toggle = async (targetId: string, checked: boolean) => {
    if (!managerId || !detailSession || busyId) return;
    const target = sessions.find((s) => s.id === targetId);
    const label = target?.name || targetId;
    if (checked && target && useAppSettingsStore.getState().notifications.confirmCrossWorkspaceManagement) {
      const manager = sessions.find((s) => s.id === managerId);
      if (manager && effectiveWorkspaceIds(target, sessions)[0] !== effectiveWorkspaceIds(manager, sessions)[0]) {
        const destinationId = effectiveWorkspaceIds(manager, sessions)[0] ?? null;
        const destinationName = useWorkspaceStore.getState().workspaces.find((w) => w.id === destinationId)?.name ?? '未分组';
        const subtreeCount = 1 + collectDescendants(buildManagerEdges(sessions), targetId).size;
        const accepted = await confirmWorkspaceManagerChange({
          changeType: 'attach',
          sessionName: label,
          subtreeCount,
          managerName: manager.name || manager.id,
          targetWorkspaceName: destinationName,
        });
        if (!accepted) return;
      }
    }
    setBusyId(targetId);
    try {
      if (checked) {
        await claimSession(managerId, targetId);
        showToast(`Now managing "${label}"`);
      } else {
        await unclaimSession(managerId, targetId);
        showToast(`Stopped managing "${label}"`);
      }
      // Optimistic local update: managedIds/subscribedIds derive from the
      // detailSession snapshot fetched on open, and loadSessions is summary=1
      // (no managed/reportSubscriptions) — without this the buttons stay stale
      // even though the backend already applied the change. Claim auto-subscribes
      // and unclaim auto-unsubscribes (server-side), so both sets move together.
      setDetailSession((d) => {
        if (!d) return d;
        const managed = new Set(d.managed ?? []);
        const subs = new Set(d.reportSubscriptions ?? []);
        if (checked) {
          managed.add(targetId);
          subs.add(targetId);
        } else {
          managed.delete(targetId);
          subs.delete(targetId);
        }
        return {
          ...d,
          managed: [...managed],
          reportSubscriptions: [...subs],
        };
      });
      await loadSessions();
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Manage failed', 'error');
    } finally {
      setBusyId(null);
    }
  };

  const toggleSubscribe = async (targetId: string, checked: boolean) => {
    if (!managerId || !detailSession || busyId) return;
    setBusyId(targetId);
    const target = sessions.find((s) => s.id === targetId);
    const label = target?.name || targetId;
    try {
      if (checked) {
        await reportSubscribe(managerId, targetId);
        showToast(`Subscribed to "${label}" reports`);
      } else {
        await reportUnsubscribe(managerId, targetId);
        showToast(`Unsubscribed from "${label}" reports`);
      }
      // Optimistic local update so the button + header count reflect immediately.
      setDetailSession((d) => {
        if (!d) return d;
        const subs = new Set(d.reportSubscriptions ?? []);
        if (checked) subs.add(targetId);
        else subs.delete(targetId);
        return { ...d, reportSubscriptions: [...subs] };
      });
      await loadSessions();
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Subscribe failed', 'error');
    } finally {
      setBusyId(null);
    }
  };

  const toggleReadonly = async (targetId: string, enabled: boolean) => {
    if (!managerId || !detailSession || busyId) return;
    setBusyId(targetId);
    const target = sessions.find((s) => s.id === targetId);
    const label = target?.name || targetId;
    try {
      await setSessionReadonly(managerId, targetId, enabled, target?.readonlySession);
      useSessionStore.getState().updateSession(targetId, { readonlySession: enabled });
      showToast(`${enabled ? 'Block agent control enabled' : 'Block agent control disabled'} for "${label}"`);
      await loadSessions();
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Block agent control update failed', 'error');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="flex flex-col gap-5">
      {!managerId && (
        <div className="py-6 text-center text-sm text-text-tertiary">Session not found</div>
      )}

      {managerId && (
        <>
          <FreshnessStatus
            state={detailFreshness}
            updatedAt={detailSession?.updatedAt ?? session?.updatedAt}
            source={detailSession ? 'session metadata' : 'session summary cache'}
            error={detailError}
            onRetry={detailError ? () => setDetailRetrySeq((value) => value + 1) : undefined}
          />
          {detailLoading && !detailSession && <FreshnessSkeleton label="Loading session metadata" />}
          {/* Tabs mirror the App Settings layout. The desktop modal and the
              mobile full page render this same panel, so both share them. */}
          <div
            role="tablist"
            aria-label="Manage sections"
            className="flex shrink-0 flex-wrap border-b border-border-default"
            onKeyDown={(event) => {
              const currentIndex = MANAGE_TABS.indexOf(activeTab);
              const nextIndex =
                event.key === 'ArrowRight'
                  ? (currentIndex + 1) % MANAGE_TABS.length
                  : event.key === 'ArrowLeft'
                    ? (currentIndex - 1 + MANAGE_TABS.length) % MANAGE_TABS.length
                    : event.key === 'Home'
                      ? 0
                      : event.key === 'End'
                        ? MANAGE_TABS.length - 1
                        : null;
              if (nextIndex === null) return;
              event.preventDefault();
              const nextTab = MANAGE_TABS[nextIndex]!;
              document.getElementById(`manage-tab-${nextTab}`)?.focus();
              setActiveTab(nextTab);
            }}
          >
            {MANAGE_TABS.map((tab) => (
              <button
                key={tab}
                type="button"
                role="tab"
                id={`manage-tab-${tab}`}
                aria-controls="manage-tabpanel"
                aria-selected={activeTab === tab}
                tabIndex={activeTab === tab ? 0 : -1}
                onClick={() => setActiveTab(tab)}
                className={`shrink-0 whitespace-nowrap border-b-2 px-3 py-2.5 text-xs transition-colors ${
                  activeTab === tab
                    ? 'border-accent text-text-primary'
                    : 'border-transparent text-text-tertiary hover:text-text-primary'
                }`}
              >
                {MANAGE_TAB_LABELS[tab]}
              </button>
            ))}
          </div>
          <div
            role="tabpanel"
            id="manage-tabpanel"
            aria-labelledby={`manage-tab-${activeTab}`}
            tabIndex={0}
            className="flex flex-col gap-5"
          >
          {activeTab === 'relationship' && (
            <>
          {/* ── Section 1: Managed by ── */}
          <section className="flex flex-col gap-2">
            <SectionHeader
              title="Managed by"
              subtitle="The manager (parent) session that claimed this session."
            />
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded border border-border-muted bg-bg-primary px-2.5 py-2">
              <div className="min-w-0 flex-1 basis-32">
                {managedBy ? (
                  <>
                    <div className="text-sm text-text-primary truncate">
                      {managedByLabel || managedBy}
                    </div>
                    <div className="text-[11px] text-text-tertiary truncate">{managedBy}</div>
                  </>
                ) : (
                  <div className="text-sm text-text-tertiary">Unmanaged</div>
                )}
                {managerLoading && managedBy && <div className="mt-1 text-[11px] text-text-tertiary">manager metadata refreshing…</div>}
                {managerError && managedBy && (
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-danger">
                    <span>manager metadata error: {managerError}</span>
                    <button
                      type="button"
                      className="rounded border border-border-default px-1.5 py-0.5 text-text-secondary hover:bg-bg-tertiary"
                      onClick={() => {
                        setManagerError(null);
                        setManagerDetail(null);
                        setManagerLoading(true);
                        const requestId = ++managerRequestSeq.current;
                        fetchSession(managedBy)
                          .then((m) => {
                            if (managerRequestSeq.current !== requestId) return;
                            managerCache.current.set(managedBy, m);
                            setManagerDetail(m);
                            setManagerLoading(false);
                          })
                          .catch((error) => {
                            if (managerRequestSeq.current !== requestId) return;
                            setManagerLoading(false);
                            setManagerError(error instanceof Error ? error.message : 'Manager metadata unavailable');
                          });
                      }}
                    >
                      Retry
                    </button>
                  </div>
                )}
              </div>
              {managedBy && (
                <div data-testid="managed-by-actions" className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                  {onViewRelationship && (
                    <div
                      data-testid="managed-by-relationship-action"
                      className="flex shrink-0 items-center border-r border-border-muted pr-2 mr-1"
                    >
                      <button
                        type="button"
                        data-testid={`view-relationship-${managedBy}`}
                        aria-label={`View Relationship for ${managedByLabel || managedBy}`}
                        title={`View Relationship for ${managedByLabel || managedBy}`}
                        onClick={() => onViewRelationship(managedBy)}
                        className="shrink-0 inline-flex items-center whitespace-nowrap rounded border border-border-default bg-bg-tertiary px-1.5 sm:px-2 py-1 text-[10px] sm:text-[11px] font-medium text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary"
                      >
                        View Relationship
                      </button>
                    </div>
                  )}
                  {/* Unmanage: removes the manage link (mirrors the manager's
                      "Managed" row action for this session). */}
                  <button
                    type="button"
                    onClick={cancelManagedBy}
                    disabled={managedBusy}
                    title="Break the manage link (this session becomes unmanaged)"
                    className="shrink-0 inline-flex items-center whitespace-nowrap gap-0.5 sm:gap-1 rounded border border-border-default bg-bg-tertiary px-1.5 sm:px-2 py-1 text-[10px] sm:text-[11px] font-medium text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary disabled:opacity-60 disabled:pointer-events-none"
                  >
                    <Unlink size={12} className="h-2.5 w-2.5 sm:h-3 sm:w-3" />
                    Unmanage
                  </button>
                  {/* Reports: mirrors the manager's Subscribe row action for this
                      session — start/stop the manager's completion-report
                      subscription without changing the manage link. */}
                  <button
                    type="button"
                    onClick={() => toggleManagedReports(!managerSubscribesToSelf)}
                    disabled={managedBusy}
                    title={
                      managerSubscribesToSelf
                        ? 'Stop sending completion reports to the manager (the manage link stays)'
                        : 'Resume sending completion reports to the manager'
                    }
                    className={`shrink-0 inline-flex items-center whitespace-nowrap gap-0.5 sm:gap-1 rounded border px-1.5 sm:px-2 py-1 text-[10px] sm:text-[11px] font-medium transition-colors disabled:opacity-60 disabled:pointer-events-none ${
                      managerSubscribesToSelf
                        ? 'border-accent/50 bg-accent/10 text-accent'
                        : 'border-border-default bg-bg-tertiary text-text-secondary hover:bg-bg-hover hover:text-text-primary'
                    }`}
                  >
                    <Bell size={12} className="h-2.5 w-2.5 sm:h-3 sm:w-3" />
                    {managerSubscribesToSelf ? 'Stop reports' : 'Start reports'}
                  </button>
                  {/* Authenticated users can toggle Agent control online. */}
                  <button
                    type="button"
                    onClick={() => toggleManagedReadonly(!isManagedReadonly)}
                    disabled={managedBusy}
                    aria-pressed={isManagedReadonly}
                    title={
                      isManagedReadonly
                        ? 'Click to allow Agent operations'
                        : 'Click to prohibit all Agent operations (禁止 Agent 操作)'
                    }
                    className={`shrink-0 inline-flex items-center whitespace-nowrap gap-0.5 sm:gap-1 rounded border px-1.5 sm:px-2 py-1 text-[10px] sm:text-[11px] font-medium transition-colors disabled:opacity-60 disabled:pointer-events-none ${
                      isManagedReadonly
                        ? 'border-amber-500/50 bg-amber-500/10 text-amber-400'
                        : 'border-border-default bg-bg-tertiary text-text-secondary hover:bg-bg-hover hover:text-text-primary'
                    }`}
                  >
                    {isManagedReadonly ? (
                      <Lock size={12} className="h-2.5 w-2.5 sm:h-3 sm:w-3" />
                    ) : (
                      <Unlock size={12} className="h-2.5 w-2.5 sm:h-3 sm:w-3" />
                    )}
                    Block agent control
                  </button>
                </div>
              )}
              {!managedBy && (
                <div className="flex flex-wrap items-center gap-2">
                  {/* Authenticated users can toggle Agent control online. */}
                  <button
                    type="button"
                    onClick={() => toggleManagedReadonly(!isManagedReadonly)}
                    disabled={managedBusy}
                    aria-pressed={isManagedReadonly}
                    title={
                      isManagedReadonly
                        ? 'Click to allow Agent operations'
                        : 'Click to prohibit all Agent operations (禁止 Agent 操作)'
                    }
                    className={`shrink-0 inline-flex items-center whitespace-nowrap gap-0.5 sm:gap-1 rounded border px-1.5 sm:px-2 py-1 text-[10px] sm:text-[11px] font-medium transition-colors disabled:opacity-60 disabled:pointer-events-none ${
                      isManagedReadonly
                        ? 'border-amber-500/50 bg-amber-500/10 text-amber-400'
                        : 'border-border-default bg-bg-tertiary text-text-secondary hover:bg-bg-hover hover:text-text-primary'
                    }`}
                  >
                    {isManagedReadonly ? (
                      <Lock size={12} className="h-2.5 w-2.5 sm:h-3 sm:w-3" />
                    ) : (
                      <Unlock size={12} className="h-2.5 w-2.5 sm:h-3 sm:w-3" />
                    )}
                    Block agent control
                  </button>
                </div>
              )}
            </div>
          </section>

          {/* ── Section 2: Manages ── */}
          <section className="flex flex-col gap-2">
            <SectionHeader
              title="Manages / 管理谁"
              subtitle={`${
                detailSession?.name || session?.name || 'Untitled'
              } manages the sessions marked below; Subscribe controls completion reports.`}
            />

            {/* Search */}
            <div className="relative">
              <Search
                size={12}
                className="absolute left-2 top-1/2 -translate-y-1/2 text-text-tertiary pointer-events-none"
              />
              <input
                type="text"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setShowAll(false);
                }}
                placeholder="Search sessions by name or ID..."
                className="w-full bg-bg-tertiary border border-border-default rounded text-xs py-1.5 pl-6 pr-2 text-text-primary placeholder:text-text-tertiary outline-none focus:border-accent/50"
              />
            </div>

            <div className="flex items-center justify-between text-[11px] text-text-tertiary">
              <span>
                {managedIds.size} managed &middot; {subscribedIds.size} subscribed &middot;{' '}
                {filtered.length} available
              </span>
            </div>

            {/* Candidate list — rows wrap actions on narrow screens while the
                list keeps its vertical scrolling behavior. */}
            <div className="max-h-56 overflow-y-auto space-y-0.5 rounded border border-border-muted bg-bg-primary p-1">
              {visible.length === 0 && (
                <div className="py-4 text-center text-sm text-text-tertiary">
                  No matching sessions
                </div>
              )}
              {visible.map((c) => {
                const isManaged = managedIds.has(c.id);
                const isSubscribed = subscribedIds.has(c.id);
                const isReadonly = c.readonlySession === true;
                return (
                  <div
                    key={c.id}
                    className={`flex flex-wrap items-center gap-x-2 gap-y-1.5 px-2.5 py-1.5 rounded transition-colors hover:bg-bg-tertiary ${
                      busyId !== null ? 'pointer-events-none opacity-70' : ''
                    }`}
                  >
                    {/* The name can shrink and truncate; controls wrap onto the
                        next line instead of forcing horizontal list overflow. */}
                    <div className="min-w-0 flex-1 basis-32">
                      <div className="text-sm text-text-primary truncate" title={c.name || 'Untitled'}>
                        {c.name || 'Untitled'}
                      </div>
                      <div className="text-[11px] text-text-tertiary truncate">{c.id}</div>
                    </div>
                    {c.adapter && (
                      <span className="text-[10px] text-text-tertiary bg-bg-tertiary border border-border-default rounded px-1 py-px shrink-0">
                        {c.adapter}
                      </span>
                    )}
                    <div data-testid={`candidate-actions-${c.id}`} className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                    {isManaged && onViewRelationship && (
                      <div
                        data-testid={`relationship-action-group-${c.id}`}
                        className="flex shrink-0 items-center border-r border-border-muted pr-2 mr-1"
                      >
                        <button
                          type="button"
                          data-testid={`view-relationship-${c.id}`}
                          aria-label={`View Relationship for ${c.name || 'Untitled'}`}
                          title={`View Relationship for ${c.name || 'Untitled'}`}
                          onClick={() => onViewRelationship(c.id)}
                          disabled={busyId !== null}
                          className="shrink-0 inline-flex items-center whitespace-nowrap rounded border border-border-default bg-bg-tertiary px-1.5 sm:px-2 py-1 text-[10px] sm:text-[11px] font-medium text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary disabled:pointer-events-none disabled:opacity-50"
                        >
                          View Relationship
                        </button>
                      </div>
                    )}
                    {/* Manage button: gray "Manage" → blue "Managed" when active */}
                    <button
                      type="button"
                      onClick={() => toggle(c.id, !isManaged)}
                      disabled={busyId !== null}
                      title={
                        isManaged
                          ? 'Click to stop managing'
                          : 'Click to manage (also subscribes to reports)'
                      }
                      className={`shrink-0 inline-flex items-center whitespace-nowrap gap-0.5 sm:gap-1 rounded border px-1.5 sm:px-2 py-1 text-[10px] sm:text-[11px] font-medium transition-colors ${
                        isManaged
                          ? 'border-accent/50 bg-accent/10 text-accent'
                          : 'border-border-default bg-bg-tertiary text-text-secondary hover:bg-bg-hover hover:text-text-primary'
                      }`}
                    >
                      {isManaged ? <Check size={12} className="h-2.5 w-2.5 sm:h-3 sm:w-3" /> : <Star size={12} className="h-2.5 w-2.5 sm:h-3 sm:w-3" />}
                      {isManaged ? 'Managed' : 'Manage'}
                    </button>
                    {/* Subscribe button: gray "Subscribe" → blue "Subscribed" */}
                    <button
                      type="button"
                      onClick={() => toggleSubscribe(c.id, !isSubscribed)}
                      disabled={busyId !== null}
                      title={
                        isSubscribed
                          ? 'Click to unsubscribe from reports'
                          : 'Click to subscribe to completion reports'
                      }
                      className={`shrink-0 inline-flex items-center whitespace-nowrap gap-0.5 sm:gap-1 rounded border px-1.5 sm:px-2 py-1 text-[10px] sm:text-[11px] font-medium transition-colors ${
                        isSubscribed
                          ? 'border-accent/50 bg-accent/10 text-accent'
                          : 'border-border-default bg-bg-tertiary text-text-secondary hover:bg-bg-hover hover:text-text-primary'
                      }`}
                    >
                      {isSubscribed ? <Check size={12} className="h-2.5 w-2.5 sm:h-3 sm:w-3" /> : <Bell size={12} className="h-2.5 w-2.5 sm:h-3 sm:w-3" />}
                      {isSubscribed ? 'Subscribed' : 'Subscribe'}
                    </button>
                    {/* Protection belongs to the Session, independently of management. */}
                    <button
                      type="button"
                      onClick={() => toggleReadonly(c.id, !isReadonly)}
                      disabled={busyId !== null}
                      aria-pressed={isReadonly}
                      title={isReadonly
                          ? 'Click to allow Agent operations'
                          : 'Click to prohibit all Agent operations (禁止 Agent 操作)'}
                      className={`shrink-0 inline-flex items-center whitespace-nowrap gap-0.5 sm:gap-1 rounded border px-1.5 sm:px-2 py-1 text-[10px] sm:text-[11px] font-medium transition-colors disabled:opacity-50 disabled:pointer-events-none ${
                        isReadonly
                          ? 'border-amber-500/50 bg-amber-500/10 text-amber-400'
                          : 'border-border-default bg-bg-tertiary text-text-secondary hover:bg-bg-hover hover:text-text-primary'
                      }`}
                    >
                      {isReadonly ? <Lock size={12} className="h-2.5 w-2.5 sm:h-3 sm:w-3" /> : <Unlock size={12} className="h-2.5 w-2.5 sm:h-3 sm:w-3" />}
                      Block agent control
                    </button>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Show-all toggle */}
            {!showAll && filtered.length > SHOW_LIMIT && (
              <button
                onClick={() => setShowAll(true)}
                className="w-full text-xs text-accent hover:underline py-1 text-center transition-colors"
              >
                Show all ({filtered.length})
              </button>
            )}
          </section>
            </>
          )}

          {activeTab === 'workspaces' && (
            <ManageWorkspacesSection sessionId={managerId} fallbackSession={detailSession} />
          )}

          {activeTab === 'access' && (
            <>
          {/* ── Section 3: Pan Access ── */}
          <section className="flex flex-col gap-2">
            <SectionHeader
              title="Pan Access"
              subtitle="Capability flags for the MCP path only — manage actions from this UI are never restricted."
            />
            <div className="rounded border border-border-muted bg-bg-primary p-1 divide-y divide-border-muted">
              {PAN_ACCESS_ROWS.map((row) => (
                <SwitchRow
                  key={row.key}
                  label={row.label}
                  hint={row.hint}
                  desc={row.desc}
                  checked={Boolean(panAccess[row.key])}
                  disabled={savingFlag !== null || detailSession === null}
                  onChange={(v) => togglePanAccess(row.key, v)}
                />
              ))}
            </div>
          </section>
            </>
          )}

          {activeTab === 'mcp' && (
            <>
          {/* ── Section 4: MCP Server ── */}
          <section className="flex flex-col gap-2">
            <SectionHeader
              title="MCP Server / MCP 服务"
              subtitle="选择插件及启用方式。原生 / 独立 MCP 等待空闲重启；已接入的聚合能力即时更新。"
            />
            {pluginRestart && ['pending', 'restarting', 'failed'].includes(pluginRestart.status) && (
              <p role="status" className="mt-2 text-xs text-text-secondary">
                {pluginRestart.status === 'failed'
                  ? `重启失败：${pluginRestart.error ?? '请重试'}`
                  : pluginRestart.status === 'restarting' ? '正在重启并加载 MCP 配置…' : '已保存 · 等待空闲后重启'}
              </p>
            )}
            {mcpSelectionLocked ? (
              <div className="rounded border border-border-muted bg-bg-primary px-2.5 py-2 text-[11px] text-text-tertiary flex items-center justify-between gap-2">
                <span>
                  {mcpLockReason === 'never'
                    ? 'MCP is locked OFF by the session template — selection disabled.'
                    : 'MCP is locked by the session template — selection disabled.'}
                </span>
                {mcpLockReason === 'never' && (
                  <button
                    type="button"
                    onClick={forceEnableMcp}
                    disabled={savingMcp}
                    title="Bypass the template lock after confirmation"
                    className="shrink-0 inline-flex items-center rounded border border-border-default bg-bg-tertiary px-2 py-1 text-[11px] font-medium text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary disabled:opacity-60 disabled:pointer-events-none"
                  >
                    Force enable
                  </button>
                )}
              </div>
            ) : (
              <>
                {mcpLocked && mcpLockReason === 'always' && (
                  <div className="rounded border border-border-muted bg-bg-primary px-2.5 py-2 text-[11px] text-text-tertiary">
                    MCP is locked ON by the session template — at least one server must remain enabled.
                  </div>
                )}
                <div className="rounded border border-border-muted bg-bg-primary p-1 space-y-0.5">
                  {mcpError && (
                    <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-2 text-[11px] text-danger">
                      <span>MCP catalog error: {mcpError}</span>
                      <button
                        type="button"
                        className="rounded border border-border-default px-1.5 py-0.5 text-text-secondary hover:bg-bg-tertiary"
                        onClick={() => setMcpRetrySeq((value) => value + 1)}
                      >
                        Retry
                      </button>
                    </div>
                  )}
                  {!mcpCatalogLoaded && mcpServers.length === 0 && (
                    <div className="py-3 text-center text-[11px] text-text-tertiary">
                      Loading MCP servers…
                    </div>
                  )}
                  {mcpCatalogLoaded && mcpServers.length === 0 && (
                    <div className="py-4 text-center text-sm text-text-tertiary">
                      No MCP servers available (manifest not loaded)
                    </div>
                  )}
                  <PluginSelection servers={mcpServers}
                    bindings={detailSession?.pluginBindings ?? [...enabledMcp].map((plugin_id) =>
                      ({ plugin_id, enabled: true, mode: 'standalone' }))}
                    disabled={savingMcp || detailSession === null || !mcpEditable}
                    keepOne={mcpLockReason === 'always'} onChange={updatePlugin} />
                </div>
              </>
            )}
          </section>
            </>
          )}
          </div>
        </>
      )}
    </div>
  );
}

export function ManageModal({ open, onClose, sessionId, onViewRelationship }: ManageModalProps) {
  return (
    <Modal open={open} onClose={onClose} title="Manage Sessions" size="xl">
      <ManageSessionsPanel open={open} sessionId={sessionId} onViewRelationship={onViewRelationship} />
    </Modal>
  );
}
