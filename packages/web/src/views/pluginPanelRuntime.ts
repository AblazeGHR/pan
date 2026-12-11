import type { AccountQuota, AccountSnapshot } from '@/types/pluginPanels';
import { useAutomationAuth } from '@/stores/automationStore';

/** A quota is only considered fresh for five minutes. The boundary is strict:
 *  exactly 300000 ms old is still fresh, 300001 ms is stale. */
export const QUOTA_STALE_AFTER_MS = 5 * 60_000;
/** Cap on simultaneous quota reads so entering a panel with many stale configs
 *  does not fire the whole batch at once. */
export const QUOTA_REFRESH_CONCURRENCY = 2;

export interface QuotaResult {
  id: string;
  app: string;
  quota: AccountQuota;
}

export interface PanelScope {
  pluginId: string;
  panelId: string;
  authContext: string | null;
  authEpoch: number;
}

let authEpoch = 0;
const DISPLAY_KEY = 'pan.plugin-panel-display.v1';
const displayMemory = new Map<string, unknown>();
const statusRequests = new Map<string, Promise<unknown>>();

export function capturePanelScope(pluginId: string, panelId: string): PanelScope {
  const auth = useAutomationAuth.getState();
  return { pluginId, panelId, authEpoch, authContext: auth.authenticated ? auth.cacheContext : null };
}

export function isPanelScopeCurrent(scope: PanelScope): boolean {
  const auth = useAutomationAuth.getState();
  return !!scope.authContext && auth.authenticated && auth.cacheContext === scope.authContext && scope.authEpoch === authEpoch;
}

function displayKey(scope: PanelScope, view: string): string {
  return JSON.stringify([scope.pluginId, scope.panelId, view]);
}

export function readPanelDisplay<T>(scope: PanelScope, view: string): T | null {
  if (!isPanelScopeCurrent(scope)) return null;
  const key = displayKey(scope, view);
  if (displayMemory.has(key)) return displayMemory.get(key) as T;
  try {
    const raw = sessionStorage.getItem(DISPLAY_KEY);
    if (!raw || raw.length > 256_000) return null;
    const stored = JSON.parse(raw);
    if (stored.version !== 1 || stored.context !== scope.authContext) {
      sessionStorage.removeItem(DISPLAY_KEY);
      return null;
    }
    return stored.entries?.[key] ?? null;
  } catch { return null; } // Storage denial/corruption must not break live reads.
}

export function writePanelDisplay(scope: PanelScope, view: string, display: unknown): void {
  if (!isPanelScopeCurrent(scope)) return;
  const key = displayKey(scope, view);
  displayMemory.set(key, display);
  try {
    const raw = sessionStorage.getItem(DISPLAY_KEY);
    let entries: Record<string, unknown> = {};
    if (raw && raw.length <= 256_000) {
      try {
        const stored = JSON.parse(raw);
        if (stored.version === 1 && stored.context === scope.authContext && stored.entries && typeof stored.entries === 'object') entries = stored.entries;
      } catch { /* Replace an invalid display envelope with this live success. */ }
    }
    delete entries[key];
    entries[key] = display;
    while (Object.keys(entries).length > 12) {
      const oldest = Object.keys(entries)[0];
      if (oldest === undefined) break;
      delete entries[oldest];
    }
    const encoded = JSON.stringify({ version: 1, context: scope.authContext, entries });
    if (encoded.length <= 256_000) sessionStorage.setItem(DISPLAY_KEY, encoded);
  } catch { /* Memory still works when sessionStorage is unavailable or full. */ }
}

export function startPanelRead<T>(scope: PanelScope, view: string, factory: () => Promise<T>): Promise<T> {
  return dedupe(statusRequests, keyFor(scope, view), () => factory().then(value => {
    if (!isPanelScopeCurrent(scope)) throw new Error('登录已变化，请重新读取');
    return value;
  })).promise as Promise<T>;
}

/** A display projection, never a source of revisions for a write. In
 * particular do not persist provider URLs/notes, arbitrary quota diagnostics,
 * unknown extra fields or account credentials returned by a future helper. */
export function projectAccountDisplay(snapshot: AccountSnapshot): AccountSnapshot {
  return {
    app: snapshot.app, currentProviderId: snapshot.currentProviderId, observedAt: snapshot.observedAt,
    providers: snapshot.providers.map(provider => ({
      id: provider.id, name: provider.name, origin: null, isCurrent: provider.isCurrent,
      category: provider.category, nonManualDisabled: provider.nonManualDisabled,
      quota: provider.quota ? {
        status: provider.quota.status, available: provider.quota.available,
        queriedAt: provider.quota.queriedAt, message: null,
        tiers: provider.quota.tiers.map(tier => ({ name: tier.name, usedPercent: tier.usedPercent, resetsAt: tier.resetsAt })),
        balances: provider.quota.balances.map(balance => ({
          planName: balance.planName, remaining: balance.remaining, used: balance.used,
          total: balance.total, unit: balance.unit,
        })),
      } : null,
    })),
    // Login is the account label rendered by this page; no other account
    // metadata or auth transport is retained. Revision is deliberately absent.
    accounts: snapshot.accounts.map(account => ({ id: account.id, login: account.login,
      isDefault: account.isDefault, reauthRequired: account.reauthRequired })),
    accountError: null,
  };
}

/** Unknown timestamps need a query: an absent timestamp cannot prove
 *  freshness. A timestamp from the future (clock skew) yields a negative age,
 *  which is treated as fresh rather than inventing an age; it never needs a
 *  query just because the clock disagrees. */
export function needsQuotaRefresh(quota: AccountQuota | null | undefined, now: number): boolean {
  if (!quota) return true;
  const queriedAt = quota.queriedAt;
  if (queriedAt == null || !Number.isFinite(queriedAt)) return true;
  return now - queriedAt > QUOTA_STALE_AFTER_MS;
}

/** Merge a server snapshot into the last known one without losing quota reads
 *  that completed after the request started. The snapshot is otherwise
 *  authoritative: a provider without quota stays without quota. `keepQuota`
 *  marks providers whose locally applied value is newer than this request. */
export function mergeSnapshots(
  previous: AccountSnapshot | null,
  incoming: AccountSnapshot,
  keepQuota?: (providerId: string) => boolean,
): AccountSnapshot {
  if (!previous || previous.app !== incoming.app) return incoming;
  return {
    ...incoming,
    providers: incoming.providers.map((provider) => {
      const earlier = previous.providers.find((item) => item.id === provider.id);
      if (!earlier) return provider;
      return keepQuota?.(provider.id) ? { ...provider, quota: earlier.quota } : provider;
    }),
  };
}

/** Live snapshots stay in memory; only the explicit display projection enters
 * same-tab storage. Keys isolate authentication context, plugin, panel and app.
 * Every mount must separately confirm a live list before enabling writes. */
const snapshots = new Map<string, AccountSnapshot>();
const listRequests = new Map<string, ListEntry>();
const quotaRequests = new Map<string, Promise<QuotaResult>>();
/** Generation of the shared snapshot. A pending list started before a write
 *  must not be applied after that write, even when a different mount reuses it. */
const snapshotVersions = new Map<string, number>();
/** Generation of each provider's quota patch, shared across mounts. */
const quotaVersions = new Map<string, number>();
let quotaVersionSeq = 0;

function keyFor(scope: PanelScope, app: string): string {
  return `${scope.authContext}\u0000${scope.authEpoch}\u0000${scope.pluginId}\u0000${scope.panelId}\u0000${app}`;
}

function quotaKeyFor(scope: PanelScope, app: string, providerId: string): string {
  return keyFor(scope, app) + '\u0000' + providerId;
}

export function readCachedSnapshot(scope: PanelScope, app: string): AccountSnapshot | null {
  if (!isPanelScopeCurrent(scope)) return null;
  const memory = snapshots.get(keyFor(scope, app));
  if (memory) return memory;
  try {
    const stored = readPanelDisplay<AccountSnapshot>(scope, app);
    if (!stored || stored.app !== app) return null;
    return projectAccountDisplay(stored);
  } catch { return null; }
}

export function writeCachedSnapshot(scope: PanelScope, snapshot: AccountSnapshot): void {
  if (!isPanelScopeCurrent(scope)) return;
  snapshots.set(keyFor(scope, snapshot.app), snapshot);
  writePanelDisplay(scope, snapshot.app, projectAccountDisplay(snapshot));
}

export function currentSnapshotVersion(scope: PanelScope, app: string): number {
  return snapshotVersions.get(keyFor(scope, app)) ?? 0;
}

export function bumpSnapshotVersion(scope: PanelScope, app: string): number {
  const next = currentSnapshotVersion(scope, app) + 1;
  snapshotVersions.set(keyFor(scope, app), next);
  return next;
}

export function markQuotaVersion(scope: PanelScope, app: string, providerId: string): number {
  quotaVersionSeq += 1;
  quotaVersions.set(quotaKeyFor(scope, app, providerId), quotaVersionSeq);
  return quotaVersionSeq;
}

export function currentQuotaVersion(scope: PanelScope, app: string, providerId: string): number {
  return quotaVersions.get(quotaKeyFor(scope, app, providerId)) ?? 0;
}

export function captureQuotaVersions(scope: PanelScope, app: string): Record<string, number> {
  const prefix = keyFor(scope, app) + '\u0000';
  const captured: Record<string, number> = {};
  for (const [key, version] of quotaVersions) {
    if (key.startsWith(prefix)) captured[key.slice(prefix.length)] = version;
  }
  return captured;
}

interface ListEntry {
  promise: Promise<AccountSnapshot>;
  quotaVersions: Record<string, number>;
  snapshotVersion: number;
}

export interface ListTicket extends ListEntry {
  reused: boolean;
}

/** Deduplicates a list read across mounts (including StrictMode replay), while
 *  carrying the runtime generations captured when the request actually began.
 *  A ticket started before a switch is not reused afterwards and its response
 *  is discarded by the caller. */
export function startListRequest(scope: PanelScope, app: string,
  factory: () => Promise<AccountSnapshot>): ListTicket {
  const key = keyFor(scope, app);
  const snapshotVersion = currentSnapshotVersion(scope, app);
  const existing = listRequests.get(key);
  if (existing && existing.snapshotVersion === snapshotVersion) {
    return { ...existing, reused: true };
  }
  const quotaVersionsAtStart = captureQuotaVersions(scope, app);
  const created = factory().then(value => {
    if (!isPanelScopeCurrent(scope)) throw new Error('登录已变化，请重新读取');
    return value;
  });
  const entry: ListEntry = { promise: created, quotaVersions: quotaVersionsAtStart, snapshotVersion };
  entry.promise = created.finally(() => {
    if (listRequests.get(key) === entry) listRequests.delete(key);
  });
  listRequests.set(key, entry);
  return { ...entry, reused: false };
}

function dedupe<T>(requests: Map<string, Promise<T>>, key: string, factory: () => Promise<T>):
  { promise: Promise<T>; reused: boolean } {
  const existing = requests.get(key);
  if (existing) return { promise: existing, reused: true };
  const tracked = factory().finally(() => { if (requests.get(key) === tracked) requests.delete(key); });
  requests.set(key, tracked);
  return { promise: tracked, reused: false };
}

/** A second mount or StrictMode replay shares the quota read already in flight. */
export function dedupeQuotaRequest(scope: PanelScope, app: string, providerId: string,
  factory: () => Promise<QuotaResult>) {
  return dedupe(quotaRequests, quotaKeyFor(scope, app, providerId), () => factory().then(value => {
    if (!isPanelScopeCurrent(scope)) throw new Error('登录已变化，请重新读取');
    return value;
  }));
}

/** Run at most `limit` tasks at once; a rejected task never blocks the rest. */
export async function runLimited(tasks: (() => Promise<unknown>)[], limit: number): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const task = tasks[next];
      next += 1;
      if (!task) return;
      try { await task(); } catch { /* each caller records its own failure */ }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, () => worker()));
}

/** Tests only: the cache and the in-flight registries are process-wide. */
export function resetPluginPanelRuntime(preserveSession = false): void {
  snapshots.clear();
  listRequests.clear();
  quotaRequests.clear();
  snapshotVersions.clear();
  quotaVersions.clear();
  quotaVersionSeq = 0;
  displayMemory.clear();
  statusRequests.clear();
  if (!preserveSession) try { sessionStorage.removeItem(DISPLAY_KEY); } catch { /* unavailable */ }
}

useAutomationAuth.subscribe((next, previous) => {
  if (next.authenticated !== previous.authenticated || next.cacheContext !== previous.cacheContext
      || next.loginGeneration !== previous.loginGeneration) {
    authEpoch += 1;
    // On first verified restore, preserve the envelope for a context check.
    // Every logout, 401, account switch or new login rejects the previous one.
    resetPluginPanelRuntime(!previous.authenticated && next.authenticated && next.loginGeneration === 0);
  }
});
