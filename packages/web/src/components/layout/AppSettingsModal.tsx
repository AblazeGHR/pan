import { ErrorNotificationExclusions } from './ErrorNotificationExclusions';
import { UserCardReminderSettings } from './UserCardReminderSettings';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { McpRemoteSettings } from './McpRemoteSettings';
import { TailscaleSettings } from './TailscaleSettings';
import { LanSettings } from './LanSettings';
import { RemoteSettingsSection, RemoteStatus } from './RemoteSettingsSection';
import { Button } from '@/components/ui/Button';
import { LoginStartupSettings } from './LoginStartupSettings';
import { AutoReportSettingsGroup } from './AutoReportSettingsGroup';
import { TerminalBehaviorSettingsGroup } from './TerminalBehaviorSettingsGroup';
import {
  Bell,
  Database,
  KeyRound,
  Eye,
  Globe,
  Keyboard,
  Power,
  Search,
  Puzzle,
  SlidersHorizontal,
  ToggleLeft,
  X,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { SETTINGS_CATEGORY_LABELS, SETTINGS_TABS } from './settingsCategories';
import type { SettingsTab } from './settingsCategories';
import { SettingsSearchField, SettingsSearchResults } from './SettingsSearchPanel';
import { SETTINGS_SEARCH_ENTRIES, findSettingsGroupHeading, searchSettings } from './settingsSearch';
import type { SettingsSearchEntry } from './settingsSearch';
import { useAutomationAuth } from '@/stores/automationStore';
import { useAppSettingsStore } from '@/stores/appSettingsStore';
import type { AutoForceSendSettings } from '@/stores/appSettingsStore';
import { useCapability, usePlatformStore } from '@/stores/platformStore';
import { platformLabel } from '@/utils/platformCapabilities';
import { useUIStore } from '@/stores/uiStore';
import { JobRetentionSettings } from '@/components/jobs/JobRetentionSettings';
import { AuthorizationSettings } from './AuthorizationSettings';
import {
  reloadConfig,
  fetchRemoteStatus,
  restartRemoteTunnel,
  fetchMainRestartStatus,
  restartMainService,
  fetchMainExitStatus,
  exitMainService,
  fetchSessionLifecyclePreferences,
  updateSessionLifecyclePreferences,
  fetchHealth,
  updateWorkerSettings,
  fetchCodexModels,
  refreshCodexOfficialModels,
  fetchDataCatalog,
  fetchDataRetention,
  updateDataRetention,
} from '@/services/api';
import type {
  ApiConfigReloadResponse,
  ApiRemoteStatusResponse,
  ApiMainRestartStatusResponse,
  ApiMainExitStatusResponse,
  ApiSessionExitStrategy,
  ApiStartupPreference,
  ApiSessionLifecyclePreferences,
  ApiModelsResponse,
  ApiDataCatalogResponse,
  ApiDataRetentionResponse,
  DataRetentionPolicyId,
} from '@/types';
import type { GroupMode } from '@/stores/uiStore';
import { DataSettingsPanel } from './DataSettingsPanel';
import { SourceNotificationPanel } from './SourceNotificationPanel';
import { SessionErrorBridgeSetting } from './SessionErrorBridgeSetting';
import { CompletionBridgeDefaultsPanel } from './CompletionBridgeDefaultsPanel';
import { UnreadRecordingPanel } from './UnreadRecordingPanel';
import { QqPluginsPanel } from './QqPluginsPanel';
import { LocalPluginPanelsSettings } from './LocalPluginPanelsSettings';
import { ShortcutsSettings } from './ShortcutsSettings';
import { CodexNativePassthrough } from '@/components/session/CodexNativePassthrough';
import {
  lockerNotificationPermission,
  requestLockerNotificationPermission,
} from '@/services/lockerDesktopNotify';
import type { LockerNotificationPermission } from '@/services/lockerDesktopNotify';
import { useCurrentSession } from '@/stores/sessionStore';
import { reorderViewEntryIds, useViewEntries } from './viewEntries';
import { resolveDropZone } from '@/components/session/sessionDrag';

interface AppSettingsModalProps {
  open: boolean;
  onClose: () => void;
}

const GROUP_OPTIONS: { value: GroupMode; label: string }[] = [
  { value: 'none', label: 'Off' },
  { value: 'workdir', label: 'Working directory' },
  { value: 'manager', label: 'Manager' },
];

const WORKER_KEYS = ['timeout_sec', 'task_timeout_sec', 'idle_sec'] as const;

const DEFAULT_SESSION_LIFECYCLE: ApiSessionLifecyclePreferences = {
  exitStrategy: 'ask',
  startupPreference: 'ask',
  wakeMessage: '继续',
};

function normalizeSessionLifecyclePreferences(
  value: ApiSessionLifecyclePreferences,
): ApiSessionLifecyclePreferences {
  return {
    wakeMessage: value?.wakeMessage || '继续',
    exitStrategy: ['ask', 'offline', 'preserve-running'].includes(value?.exitStrategy)
      ? value.exitStrategy
      : 'ask',
    startupPreference: ['ask', 'wake-running', 'clear-illegal', 'preserve-running'].includes(value?.startupPreference)
      ? value.startupPreference
      : 'ask',
  };
}

function mainLifecycleOptions(
  strategy: ApiSessionExitStrategy,
  markRunningOffline: boolean | null,
): { markRunningSessionsOffline: boolean } | undefined | null {
  if (strategy !== 'ask') return undefined;
  return markRunningOffline === null
    ? null
    : { markRunningSessionsOffline: markRunningOffline };
}

function MainLifecycleRunningChoice({
  strategy,
  markRunningOffline,
  onChange,
  inputName,
}: {
  strategy: ApiSessionExitStrategy;
  markRunningOffline: boolean | null;
  onChange: (value: boolean) => void;
  inputName: string;
}) {
  if (strategy !== 'ask') {
    return (
      <p className="mt-3 text-[11px] text-text-secondary">
        Saved policy: stop all Workers and {strategy === 'offline'
          ? 'safely retire stopped execution.'
          : 'preserve unfinished execution as Illegal.'}
      </p>
    );
  }

  return (
    <fieldset className="mt-3 space-y-2">
      <legend className="text-[11px] text-text-secondary">
        For Sessions with outstanding execution or Illegal status:
      </legend>
      <label className="flex items-start gap-2 text-[11px] text-text-primary">
        <input
          type="radio"
          name={inputName}
          checked={markRunningOffline === true}
          onChange={() => onChange(true)}
        />
        <span>Safely retire execution after all Workers have stopped.</span>
      </label>
      <label className="flex items-start gap-2 text-[11px] text-text-primary">
        <input
          type="radio"
          name={inputName}
          checked={markRunningOffline === false}
          onChange={() => onChange(false)}
        />
        <span>Stop Workers and preserve unfinished execution as Illegal.</span>
      </label>
    </fieldset>
  );
}

const SETTINGS_TAB_META: Record<SettingsTab, { label: string; Icon: LucideIcon }> = {
  search: { label: 'Search', Icon: Search },
  lifecycle: { label: SETTINGS_CATEGORY_LABELS.lifecycle, Icon: Power },
  behavior: { label: SETTINGS_CATEGORY_LABELS.behavior, Icon: ToggleLeft },
  remote: { label: SETTINGS_CATEGORY_LABELS.remote, Icon: Globe },
  appearance: { label: SETTINGS_CATEGORY_LABELS.appearance, Icon: Eye },
  shortcuts: { label: SETTINGS_CATEGORY_LABELS.shortcuts, Icon: Keyboard },
  notifications: { label: SETTINGS_CATEGORY_LABELS.notifications, Icon: Bell },
  adapters: { label: SETTINGS_CATEGORY_LABELS.adapters, Icon: SlidersHorizontal },
  plugins: { label: SETTINGS_CATEGORY_LABELS.plugins, Icon: Puzzle },
  data: { label: SETTINGS_CATEGORY_LABELS.data, Icon: Database },
  authorization: { label: SETTINGS_CATEGORY_LABELS.authorization, Icon: KeyRound },
};

type ReloadScope = 'adapters' | 'worker' | 'plugin' | 'memory';
type MainRestartState =
  'idle' | 'confirming' | 'restarting' | 'restored' | 'timeout' | 'cancelled' | 'error';
type MainExitState = 'idle' | 'confirming' | 'exiting' | 'exited' | 'error';
type BehaviorAnchor = 'exit-strategy' | 'startup-preference';

function SwitchRow({
  label,
  hint,
  checked,
  onChange,
  disabled = false,
}: {
  label: string;
  hint?: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className="w-full flex items-center justify-between gap-3 px-3 py-2 text-left hover:bg-bg-hover transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
    >
      <span className="min-w-0">
        <span className="block text-xs text-text-primary">{label}</span>
        {hint && (
          <span className="block text-[10px] text-text-tertiary font-mono mt-0.5">{hint}</span>
        )}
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

const CHAT_VIEW_OPTIONS = [
  { value: 'tui', label: 'TUI', hint: 'Full-width role-bar rows with rendered Markdown (default).' },
  { value: 'bubble', label: 'Bubble', hint: 'Shrink-to-fit bubbles with rendered Markdown.' },
  { value: 'raw', label: 'Raw', hint: 'TUI rows, but each message body shows its original text, unrendered.' },
] as const;

/**
 * Explicit three-mode picker for the chat presentation. Persisted through the
 * same `setChatViewStyle`/config.json path as the TopBar selector, so the two
 * surfaces always agree and Raw is never confused with Bubble.
 */
function ChatViewSelect({
  value,
  onChange,
}: {
  value: 'tui' | 'bubble' | 'raw';
  onChange: (v: 'tui' | 'bubble' | 'raw') => void;
}) {
  const activeHint = CHAT_VIEW_OPTIONS.find((option) => option.value === value)?.hint ?? '';
  return (
    <div className="px-3 py-3">
      <div
        role="radiogroup"
        aria-label="Chat view"
        className="flex gap-1 rounded border border-border-default bg-bg-tertiary p-1"
      >
        {CHAT_VIEW_OPTIONS.map((option) => (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={value === option.value}
            onClick={() => onChange(option.value)}
            className={`flex-1 rounded px-2 py-1.5 text-xs transition-colors ${
              value === option.value
                ? 'bg-bg-primary text-text-primary shadow-sm'
                : 'text-text-secondary hover:text-text-primary'
            }`}
          >
            {option.label}
          </button>
        ))}
      </div>
      <p className="mt-1.5 text-[11px] text-text-tertiary leading-relaxed">{activeHint}</p>
    </div>
  );
}

function ReloadRow({
  label,
  hint,
  busy,
  action = 'Reload',
  onClick,
}: {
  label: string;
  hint: string;
  busy: boolean;
  action?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={busy}
      onClick={onClick}
      className="w-full flex items-center justify-between gap-3 px-3 py-2 text-left hover:bg-bg-hover transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
    >
      <span className="min-w-0">
        <span className="block text-xs text-text-primary">{label}</span>
        <span className="block text-[10px] text-text-tertiary font-mono mt-0.5">{hint}</span>
      </span>
      <span className="shrink-0 text-[11px] text-text-tertiary">
        {busy ? 'Reloading…' : action}
      </span>
    </button>
  );
}

/**
 * Edit dialog for the worker lifecycle timeouts (config.json worker
 * section). Rendered through its own portal to <body> so it stacks above
 * the App Settings card. Overlay click / X / Escape (handled by the parent,
 * which owns the state) close it.
 */
function WorkerEditModal({
  values,
  loading,
  saving,
  error,
  onValueChange,
  onSave,
  onClose,
}: {
  values: Record<string, string>;
  loading: boolean;
  saving: boolean;
  error: string | null;
  onValueChange: (key: string, value: string) => void;
  onSave: () => void;
  onClose: () => void;
}) {
  const FIELD_HINTS: Record<string, string> = {
    timeout_sec: 'Silence timeout — queued no-output / MCP read',
    task_timeout_sec: 'Stream running task duration cap',
    idle_sec: 'Idle reclaim timeout',
  };
  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Edit worker config"
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-[min(420px,92vw)] bg-bg-primary border border-border-default rounded-lg shadow-xl">
        {/* Header */}
        <div className="flex items-center justify-between gap-3 border-b border-border-default px-4 py-3">
          <div>
            <h3 className="text-sm font-semibold text-text-primary">Edit worker config</h3>
            <p className="mt-0.5 text-[11px] text-text-tertiary">
              Saved to config.json and applied without restart.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="text-text-tertiary hover:text-text-primary hover:bg-bg-tertiary p-1.5 rounded transition-colors shrink-0"
          >
            <X size={16} />
          </button>
        </div>

        {/* Body */}
        <div className="px-4 py-4 space-y-3">
          {WORKER_KEYS.map((k) => (
            <div key={k}>
              <label
                htmlFor={`worker-${k}`}
                className="block text-xs text-text-secondary font-mono"
              >
                {k}
              </label>
              <input
                id={`worker-${k}`}
                type="number"
                min="0"
                step="any"
                disabled={loading || saving}
                value={values[k] ?? ''}
                onChange={(e) => onValueChange(k, e.target.value)}
                className="mt-1 w-full rounded border border-border-default bg-bg-tertiary px-2 py-1.5 text-xs text-text-primary font-mono outline-none focus:border-accent disabled:opacity-50"
              />
              <p className="mt-1 text-[10px] text-text-tertiary leading-relaxed">
                {FIELD_HINTS[k]} (seconds)
              </p>
            </div>
          ))}
          {loading && <p className="text-[11px] text-text-tertiary">Loading current values…</p>}
          {error && (
            <div className="rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-[11px] text-danger">
              {error}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 border-t border-border-default px-4 py-3">
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="rounded border border-border-default px-3 py-1.5 text-xs text-text-secondary hover:bg-bg-hover transition-colors disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onSave}
            disabled={loading || saving}
            className="rounded bg-accent px-3 py-1.5 text-xs text-white hover:opacity-90 transition-opacity disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/**
 * Render the plugin half of a config-reload result: path-list diff
 * (added/removed manifests) + the freshly loaded template counts.
 */
function PluginResult({ plugin }: { plugin: NonNullable<ApiConfigReloadResponse['plugin']> }) {
  const beforeSet = new Set(plugin.before);
  const afterSet = new Set(plugin.after);
  const added = plugin.after.filter((p) => !beforeSet.has(p));
  const removed = plugin.before.filter((p) => !afterSet.has(p));
  const changed = added.length > 0 || removed.length > 0;
  return (
    <>
      <div>
        plugin manifests: {plugin.before.length} → {plugin.after.length}
        {changed ? ' (changed)' : ''}
      </div>
      {added.map((p, i) => (
        <div key={`added-${i}`} className="text-text-primary break-all">
          + {p}
        </div>
      ))}
      {removed.map((p, i) => (
        <div key={`removed-${i}`} className="text-text-tertiary break-all">
          − {p}
        </div>
      ))}
      <div>
        templates: {plugin.sessionTemplates ?? '?'} · servers: {plugin.mcpServers ?? '?'} ·
        characters: {plugin.characters ?? '?'} · routes: {plugin.commandRoutes ?? '?'}
      </div>
    </>
  );
}

/**
 * Global app-settings modal. Desktop: centered card covering ~75% of the
 * viewport. Mobile: full-screen, edge-to-edge and scrollable. Reads/writes
 * appSettingsStore directly so changes take effect immediately.
 *
 * Rendered through a portal to <body> — the sidebar's mobile container uses
 * `transform`, which would otherwise become the containing block for
 * `position: fixed` descendants and clamp the overlay to the sidebar width.
 */
export function AppSettingsModal({ open, onClose }: AppSettingsModalProps) {
  const currentSession = useCurrentSession();
  const {
    defaultGroupBy,
    showGroupBy,
    showChatViewSwitcher,
    showSidebarCollapseHandle,
    defaultNewSessionToCurrentWorkspace,
    showMetaAgent,
    showTaskAgent,
    showQQ,
    showCodexTerminalInput,
    reportWorkerKillErrors,
    autoForceSend,
    behavior,
    mergeConsecutiveNonBodyBlocks,
    keepScrollOnSessionSwitch,
    showMessageNavigationRail,
    showHistorySearch,
    chatViewStyle,
    notifications,
    setDefaultGroupBy,
    setShowGroupBy,
    setShowChatViewSwitcher,
    setShowSidebarCollapseHandle,
    setDefaultNewSessionToCurrentWorkspace,
    setShowMetaAgent,
    setShowTaskAgent,
    setShowQQ,
    setShowCodexTerminalInput,
    setMergeConsecutiveNonBodyBlocks,
    setKeepScrollOnSessionSwitch,
    setShowMessageNavigationRail,
    setShowHistorySearch,
    setChatViewStyle,
    setCodexWarningToast,
    setLockerDesktop,
    setConfirmCrossWorkspaceManagement,
    setConfirmAgentSystemQueueEdit,
    saveReportWorkerKillErrors,
    saveAutoForceSend,
    saveBehavior,
    resetSettings,
    setViewEntryOrder,
  } = useAppSettingsStore();
  const viewEntries = useViewEntries();
  const [dragEntry, setDragEntry] = useState<string | null>(null);
  const [dropEntry, setDropEntry] = useState<{ id: string; zone: 'before' | 'after' } | null>(null);
  const orderedEntries = viewEntries;
  const moveEntry = (id: string, delta: number) => {
    const ids = orderedEntries.map((entry) => entry.id);
    const index = ids.indexOf(id); const target = index + delta;
    if (index < 0 || target < 0 || target >= ids.length) return;
    const current = ids[index]!;
    ids[index] = ids[target]!;
    ids[target] = current;
    setViewEntryOrder(ids);
  };
  const dropOrder = (targetId: string, zone: 'before' | 'after') => {
    if (!dragEntry || dragEntry === targetId) return;
    const ids = reorderViewEntryIds(orderedEntries.map((entry) => entry.id), dragEntry, targetId, zone);
    setViewEntryOrder(ids); setDragEntry(null); setDropEntry(null);
  };

  const [activeTab, setActiveTab] = useState<SettingsTab>('lifecycle');
  const [behaviorAnchor, setBehaviorAnchor] = useState<BehaviorAnchor | null>(null);
  // Search owns its own tab panel, just like every settings category.
  const [settingsQuery, setSettingsQuery] = useState('');
  const [settingsJump, setSettingsJump] = useState<{ group: string; nonce: number } | null>(null);
  const settingsJumpNonce = useRef(0);
  const tabPanelRef = useRef<HTMLDivElement>(null);
  const tabListRef = useRef<HTMLDivElement>(null);
  const behaviorSessionRef = useRef<HTMLElement>(null);

  // Reopening the modal always starts at Lifecycle; the two Lifecycle policy
  // shortcuts below switch to Behavior only for that interaction.
  useEffect(() => {
    if (!open) return;
    setActiveTab('lifecycle');
    setBehaviorAnchor(null);
    setSettingsQuery('');
    setSettingsJump(null);
  }, [open]);

  const openBehaviorSessionPolicy = (anchor: BehaviorAnchor) => {
    setBehaviorAnchor(anchor);
    setActiveTab('behavior');
  };

  useEffect(() => {
    const tabList = tabListRef.current;
    const activeTabElement = document.getElementById(`app-settings-tab-${activeTab}`);
    if (!tabList || !activeTabElement) return;

    const listRect = tabList.getBoundingClientRect();
    const tabRect = activeTabElement.getBoundingClientRect();
    if (tabRect.left < listRect.left) {
      tabList.scrollLeft -= listRect.left - tabRect.left;
    } else if (tabRect.right > listRect.right) {
      tabList.scrollLeft += tabRect.right - listRect.right;
    }
  }, [activeTab]);

  // Ordinary mouse wheels scroll the tab row horizontally. The listener is
  // local to this row and non-passive so it can prevent page scrolling only
  // while the row still has room in the wheel direction; horizontal trackpads,
  // touch gestures, zoom, keyboard, and the panel's vertical scroll are left
  // to their native behavior.
  useEffect(() => {
    if (!open) return;
    const tabList = tabListRef.current;
    if (!tabList) return;
    const onWheel = (event: WheelEvent) => {
      if (event.defaultPrevented || !event.cancelable) return;
      if (event.ctrlKey || event.metaKey) return;
      if (event.deltaY === 0 || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
      const maxScrollLeft = tabList.scrollWidth - tabList.clientWidth;
      if (maxScrollLeft <= 0) return;
      const movingRight = event.deltaY > 0;
      if (movingRight ? tabList.scrollLeft >= maxScrollLeft - 1 : tabList.scrollLeft <= 0) return;
      const delta = event.deltaMode === WheelEvent.DOM_DELTA_LINE
        ? event.deltaY * 16
        : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
          ? event.deltaY * tabList.clientWidth
          : event.deltaY;
      event.preventDefault();
      tabList.scrollLeft = Math.max(0, Math.min(maxScrollLeft, tabList.scrollLeft + delta));
    };
    tabList.addEventListener('wheel', onWheel, { passive: false });
    return () => tabList.removeEventListener('wheel', onWheel);
  }, [open]);

  const [reloadScope, setReloadScope] = useState<ReloadScope | null>(null);
  // Keep each reload outcome with the page and controls that own it.
  const [reloadSection, setReloadSection] = useState<ReloadScope | null>(null);
  const [reloadResult, setReloadResult] = useState<ApiConfigReloadResponse | null>(null);
  const [reloadError, setReloadError] = useState<string | null>(null);

  const [codexModels, setCodexModels] = useState<ApiModelsResponse | null>(null);
  const [codexModelsLoading, setCodexModelsLoading] = useState(false);
  const [codexRefreshBusy, setCodexRefreshBusy] = useState(false);
  const [codexRefreshResult, setCodexRefreshResult] = useState<{
    before: string[];
    after: string[];
  } | null>(null);
  const [codexRefreshError, setCodexRefreshError] = useState<string | null>(null);
  const [dataCatalog, setDataCatalog] = useState<ApiDataCatalogResponse | null>(null);
  const [dataCatalogLoading, setDataCatalogLoading] = useState(false);
  const [dataCatalogError, setDataCatalogError] = useState<string | null>(null);
  const [dataRetention, setDataRetention] = useState<ApiDataRetentionResponse | null>(null);
  const [dataRetentionDraft, setDataRetentionDraft] = useState<ApiDataRetentionResponse['policies'] | null>(null);
  const [dataRetentionLoading, setDataRetentionLoading] = useState(false);
  const [dataRetentionError, setDataRetentionError] = useState<string | null>(null);
  const [dataRetentionSaving, setDataRetentionSaving] = useState(false);
  const [dataRetentionSaveError, setDataRetentionSaveError] = useState<string | null>(null);

  // Behavior → user-kill error reports. Persisted through the global ui
  // settings; a failed PUT rejects and leaves the store on the last saved
  // value, which the switch then honestly keeps showing.
  const [killReportSaving, setKillReportSaving] = useState(false);
  const [killReportError, setKillReportError] = useState<string | null>(null);

  // Locker desktop notifications: the switch stores a preference, the browser
  // owns the permission. Re-read it on every open, because the user can change
  // it in the browser's site settings while Pan is running.
  const [lockerPermission, setLockerPermission] = useState<LockerNotificationPermission>(
    lockerNotificationPermission,
  );
  useEffect(() => {
    if (open) setLockerPermission(lockerNotificationPermission());
  }, [open]);

  const toggleLockerDesktopNotify = async (next: boolean) => {
    setLockerDesktop(next);
    if (!next) return;
    // Permission must be requested inside the switch's user gesture. A denied
    // answer keeps the stored preference: allowing the site later starts the
    // alerts without another visit to this panel.
    setLockerPermission(await requestLockerNotificationPermission());
  };

  const toggleReportWorkerKillErrors = useCallback(async (value: boolean) => {
    if (killReportSaving) return;
    setKillReportSaving(true);
    setKillReportError(null);
    try {
      await saveReportWorkerKillErrors(value);
    } catch (error) {
      setKillReportError(error instanceof Error ? error.message : String(error));
    } finally {
      setKillReportSaving(false);
    }
  }, [killReportSaving, saveReportWorkerKillErrors]);

  // Behavior → message auto force send. The store only changes after the
  // server confirms the write, so a failed save keeps the previous switch
  // position and shows an inline error instead of pretending success.
  const [autoForceSaving, setAutoForceSaving] = useState<keyof AutoForceSendSettings | null>(null);
  const [autoForceError, setAutoForceError] = useState<string | null>(null);

  const toggleAutoForceSend = useCallback(async (
    key: keyof AutoForceSendSettings,
    value: boolean,
  ) => {
    if (autoForceSaving) return;
    setAutoForceSaving(key);
    setAutoForceError(null);
    try {
      await saveAutoForceSend({ ...autoForceSend, [key]: value });
    } catch (error) {
      setAutoForceError(error instanceof Error ? error.message : String(error));
    } finally {
      setAutoForceSaving(null);
    }
  }, [autoForceSend, autoForceSaving, saveAutoForceSend]);
  const [behaviorSaving, setBehaviorSaving] = useState(false);
  const toggleIllegalAutoLock = useCallback(async (value: boolean) => {
    if (behaviorSaving) return;
    setBehaviorSaving(true);
    try { await saveBehavior({ autoLockIllegalQueue: value }); }
    catch (error) { useUIStore.getState().showToast(error instanceof Error ? error.message : 'Behavior save failed', 'error'); }
    finally { setBehaviorSaving(false); }
  }, [behaviorSaving, saveBehavior]);

  // Worker config edit dialog — opened from the "Edit worker config" row.
  // Prefills current values (reloadConfig('worker').before — idempotent),
  // saves via PUT /api/settings/worker (persist + hot-apply), and reuses
  // the config-reload result block to show the returned before→after.
  const [workerEditOpen, setWorkerEditOpen] = useState(false);
  const [workerValues, setWorkerValues] = useState<Record<string, string>>({
    timeout_sec: '',
    task_timeout_sec: '',
    idle_sec: '',
  });
  const [workerLoading, setWorkerLoading] = useState(false);
  const [workerSaving, setWorkerSaving] = useState(false);
  const [workerEditError, setWorkerEditError] = useState<string | null>(null);

  // Remote tunnel state — fetched when the modal opens. The whole
  // "Remote / Tunnel" section only renders when config.json has a remote
  // section AND remote.enabled is true (backend /api/remote/status).
  const [remoteStatus, setRemoteStatus] = useState<ApiRemoteStatusResponse | null>(null);
  const [remoteBusy, setRemoteBusy] = useState(false);
  const [mainRestartStatus, setMainRestartStatus] = useState<ApiMainRestartStatusResponse | null>(
    null,
  );
  // Restart/exit need a supervisor that can stop and respawn this process.
  // The platform probe states whether the server implements that at all; an
  // unanswered probe leaves the existing status-driven behavior untouched.
  const serviceLifecycle = useCapability('service.lifecycle');
  const platform = usePlatformStore((state) => state.platform);
  const lifecycleUnavailableLabel = `Not available on this platform (${platformLabel(platform)})`;
  const [mainRestartState, setMainRestartState] = useState<MainRestartState>('idle');
  const [mainRestartHealthCheckActive, setMainRestartHealthCheckActive] = useState(false);
  const [mainRestartError, setMainRestartError] = useState<string | null>(null);
  const [mainExitStatus, setMainExitStatus] = useState<ApiMainExitStatusResponse | null>(null);
  const [mainExitState, setMainExitState] = useState<MainExitState>('idle');
  const [mainExitError, setMainExitError] = useState<string | null>(null);
  const [mainLifecycleMarkRunningOffline, setMainLifecycleMarkRunningOffline] =
    useState<boolean | null>(null);
  const [mainLifecycleStatusLoading, setMainLifecycleStatusLoading] = useState(false);
  const [mainLifecycleStatusError, setMainLifecycleStatusError] = useState<string | null>(null);
  const [sessionLifecycle, setSessionLifecycle] = useState(DEFAULT_SESSION_LIFECYCLE);
  const [sessionLifecycleLoaded, setSessionLifecycleLoaded] = useState(false);
  const [sessionLifecycleLoading, setSessionLifecycleLoading] = useState(false);
  const [sessionLifecycleSaving, setSessionLifecycleSaving] = useState(false);
  const [sessionLifecycleError, setSessionLifecycleError] = useState<string | null>(null);
  const [sessionLifecycleReloadSeq, setSessionLifecycleReloadSeq] = useState(0);

  // Settings search covers every group the tabs render. The availability gates
  // mirror the conditions the panels themselves use, so a hit never points at a
  // control the current permission or config keeps hidden.
  const authorizationLoggedIn = useAutomationAuth((state) =>
    Boolean(state.token || state.authenticated),
  );
  const settingsSearchActive = settingsQuery.trim().length > 0;
  const settingsSearchResults = useMemo(
    () =>
      searchSettings(SETTINGS_SEARCH_ENTRIES, settingsQuery, {
        remoteTunnel: Boolean(remoteStatus?.available && remoteStatus.enabled),
        authorizationLoggedIn,
      }),
    [settingsQuery, remoteStatus, authorizationLoggedIn],
  );

  const openSettingsSearchHit = useCallback((entry: SettingsSearchEntry) => {
    settingsJumpNonce.current += 1;
    setSettingsQuery('');
    setActiveTab(entry.tab);
    setSettingsJump({ group: entry.group, nonce: settingsJumpNonce.current });
  }, []);

  // Choosing a tab by hand leaves the search results, so the tab shows its own panel.
  const activateSettingsTab = useCallback((tab: SettingsTab) => {
    setSettingsQuery('');
    setActiveTab(tab);
  }, []);

  // Scroll the hit group into view once its tab is on screen, then flash it so
  // the control is easy to find in an otherwise unchanged panel.
  useEffect(() => {
    if (!settingsJump) return;
    const panel = tabPanelRef.current;
    if (!panel) return;
    const heading = findSettingsGroupHeading(panel, settingsJump.group);
    const target = heading ?? panel;
    const disclosure = heading?.closest('details') ?? heading?.parentElement?.querySelector('details');
    if (disclosure instanceof HTMLDetailsElement) disclosure.open = true;
    if (typeof target.scrollIntoView === 'function') target.scrollIntoView({ block: 'center' });
    panel.focus({ preventScroll: true });
    if (!heading) return;
    const ring = ['ring-2', 'ring-accent/40', 'rounded-md'];
    heading.classList.add(...ring);
    const timer = window.setTimeout(() => heading.classList.remove(...ring), 1600);
    return () => {
      window.clearTimeout(timer);
      heading.classList.remove(...ring);
    };
  }, [settingsJump]);

  useEffect(() => {
    if (!open || activeTab !== 'behavior' || behaviorAnchor === null) return;
    const selectId =
      behaviorAnchor === 'exit-strategy' ? 'session-exit-strategy' : 'session-startup-preference';
    const control = document.getElementById(selectId);
    if (control) {
      control.scrollIntoView?.({ block: 'center' });
      control.focus({ preventScroll: true });
      setBehaviorAnchor(null);
      return;
    }
    // Preferences load asynchronously. Once loading settles without the
    // control (load error), land keyboard users on the section and its Retry.
    if (sessionLifecycleLoaded || sessionLifecycleError) {
      behaviorSessionRef.current?.scrollIntoView?.({ block: 'center' });
      behaviorSessionRef.current?.focus({ preventScroll: true });
      setBehaviorAnchor(null);
    }
  }, [open, activeTab, behaviorAnchor, sessionLifecycleLoaded, sessionLifecycleError]);

  const recoveryAbortRef = useRef<AbortController | null>(null);
  const recoveryCancelledRef = useRef(false);
  const mainLifecycleGenerationRef = useRef(0);
  const mainLifecycleActionInFlightRef = useRef(false);
  const modalOpenRef = useRef(open);
  modalOpenRef.current = open;
  const showToast = useUIStore((s) => s.showToast);

  const refreshMainLifecycleStatus = useCallback(async (
    requestedGeneration?: number,
    preserveActionError?: { operation: 'restart' | 'exit'; message: string },
  ) => {
    const generation = requestedGeneration ?? ++mainLifecycleGenerationRef.current;
    setMainLifecycleStatusLoading(true);
    setMainLifecycleStatusError(null);
    try {
      const [restartStatus, exitStatus] = await Promise.all([
        fetchMainRestartStatus(),
        fetchMainExitStatus(),
      ]);
      if (mainLifecycleGenerationRef.current !== generation) return;
      setMainRestartStatus(restartStatus);
      setMainExitStatus(exitStatus);
      const restartPending = restartStatus.pending && restartStatus.operation !== 'exit';
      const restartFailed = restartStatus.phase === 'failed' ||
        restartStatus.phase === 'timed_out';
      const exitFailed = exitStatus.phase === 'failed' || exitStatus.phase === 'timed_out';
      const restartErrorMessage = restartStatus.error ||
        (preserveActionError?.operation === 'restart' ? preserveActionError.message : null) ||
        (restartFailed
          ? restartStatus.phase === 'timed_out'
            ? 'Pan restart supervisor timed out.'
            : 'Pan restart failed in the supervisor.'
          : null);
      const exitErrorMessage = exitStatus.error ||
        (preserveActionError?.operation === 'exit' ? preserveActionError.message : null) ||
        (exitFailed ? 'Pan Exit failed in the lifecycle supervisor.' : null);
      setMainRestartState(restartPending
        ? 'restarting'
        : restartStatus.phase === 'timed_out'
          ? 'timeout'
          : restartFailed || preserveActionError?.operation === 'restart'
            ? 'error'
            : 'idle');
      setMainRestartError(restartPending
        ? null
        : restartErrorMessage);
      setMainExitState(exitStatus.pending
        ? 'exiting'
        : exitFailed || preserveActionError?.operation === 'exit'
          ? 'error'
          : 'idle');
      setMainExitError(exitStatus.pending
        ? null
        : exitErrorMessage);
      setMainLifecycleMarkRunningOffline(null);
    } catch (error) {
      if (mainLifecycleGenerationRef.current !== generation) return;
      const reason = error instanceof Error ? error.message : String(error);
      setMainRestartStatus({
        available: false,
        pending: false,
        platform: 'unknown',
        reason,
      });
      setMainExitStatus({
        available: false,
        pending: false,
        platform: 'unknown',
        stage: 'error',
        reason,
      });
      setMainRestartState('idle');
      setMainRestartHealthCheckActive(false);
      setMainExitState('idle');
      setMainLifecycleStatusError(
        'Could not refresh Pan lifecycle status: ' + reason +
          '. Refresh status before scheduling Restart or Exit.',
      );
    } finally {
      if (mainLifecycleGenerationRef.current === generation) {
        setMainLifecycleStatusLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    fetchRemoteStatus()
      .then((s) => {
        if (!cancelled) setRemoteStatus(s);
      })
      .catch(() => {
        /* modal still usable without the remote section */
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setSessionLifecycleLoading(true);
    setSessionLifecycleLoaded(false);
    setSessionLifecycleError(null);
    fetchSessionLifecyclePreferences()
      .then((preferences) => {
        if (cancelled) return;
        setSessionLifecycle(normalizeSessionLifecyclePreferences(preferences));
        setSessionLifecycleLoaded(true);
      })
      .catch((error) => {
        if (!cancelled) {
          setSessionLifecycleError(error instanceof Error ? error.message : String(error));
        }
      })
      .finally(() => {
        if (!cancelled) setSessionLifecycleLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, sessionLifecycleReloadSeq]);

  useEffect(() => {
    const generation = ++mainLifecycleGenerationRef.current;
    recoveryCancelledRef.current = true;
    recoveryAbortRef.current?.abort();
    recoveryAbortRef.current = null;
    if (open) {
      setMainRestartStatus(null);
      setMainRestartState('idle');
      setMainRestartHealthCheckActive(false);
      setMainRestartError(null);
      setMainExitStatus(null);
      setMainExitState('idle');
      setMainExitError(null);
      setMainLifecycleMarkRunningOffline(null);
      setMainLifecycleStatusError(null);
      void refreshMainLifecycleStatus(generation);
    }
    return () => {
      if (mainLifecycleGenerationRef.current === generation) {
        mainLifecycleGenerationRef.current += 1;
      }
      recoveryCancelledRef.current = true;
      recoveryAbortRef.current?.abort();
      recoveryAbortRef.current = null;
    };
  }, [open, refreshMainLifecycleStatus]);

  useEffect(() => {
    if (!open || activeTab !== 'adapters') return;
    let cancelled = false;
    setCodexModelsLoading(true);
    fetchCodexModels()
      .then((models) => {
        if (!cancelled) setCodexModels(models);
      })
      .catch((e) => {
        if (!cancelled) setCodexRefreshError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!cancelled) setCodexModelsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, activeTab]);

  useEffect(() => {
    if (!open || activeTab !== 'data') return;
    let cancelled = false;
    setDataCatalogLoading(true);
    setDataCatalogError(null);
    fetchDataCatalog()
      .then((catalog) => {
        if (!cancelled) setDataCatalog(catalog);
      })
      .catch((e) => {
        if (!cancelled) {
          setDataCatalogError(e instanceof Error ? e.message : String(e));
        }
      })
      .finally(() => {
        if (!cancelled) setDataCatalogLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, activeTab]);

  useEffect(() => {
    if (!open) {
      setDataRetention(null);
      setDataRetentionDraft(null);
      setDataRetentionError(null);
      setDataRetentionSaveError(null);
      setDataRetentionLoading(false);
      return;
    }
    if (activeTab !== 'data' || dataRetention !== null) return;
    let cancelled = false;
    setDataRetentionLoading(true);
    setDataRetentionError(null);
    fetchDataRetention()
      .then((settings) => {
        if (cancelled) return;
        setDataRetention(settings);
        setDataRetentionDraft(settings.policies);
      })
      .catch((e) => {
        if (!cancelled) setDataRetentionError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!cancelled) setDataRetentionLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, activeTab, dataRetention]);

  const dataRetentionDirty = Boolean(
    dataRetention && dataRetentionDraft
    && JSON.stringify(dataRetention.policies) !== JSON.stringify(dataRetentionDraft),
  );

  const updateDataRetentionDraft = (
    id: DataRetentionPolicyId,
    field: 'enabled' | 'days',
    value: boolean | number | null,
  ) => {
    setDataRetentionDraft((current) => current && ({
      ...current,
      [id]: { ...current[id], [field]: value },
    }));
  };

  const saveDataRetentionDraft = async () => {
    if (!dataRetentionDraft) return;
    setDataRetentionSaving(true);
    setDataRetentionSaveError(null);
    try {
      const result = await updateDataRetention({ policies: dataRetentionDraft });
      setDataRetention(result);
      setDataRetentionDraft(result.policies);
    } catch (e) {
      setDataRetentionSaveError(e instanceof Error ? e.message : String(e));
    } finally {
      setDataRetentionSaving(false);
    }
  };

  const saveSessionLifecycle = async (patch: Partial<ApiSessionLifecyclePreferences>) => {
    if (!sessionLifecycleLoaded || sessionLifecycleSaving) return;
    setSessionLifecycleSaving(true);
    setSessionLifecycleError(null);
    try {
      const saved = await updateSessionLifecyclePreferences({ ...sessionLifecycle, ...patch });
      setSessionLifecycle(normalizeSessionLifecyclePreferences(saved));
    } catch (error) {
      setSessionLifecycleError(error instanceof Error ? error.message : String(error));
    } finally {
      setSessionLifecycleSaving(false);
    }
  };

  const handleCodexRefresh = async () => {
    setCodexRefreshBusy(true);
    setCodexRefreshResult(null);
    setCodexRefreshError(null);
    try {
      const result = await refreshCodexOfficialModels();
      setCodexRefreshResult({ before: result.before, after: result.after });
      setCodexModels({ models: result.after, default: codexModels?.default ?? '' });
    } catch (e) {
      setCodexRefreshError(e instanceof Error ? e.message : String(e));
    } finally {
      setCodexRefreshBusy(false);
    }
  };

  const cancelMainRestartCheck = () => {
    if (!mainRestartHealthCheckActive) return;
    recoveryCancelledRef.current = true;
    recoveryAbortRef.current?.abort();
    recoveryAbortRef.current = null;
    setMainRestartState('cancelled');
    setMainRestartError(null);
  };

  const waitForMainRestartRecovery = async (generation: number) => {
    const controller = new AbortController();
    recoveryAbortRef.current = controller;
    setMainRestartHealthCheckActive(true);
    const isCurrent = () =>
      mainLifecycleGenerationRef.current === generation && modalOpenRef.current;
    const wait = (milliseconds: number) =>
      new Promise<void>((resolve, reject) => {
        const timer = window.setTimeout(resolve, milliseconds);
        const abort = () => {
          window.clearTimeout(timer);
          reject(new DOMException('Health check cancelled', 'AbortError'));
        };
        controller.signal.addEventListener('abort', abort, { once: true });
      });

    try {
      // Avoid treating the still-running old process as the recovered one.
      await wait(1000);
      for (let attempt = 0; attempt < 20; attempt += 1) {
        if (controller.signal.aborted || !isCurrent())
          throw new DOMException('Health check cancelled', 'AbortError');
        const probe = new AbortController();
        const forwardAbort = () => probe.abort();
        controller.signal.addEventListener('abort', forwardAbort, { once: true });
        const timeout = window.setTimeout(() => probe.abort(), 1000);
        let healthy = false;
        try {
          await fetchHealth(probe.signal);
          healthy = true;
        } catch {
          // The expected connection refusal during stop/start is retried.
        } finally {
          window.clearTimeout(timeout);
        }
        if (healthy && !controller.signal.aborted && isCurrent()) {
          let persisted: ApiMainRestartStatusResponse;
          try {
            persisted = await fetchMainRestartStatus();
          } catch (error) {
            if (isCurrent()) {
              const reason = error instanceof Error ? error.message : String(error);
              const message = 'Could not refresh Pan lifecycle status: ' + reason +
                '. Refresh status before scheduling Restart or Exit.';
              setMainLifecycleStatusError(
                message,
              );
              setMainRestartStatus({
                available: false, pending: false, platform: 'unknown', reason,
              });
              setMainExitStatus({
                available: false, pending: false, platform: 'unknown',
                stage: 'error', reason,
              });
              setMainRestartState('error');
              setMainRestartError(message);
              setMainExitState('idle');
            }
            return;
          }
          if (!isCurrent() || controller.signal.aborted) return;
          setMainRestartStatus(persisted);
          if (persisted.phase === 'failed' || persisted.phase === 'timed_out') {
            const message = persisted.error || 'Pan restart failed in the supervisor.';
            setMainRestartState(persisted.phase === 'timed_out' ? 'timeout' : 'error');
            setMainRestartError(message);
            showToast(message, 'error');
            return;
          }
          if (persisted.pending) {
            setMainRestartState('restarting');
            await wait(750);
            continue;
          }
          setMainRestartState('restored');
          setMainRestartError(null);
          showToast('Pan main service is back online', 'info');
          return;
        }
        await wait(750);
      }
      let persisted: ApiMainRestartStatusResponse | null;
      try {
        persisted = await fetchMainRestartStatus();
      } catch (error) {
        if (isCurrent()) {
          const reason = error instanceof Error ? error.message : String(error);
          const message = 'Could not refresh Pan lifecycle status: ' + reason +
            '. Refresh status before scheduling Restart or Exit.';
          setMainRestartStatus({
            available: false, pending: false, platform: 'unknown', reason,
          });
          setMainExitStatus({
            available: false, pending: false, platform: 'unknown', stage: 'error', reason,
          });
          setMainLifecycleStatusError(message);
          setMainRestartState('error');
          setMainRestartError(message);
          setMainExitState('idle');
        }
        return;
      }
      if (!isCurrent()) return;
      if (persisted) setMainRestartStatus(persisted);
      if (persisted?.phase === 'failed' || persisted?.phase === 'timed_out') {
        setMainRestartStatus(persisted);
        setMainRestartState(persisted.phase === 'timed_out' ? 'timeout' : 'error');
        setMainRestartError(persisted.error || 'Pan restart failed in the supervisor.');
        showToast(persisted.error || 'Pan restart failed', 'error');
      } else if (persisted?.pending) {
        setMainRestartState('restarting');
        setMainRestartError('Pan restart is still pending. Refresh lifecycle status to check again.');
      } else {
        setMainRestartState('timeout');
        setMainRestartError('Pan was restarted, but health check timed out after 16 seconds.');
        showToast('Pan restart health check timed out', 'error');
      }
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') return;
      if (isCurrent()) {
        setMainRestartState('error');
        setMainRestartError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (recoveryAbortRef.current === controller) recoveryAbortRef.current = null;
      if (isCurrent()) setMainRestartHealthCheckActive(false);
    }
  };

  const handleMainRestart = async () => {
    if (
      !serviceLifecycle ||
      mainLifecycleActionInFlightRef.current ||
      mainLifecycleStatusLoading ||
      mainLifecycleStatusError ||
      !mainRestartStatus?.available ||
      !mainExitStatus?.available ||
      mainRestartStatus.pending ||
      mainExitStatus.pending ||
      !sessionLifecycleLoaded ||
      sessionLifecycleSaving
    ) return;
    const options = mainLifecycleOptions(
      sessionLifecycle.exitStrategy,
      mainLifecycleMarkRunningOffline,
    );
    if (options === null) return;
    mainLifecycleActionInFlightRef.current = true;
    const generation = ++mainLifecycleGenerationRef.current;
    recoveryCancelledRef.current = false;
    setMainRestartState('restarting');
    setMainRestartError(null);
    setMainRestartStatus((previous) => (previous ? { ...previous, pending: true } : previous));
    try {
      await restartMainService(options);
      if (mainLifecycleGenerationRef.current !== generation || recoveryCancelledRef.current) return;
      showToast('Pan restart scheduled; waiting for service recovery', 'info');
      void waitForMainRestartRecovery(generation);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (mainLifecycleGenerationRef.current === generation) {
        setMainRestartState('error');
        setMainRestartError(message);
        await refreshMainLifecycleStatus(generation, { operation: 'restart', message });
      }
    } finally {
      mainLifecycleActionInFlightRef.current = false;
      if (mainLifecycleGenerationRef.current !== generation && modalOpenRef.current) {
        void refreshMainLifecycleStatus();
      }
    }
  };

  const handleMainExit = async () => {
    if (
      !serviceLifecycle ||
      mainLifecycleActionInFlightRef.current ||
      mainLifecycleStatusLoading ||
      mainLifecycleStatusError ||
      !mainRestartStatus?.available ||
      !mainExitStatus?.available ||
      mainRestartStatus.pending ||
      mainExitStatus.pending ||
      !sessionLifecycleLoaded ||
      sessionLifecycleSaving
    ) return;
    const options = mainLifecycleOptions(
      sessionLifecycle.exitStrategy,
      mainLifecycleMarkRunningOffline,
    );
    if (options === null) return;
    mainLifecycleActionInFlightRef.current = true;
    const generation = ++mainLifecycleGenerationRef.current;
    setMainExitState('exiting');
    setMainExitError(null);
    setMainExitStatus((previous) => (previous ? { ...previous, pending: true } : previous));
    try {
      await exitMainService(options);
      if (mainLifecycleGenerationRef.current !== generation) return;
      setMainExitState('exited');
      showToast('Pan exit scheduled; this service will stop', 'info');
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (mainLifecycleGenerationRef.current === generation) {
        setMainExitState('error');
        setMainExitError(message);
        await refreshMainLifecycleStatus(generation, { operation: 'exit', message });
      }
    } finally {
      mainLifecycleActionInFlightRef.current = false;
      if (mainLifecycleGenerationRef.current !== generation && modalOpenRef.current) {
        void refreshMainLifecycleStatus();
      }
    }
  };

  const handleRemoteRestart = async () => {
    setRemoteBusy(true);
    try {
      const r = await restartRemoteTunnel();
      const killed = r.killed?.length ?? 0;
      showToast(
        r.restarted
          ? `Tunnel restarted${killed ? ` (stopped ${killed} old process${killed > 1 ? 'es' : ''})` : ''}`
          : 'Tunnel stop/start issued, but process not detected yet',
        r.restarted ? 'info' : 'error',
      );
      const s = await fetchRemoteStatus();
      setRemoteStatus(s);
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Tunnel restart failed', 'error');
    } finally {
      setRemoteBusy(false);
    }
  };

  const handleReload = async (scope: ReloadScope) => {
    setReloadScope(scope);
    setReloadSection(scope);
    setReloadResult(null);
    setReloadError(null);
    try {
      const r = await reloadConfig(scope);
      setReloadResult(r);
      if (!r.reloaded) {
        setReloadError(r.errors?.join('; ') || 'Reload failed');
      }
    } catch (e) {
      setReloadError(e instanceof Error ? e.message : String(e));
    } finally {
      setReloadScope(null);
    }
  };

  const openWorkerEdit = async () => {
    setWorkerEditOpen(true);
    setWorkerEditError(null);
    setWorkerLoading(true);
    try {
      const r = await reloadConfig('worker');
      const b = r.worker?.before ?? {};
      setWorkerValues({
        timeout_sec: b.timeout_sec !== undefined ? String(b.timeout_sec) : '',
        task_timeout_sec: b.task_timeout_sec !== undefined ? String(b.task_timeout_sec) : '',
        idle_sec: b.idle_sec !== undefined ? String(b.idle_sec) : '',
      });
    } catch (e) {
      setWorkerEditError(e instanceof Error ? e.message : String(e));
    } finally {
      setWorkerLoading(false);
    }
  };

  const handleWorkerSave = async () => {
    // All three fields are required and must be positive finite numbers.
    const patch: Record<string, number> = {};
    for (const k of WORKER_KEYS) {
      const raw = (workerValues[k] ?? '').trim();
      const v = Number(raw);
      if (!raw || !Number.isFinite(v) || v <= 0) {
        setWorkerEditError(`${k} must be a positive number (seconds)`);
        return;
      }
      patch[k] = v;
    }
    setWorkerSaving(true);
    setWorkerEditError(null);
    try {
      const r = await updateWorkerSettings(patch);
      // Reuse the config-reload result block to render before→after.
      setReloadResult({ reloaded: true, worker: r });
      setReloadSection('worker');
      setReloadError(null);
      setWorkerEditOpen(false);
      showToast('Worker config saved and applied', 'info');
    } catch (e) {
      setWorkerEditError(e instanceof Error ? e.message : String(e));
    } finally {
      setWorkerSaving(false);
    }
  };

  // Close on Escape — the worker edit dialog (when open) takes priority
  // over closing the whole settings modal.
  useEffect(() => {
    if (!open) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (workerEditOpen) setWorkerEditOpen(false);
      else onClose();
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [open, onClose, workerEditOpen]);

  if (!open) return null;

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label="App Settings"
      className="app-settings-overlay fixed inset-0 z-50 flex items-center justify-center bg-black/50"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="app-settings-card flex flex-col w-full h-full bg-bg-primary overflow-hidden md:w-[75vw] md:h-[75vh] md:rounded-lg md:border md:border-border-default md:shadow-xl">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-border-default px-4 py-3 md:px-6 md:py-4 shrink-0">
          <div>
            <h2 className="text-sm font-semibold text-text-primary">App Settings</h2>
            <p className="mt-0.5 text-[11px] text-text-tertiary">
              Global preferences for the Pan app.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="text-text-tertiary hover:text-text-primary hover:bg-bg-tertiary p-1.5 rounded transition-colors shrink-0"
          >
            <X size={16} />
          </button>
        </div>

        <div className="shrink-0 min-w-0 border-b border-border-default px-4 md:px-6">
          <div
            ref={tabListRef}
            role="tablist"
            aria-label="App settings sections"
            className="flex min-w-0 overflow-x-auto overflow-y-hidden overscroll-x-contain touch-pan-x [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            onKeyDown={(event) => {
              const currentIndex = SETTINGS_TABS.indexOf(activeTab);
              const nextIndex =
                event.key === 'ArrowRight'
                  ? (currentIndex + 1) % SETTINGS_TABS.length
                  : event.key === 'ArrowLeft'
                    ? (currentIndex - 1 + SETTINGS_TABS.length) % SETTINGS_TABS.length
                    : event.key === 'Home'
                      ? 0
                      : event.key === 'End'
                        ? SETTINGS_TABS.length - 1
                        : null;
              if (nextIndex === null) return;
              event.preventDefault();
              const nextTab = SETTINGS_TABS[nextIndex]!;
              document.getElementById(`app-settings-tab-${nextTab}`)?.focus();
              activateSettingsTab(nextTab);
            }}
          >
            {SETTINGS_TABS.map((tab) => {
              const { label, Icon } = SETTINGS_TAB_META[tab];
              const selected = activeTab === tab;
              return (
                <button
                  key={tab}
                  type="button"
                  role="tab"
                  id={`app-settings-tab-${tab}`}
                  aria-controls="app-settings-tabpanel"
                  aria-selected={selected}
                  tabIndex={selected ? 0 : -1}
                  onClick={() => activateSettingsTab(tab)}
                  className={`inline-flex min-w-[70px] shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-2.5 text-xs transition-colors ${
                    selected
                      ? 'border-accent text-text-primary'
                      : 'border-transparent text-text-tertiary hover:text-text-primary'
                  }`}
                >
                  <Icon size={14} />
                  {label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Body */}
        <div
          ref={tabPanelRef}
          role="tabpanel"
          id="app-settings-tabpanel"
          aria-labelledby={`app-settings-tab-${activeTab}`}
          tabIndex={0}
          className="flex-1 overflow-y-auto px-4 py-4 md:px-6 md:py-5 space-y-6"
        >
          {activeTab === 'search' ? (
            <section className="mx-auto w-full max-w-2xl space-y-4" aria-label="Search settings panel">
              <div>
                <h3 className="text-sm font-semibold text-text-primary">Search settings</h3>
                <p className="mt-1 mb-3 text-xs text-text-tertiary">Find a setting across all categories.</p>
                <SettingsSearchField value={settingsQuery} onChange={setSettingsQuery} />
              </div>
              {settingsSearchActive ? <SettingsSearchResults
              query={settingsQuery}
              results={settingsSearchResults}
              onSelect={openSettingsSearchHit}
              /> : <p className="text-xs text-text-tertiary">Enter a setting name or keyword to get started.</p>}
            </section>
          ) : activeTab === 'authorization' ? (
            <AuthorizationSettings />
          ) : activeTab === 'adapters' ? (
            <>
            <section>
              <h3 className="text-xs font-semibold uppercase tracking-wide text-text-tertiary mb-2">
                Codex
              </h3>
              <div className="rounded-md border border-border-muted divide-y divide-border-muted bg-bg-primary">
                <SwitchRow
                  label="Show Codex terminal input popup"
                  hint="默认隐藏；Codex 子进程等待终端输入时显示输入框"
                  checked={showCodexTerminalInput}
                  onChange={setShowCodexTerminalInput}
                />
                <CodexNativePassthrough
                  sessionId={currentSession?.adapter === 'codex' && !currentSession.readonlySession ? currentSession.id : null}
                />
                <div className="px-3 py-2">
                  <div className="text-xs text-text-primary">Model whitelist</div>
                  <div className="mt-1 text-[10px] text-text-tertiary font-mono break-words">
                    {codexModelsLoading
                      ? 'Loading…'
                      : codexModels?.models.length
                        ? codexModels.models.join(', ')
                        : 'No models configured'}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={codexRefreshBusy}
                  onClick={handleCodexRefresh}
                  className="w-full flex items-center justify-between gap-3 px-3 py-2 text-left hover:bg-bg-hover transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <span className="min-w-0">
                    <span className="block text-xs text-text-primary">替换为官方模型目录</span>
                    <span className="block text-[10px] text-text-tertiary font-mono mt-0.5">
                      用 codex debug models 的可见模型覆盖 config.json 白名单
                    </span>
                  </span>
                  <span className="shrink-0 text-[11px] text-text-tertiary">
                    {codexRefreshBusy ? 'Refreshing…' : 'Replace'}
                  </span>
                </button>
              </div>
              {codexRefreshError && (
                <div className="mt-2 rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-[11px] text-danger">
                  {codexRefreshError}
                </div>
              )}
              {!codexRefreshError && codexRefreshResult && (
                <div className="mt-2 rounded-md border border-border-muted bg-bg-tertiary px-3 py-2 text-[11px] font-mono text-text-secondary space-y-0.5">
                  <div>before: {codexRefreshResult.before.join(', ') || '(empty)'}</div>
                  <div>after: {codexRefreshResult.after.join(', ') || '(empty)'}</div>
                </div>
              )}
            </section>
            <section>
              <h3 className="text-xs font-semibold uppercase tracking-wide text-text-tertiary mb-2">
                Adapter reload
              </h3>
              <div className="rounded-md border border-border-muted divide-y divide-border-muted bg-bg-primary">
                <ReloadRow
                  label="Reload adapters"
                  hint="Refresh adapter model lists from config.json"
                  busy={reloadScope === 'adapters'}
                  onClick={() => handleReload('adapters')}
                />
              </div>
              {reloadError && reloadSection === 'adapters' && (
                <div className="mt-2 rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-[11px] text-danger">
                  {reloadError}
                </div>
              )}
              {!reloadError && reloadResult && reloadSection === 'adapters' && (
                <div className="mt-2 rounded-md border border-border-muted bg-bg-tertiary px-3 py-2 text-[11px] font-mono text-text-secondary space-y-0.5">
                  {reloadResult.adapters?.map((adapter) => (
                    <div key={adapter.name}>
                      {adapter.name}: {adapter.modelsBefore ?? '?'} → {adapter.modelsAfter ?? '?'} models
                    </div>
                  ))}
                </div>
              )}
              <p className="mt-1.5 text-[11px] text-text-tertiary leading-relaxed">
                Applies adapter configuration changes without restarting the server.
              </p>
            </section>
            </>
          ) : activeTab === 'notifications' ? (
            <section>
              <CompletionBridgeDefaultsPanel />
              <SourceNotificationPanel source="lockerUnread" />
              <SourceNotificationPanel source="newError" />
              <UnreadRecordingPanel />
              <div className="mb-5" data-testid="locker-desktop-notify-section">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-text-tertiary mb-2">
                  Locker
                </h3>
                <div className="rounded-md border border-border-muted divide-y divide-border-muted bg-bg-primary">
                  <SwitchRow
                    label="Locker new messages"
                    hint={
                      lockerPermission === 'unsupported'
                        ? 'This browser does not support system notifications.'
                        : 'System notification only while this page is in the background.'
                    }
                    checked={notifications.lockerDesktop}
                    disabled={lockerPermission === 'unsupported'}
                    onChange={(v) => void toggleLockerDesktopNotify(v)}
                  />
                </div>
                <p className="mt-1.5 text-[11px] text-text-tertiary leading-relaxed">
                  Off by default. Reuses the 30-second Locker unread poll: one notification per
                  increase while Pan is in the background, never on first load and never when
                  messages are read. Clicking the notification opens Locker.
                </p>
                {notifications.lockerDesktop && lockerPermission === 'denied' && (
                  <div
                    role="alert"
                    data-testid="locker-notification-denied"
                    className="mt-2 rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-[11px] text-danger"
                  >
                    Browser notification permission is denied for this site. Locker alerts stay
                    silent until notifications are allowed in the browser's site settings; the
                    switch keeps your preference.
                  </div>
                )}
              </div>
              <h3 className="text-xs font-semibold uppercase tracking-wide text-text-tertiary mb-2">
                CLI adapter warnings
              </h3>
              <div className="rounded-md border border-border-muted divide-y divide-border-muted bg-bg-primary">
                <SwitchRow
                  label="Codex warnings via Toast"
                  hint="Native Codex error, MCP startup failure, and model reroute warnings"
                  checked={notifications.codexWarningToast}
                  onChange={setCodexWarningToast}
                />
                <div className="w-full flex items-center justify-between gap-3 px-3 py-2 text-left opacity-60">
                  <span className="min-w-0">
                    <span className="block text-xs text-text-primary">CBC warnings via Toast</span>
                    <span className="block text-[10px] text-text-tertiary font-mono mt-0.5">
                      Native CBC warning events are not available yet
                    </span>
                  </span>
                  <span className="shrink-0 text-[11px] text-text-tertiary">Not available</span>
                </div>
              </div>
              <p className="mt-1.5 text-[11px] text-text-tertiary leading-relaxed">
                These settings control warning Toasts, completion delivery defaults, and unread
                recording. Confirmation prompts live on Behavior.
              </p>
            </section>
          ) : activeTab === 'appearance' ? (
            <>
              <section>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-text-tertiary mb-2">Panel order</h3>
                <div data-testid="panel-order-list" className="rounded-md border border-border-muted bg-bg-primary divide-y divide-border-muted">
                  {orderedEntries.map((entry, index) => <div key={entry.id}
                    className={`relative flex items-center gap-2 px-3 py-2 text-xs ${dropEntry?.id === entry.id ? (dropEntry.zone === 'before' ? 'border-t-2' : 'border-b-2') + ' border-accent' : ''}`}
                    draggable onDragStart={() => setDragEntry(entry.id)}
                    onDragOver={(event) => { event.preventDefault(); const rect = event.currentTarget.getBoundingClientRect(); const zone = resolveDropZone(rect.top, rect.height, event.clientY); setDropEntry(zone === 'center' ? null : { id: entry.id, zone }); }}
                    onDragEnd={() => { setDragEntry(null); setDropEntry(null); }}
                    onDrop={(event) => { event.preventDefault(); if (dropEntry?.id === entry.id) dropOrder(entry.id, dropEntry.zone); }}>
                    <entry.icon size={14} className="shrink-0 text-text-tertiary" /><span className="min-w-0 flex-1 truncate">{entry.label}</span>
                    <button type="button" aria-label={`Move ${entry.label} up`} disabled={index === 0} onClick={() => moveEntry(entry.id, -1)} className="px-1 disabled:opacity-30">↑</button>
                    <button type="button" aria-label={`Move ${entry.label} down`} disabled={index === orderedEntries.length - 1} onClick={() => moveEntry(entry.id, 1)} className="px-1 disabled:opacity-30">↓</button>
                  </div>)}
                </div>
                <p className="mt-1.5 text-[11px] text-text-tertiary">Drag an entry to the insertion line, or use the move buttons. This order also controls navigation pages, the collapsed rail, and panel shortcut display.</p>
              </section>
              <section>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-text-tertiary mb-2">
                  Chat view
                </h3>
                <div className="rounded-md border border-border-muted divide-y divide-border-muted bg-bg-primary">
                  <ChatViewSelect value={chatViewStyle} onChange={setChatViewStyle} />
                  <SwitchRow
                    label="Show chat view switcher"
                    hint="The TUI / Bubble / Raw selector in the Chat top bar. Terminal TUI / Upgrades stays available."
                    checked={showChatViewSwitcher}
                    onChange={setShowChatViewSwitcher}
                  />
                </div>
                <p className="mt-1.5 text-[11px] text-text-tertiary leading-relaxed">
                  On by default. Hiding the switcher only removes that control; viewing the chat,
                  Terminal TUI / Upgrades, and every navigation route stay available.
                </p>
              </section>
              <section>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-text-tertiary mb-2">
                  Sidebar
                </h3>
                <div className="rounded-md border border-border-muted divide-y divide-border-muted bg-bg-primary">
                  <SwitchRow
                    label="Show sidebar collapse handle"
                    hint="Floating handle on the desktop sidebar edge; the header and collapsed-rail buttons stay available."
                    checked={showSidebarCollapseHandle}
                    onChange={setShowSidebarCollapseHandle}
                  />
                </div>
              </section>
              <section>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-text-tertiary mb-2">
                  Session list
                </h3>
                <div className="rounded-md border border-border-muted divide-y divide-border-muted bg-bg-primary">
                  <SwitchRow
                    label="Show Group by"
                    hint="When hidden, the Session list always uses Manager grouping."
                    checked={showGroupBy}
                    onChange={setShowGroupBy}
                  />
                  <div className="px-3 py-2">
                    <label
                      htmlFor="app-settings-default-group-by"
                      className="block text-xs text-text-secondary mb-1"
                    >
                      Default group by
                    </label>
                    <select
                      id="app-settings-default-group-by"
                      value={defaultGroupBy}
                      onChange={(e) => setDefaultGroupBy(e.target.value as GroupMode)}
                      className="w-full rounded border border-border-default bg-bg-tertiary px-2 py-1.5 text-xs text-text-primary outline-none focus:border-accent"
                    >
                      {GROUP_OPTIONS.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                    <p className="mt-1.5 text-[11px] text-text-tertiary leading-relaxed">
                      Applies to the session list as the default grouping. You can still cycle
                      grouping per view with the group button.
                    </p>
                  </div>
                </div>
              </section>
              <section>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-text-tertiary mb-2">
                  Message visibility
                </h3>
                <div className="rounded-md border border-border-muted divide-y divide-border-muted bg-bg-primary">
                  <SwitchRow
                    label="Show meta-agent info"
                    hint="////by agent"
                    checked={showMetaAgent}
                    onChange={setShowMetaAgent}
                  />
                  <SwitchRow
                    label="Show task-agent info"
                    hint="@@@@by agent"
                    checked={showTaskAgent}
                    onChange={setShowTaskAgent}
                  />
                  <SwitchRow
                    label="Show QQ messages"
                    hint="@@@@by qq"
                    checked={showQQ}
                    onChange={setShowQQ}
                  />
                </div>
              </section>
              <section>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-text-tertiary mb-2">
                  Message grouping
                </h3>
                <div className="rounded-md border border-border-muted divide-y divide-border-muted bg-bg-primary">
                  <SwitchRow
                    label="Group consecutive tool and thinking blocks"
                    hint="One collapsible parent per adjacent run; disabled by default."
                    checked={mergeConsecutiveNonBodyBlocks}
                    onChange={setMergeConsecutiveNonBodyBlocks}
                  />
                </div>
              </section>
              <section>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-text-tertiary mb-2">
                  Scroll position
                </h3>
                <div className="rounded-md border border-border-muted divide-y divide-border-muted bg-bg-primary">
                  <SwitchRow
                    label="Keep reading position per session"
                    hint="Restore where you were reading when you switch back to a session."
                    checked={keepScrollOnSessionSwitch}
                    onChange={setKeepScrollOnSessionSwitch}
                  />
                </div>
                <p className="mt-1.5 text-[11px] text-text-tertiary leading-relaxed">
                  Off by default: selecting a session shows its newest message. Leaving and
                  re-entering the Chat view (Editor / Manage / any route) always restores your
                  position either way.
                </p>
              </section>
              <section>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-text-tertiary mb-2">
                  Quick location
                </h3>
                <div className="rounded-md border border-border-muted divide-y divide-border-muted bg-bg-primary">
                  <SwitchRow
                    label="Show message navigation rail"
                    hint="The narrow quick-location strip on the chat's right edge."
                    checked={showMessageNavigationRail}
                    onChange={setShowMessageNavigationRail}
                  />
                </div>
                <p className="mt-1.5 text-[11px] text-text-tertiary leading-relaxed">
                  On by default. The strip includes a background scan of the session history (one
                  request per 200 messages), so turning it off saves that cost on long sessions.
                </p>
              </section>
              <section>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-text-tertiary mb-2">
                  History search
                </h3>
                <div className="rounded-md border border-border-muted divide-y divide-border-muted bg-bg-primary">
                  <SwitchRow
                  label="Enable Session and global history search"
                  hint="Search the current Session or search messages across all Sessions."
                    checked={showHistorySearch}
                    onChange={setShowHistorySearch}
                  />
                </div>
                <p className="mt-1.5 text-[11px] text-text-tertiary leading-relaxed">
                  On by default. Search starts only after you enter a query. Results use stable
                  message IDs for navigation; older history without IDs may not appear.
                </p>
              </section>
              <section className="border-t border-border-muted pt-4">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-text-tertiary mb-2">
                  Reset
                </h3>
                <p className="text-[11px] text-text-tertiary leading-relaxed">
                  Resets the UI preferences saved in config.json: the Appearance options, the
                  Notification options, and the related Behavior toggles (new-Session Workspace
                  placement, automatic Force send, worker stop reports, confirmation prompts)
                  plus the Codex terminal input popup on Adapters. It does not reset Pan lifecycle policies, worker
                  timeouts, Data retention, Remote settings, adapter model lists, or plugins.
                </p>
                <button
                  type="button"
                  onClick={resetSettings}
                  className="mt-2 text-[11px] text-text-tertiary hover:text-text-primary underline underline-offset-2"
                >
                  Reset saved UI preferences
                </button>
              </section>
            </>
          ) : activeTab === 'shortcuts' ? (
            <ShortcutsSettings />
          ) : activeTab === 'behavior' ? (
            <>
              <SessionErrorBridgeSetting />
              <UserCardReminderSettings />
              <AutoReportSettingsGroup />
              <TerminalBehaviorSettingsGroup />
              <ErrorNotificationExclusions illegal />
              <section
                ref={behaviorSessionRef}
                data-testid="behavior-session-section"
                tabIndex={-1}
                className="focus:outline-none"
              >
                <h3 className="text-xs font-semibold uppercase tracking-wide text-text-tertiary mb-2">
                  Session legal-state lifecycle
                </h3>
                {sessionLifecycleLoading && !sessionLifecycleLoaded && (
                  <p className="mb-2 text-[11px] text-text-tertiary">Loading lifecycle preferences…</p>
                )}
                {sessionLifecycleLoaded && (
                  <div className="space-y-3">
                    <div
                      data-settings-anchor="exit-strategy"
                      tabIndex={-1}
                      className="rounded-md focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
                    >
                      <label htmlFor="session-exit-strategy" className="mb-1 block text-xs text-text-secondary">
                        Restart and Exit Session policy
                      </label>
                      <select
                        id="session-exit-strategy"
                        value={sessionLifecycle.exitStrategy}
                        disabled={
                          sessionLifecycleSaving ||
                          mainExitState === 'confirming' ||
                          mainExitState === 'exiting' ||
                          mainRestartState === 'confirming' ||
                          mainRestartState === 'restarting'
                        }
                        onChange={(event) => void saveSessionLifecycle({
                          exitStrategy: event.target.value as ApiSessionExitStrategy,
                        })}
                        className="w-full rounded border border-border-default bg-bg-tertiary px-2 py-1.5 text-xs text-text-primary outline-none focus:border-accent disabled:opacity-60"
                      >
                        <option value="ask">Ask every time</option>
                        <option value="offline">Default to safely retiring stopped execution</option>
                        <option value="preserve-running">Default to preserving unfinished execution as Illegal</option>
                      </select>
                      <p className="mt-1 text-[10px] text-text-tertiary">
                        Every option stops live Workers before Restart or Exit.
                      </p>
                    </div>
                    <div>
                      <label htmlFor="session-wake-message" className="mb-1 block text-xs text-text-secondary">Wake message</label>
                      <textarea id="session-wake-message" key={sessionLifecycle.wakeMessage}
                        defaultValue={sessionLifecycle.wakeMessage || '继续'} maxLength={32000}
                        disabled={sessionLifecycleSaving}
                        onBlur={(event) => {
                          const wakeMessage = event.target.value;
                          if (wakeMessage.trim() && wakeMessage !== sessionLifecycle.wakeMessage)
                            void saveSessionLifecycle({ wakeMessage });
                          else if (!wakeMessage.trim()) event.target.value = sessionLifecycle.wakeMessage || '继续';
                        }}
                        className="w-full rounded border border-border-default bg-bg-tertiary px-2 py-1.5 text-xs text-text-primary"
                      />
                      <p className="mt-1 text-[10px] text-text-tertiary">Wake enqueues this message, releases its Illegal lock and moves it to the front. Pause and other safety gates still apply. Saved when you leave this field.</p>
                    </div>
                    <div
                      data-settings-anchor="startup-preference"
                      tabIndex={-1}
                      className="rounded-md focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
                    >
                      <label htmlFor="session-startup-preference" className="mb-1 block text-xs text-text-secondary">
                        Startup preference
                      </label>
                      <select
                        id="session-startup-preference"
                        value={sessionLifecycle.startupPreference}
                        disabled={sessionLifecycleSaving}
                        onChange={(event) => void saveSessionLifecycle({
                          startupPreference: event.target.value as ApiStartupPreference,
                        })}
                        className="w-full rounded border border-border-default bg-bg-tertiary px-2 py-1.5 text-xs text-text-primary outline-none focus:border-accent disabled:opacity-60"
                      >
                        <option value="ask">Ask every time</option>
                        <option value="wake-running">Automatically recover Illegal Sessions</option>
                        <option value="clear-illegal">Clear Illegal status for all Sessions and treat them as safely offline</option>
                        <option value="preserve-running">Keep Illegal Sessions pending recovery without waking them</option>
                      </select>
                      <p className="mt-1 text-[10px] text-text-tertiary">
                        Clear Illegal retires previous incidents and releases their automatic locks; Manual locks and live or unknown owner protections remain.
                      </p>
                    </div>
                  </div>
                )}
                {sessionLifecycleError && (
                  <div role="alert" className="mt-2 rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-[11px] text-danger">
                    {sessionLifecycleError}
                    <button
                      type="button"
                      disabled={sessionLifecycleLoading}
                      onClick={() => setSessionLifecycleReloadSeq((value) => value + 1)}
                      className="ml-2 underline underline-offset-2 disabled:opacity-60"
                    >
                      Retry
                    </button>
                  </div>
                )}
              </section>

              <section>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-text-tertiary mb-2">
                  Worker configuration
                </h3>
                <div className="rounded-md border border-border-muted divide-y divide-border-muted bg-bg-primary">
                  <ReloadRow
                    label="Edit worker config"
                    hint="Worker timeout_sec / task_timeout_sec / idle_sec"
                    busy={false}
                    action="Edit"
                    onClick={openWorkerEdit}
                  />
                </div>
                {reloadError && reloadSection === 'worker' && (
                  <div className="mt-2 rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-[11px] text-danger">
                    {reloadError}
                  </div>
                )}
                {!reloadError && reloadResult && reloadSection === 'worker' && (
                  <div className="mt-2 rounded-md border border-border-muted bg-bg-tertiary px-3 py-2 text-[11px] font-mono text-text-secondary space-y-0.5">
                    {reloadResult.worker &&
                      WORKER_KEYS.map((k) => {
                        const before = reloadResult.worker?.before[k];
                        const after = reloadResult.worker?.after[k];
                        return (
                          <div key={k}>
                            worker.{k}: {before ?? '?'} → {after ?? '?'}
                            {before !== undefined && before !== after ? ' (changed)' : ''}
                          </div>
                        );
                      })}
                  </div>
                )}
                <p className="mt-1.5 text-[11px] text-text-tertiary leading-relaxed">
                  Applies worker timeout changes without restarting the server.
                </p>
              </section>

              <section>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-text-tertiary mb-2">
                  Worker stop reports
                </h3>
                <div className="rounded-md border border-border-muted divide-y divide-border-muted bg-bg-primary">
                  <SwitchRow
                    label="Report errors when stopping a running worker"
                    hint="Applies when you stop a running or queued worker yourself."
                    checked={reportWorkerKillErrors}
                    onChange={(v) => void toggleReportWorkerKillErrors(v)}
                  />
                </div>
                <p className="mt-1.5 text-[11px] text-text-tertiary leading-relaxed">
                  Off by default. While off, stopping a worker yourself never queues an error
                  report for its Manager. Real crashes, abnormal exits, and watchdog timeouts
                  are still reported. The stop itself, task cleanup, and queue state are
                  unaffected either way.
                </p>
                {killReportError && (
                  <div role="alert" className="mt-2 rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-[11px] text-danger">
                    {killReportError}
                  </div>
                )}
              </section>

              <section data-testid="auto-force-send-section">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-text-tertiary mb-2">
                  Message auto force send
                </h3>
                <div className="rounded-md border border-border-muted divide-y divide-border-muted bg-bg-primary">
                  <SwitchRow
                    label="Job terminal notifications"
                    hint="background_job_terminal notices"
                    checked={autoForceSend.system}
                    disabled={autoForceSaving !== null}
                    onChange={(v) => void toggleAutoForceSend('system', v)}
                  />
                  <SwitchRow
                    label="Meta-agent (MA) messages"
                    hint="sender is the target's manager/ancestor"
                    checked={autoForceSend.ma}
                    disabled={autoForceSaving !== null}
                    onChange={(v) => void toggleAutoForceSend('ma', v)}
                  />
                  <SwitchRow
                    label="Completion reports"
                    hint="report / manual report items"
                    checked={autoForceSend.report}
                    disabled={autoForceSaving !== null}
                    onChange={(v) => void toggleAutoForceSend('report', v)}
                  />
                </div>
                <p className="mt-1.5 text-[11px] text-text-tertiary leading-relaxed">
                  All off by default. Applies only to newly enqueued messages and reuses Force
                  send routing: native Steer while running, otherwise move the original item to
                  the queue head and restart. Idle Sessions use a normal send. Pause, read-only,
                  Illegal locks, edit leases, delayed restarts, and unknown Steer outcomes are
                  never bypassed (accepted means the CLI accepted it, not that the model consumed
                  it). Original queue IDs, sources, tasks, attachments, and bodies are preserved;
                  nothing is enqueued twice.
                </p>
                {autoForceError && (
                  <div role="alert" className="mt-2 rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-[11px] text-danger">
                    {autoForceError}
                  </div>
                )}
              </section>

              <section data-testid="illegal-queue-behavior-section">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-text-tertiary mb-2">
                  Illegal queue safety
                </h3>
                <div className="rounded-md border border-border-muted divide-y divide-border-muted bg-bg-primary">
                  <SwitchRow
                    label="Automatically lock queued messages when Illegal"
                    hint="Locks messages already queued when the Session enters Illegal and new messages added while Illegal. Turning this off does not unlock existing locks."
                    checked={behavior.autoLockIllegalQueue}
                    disabled={behaviorSaving}
                    onChange={(v) => void toggleIllegalAutoLock(v)}
                  />
                </div>
              </section>

              <section>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-text-tertiary mb-2">
                  New Sessions
                </h3>
                <div className="rounded-md border border-border-muted divide-y divide-border-muted bg-bg-primary">
                  <SwitchRow
                    label="Place new Sessions in the current Workspace by default"
                    hint="Sessions created from All or Ungrouped remain ungrouped."
                    checked={defaultNewSessionToCurrentWorkspace}
                    onChange={setDefaultNewSessionToCurrentWorkspace}
                  />
                </div>
              </section>

              <section>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-text-tertiary mb-2">
                  Confirmations
                </h3>
                <div className="rounded-md border border-border-muted divide-y divide-border-muted bg-bg-primary">
                  <SwitchRow
                    label="修改 agent/系统队列消息前确认"
                    hint="关闭仅跳过提醒，仍遵循队列编辑校验。"
                    checked={notifications.confirmAgentSystemQueueEdit}
                    onChange={setConfirmAgentSystemQueueEdit}
                  />
                  <SwitchRow
                    label="Confirm management changes across workspaces"
                    hint="Moving a managed Session subtree to another workspace detaches it from its current manager."
                    checked={notifications.confirmCrossWorkspaceManagement}
                    onChange={setConfirmCrossWorkspaceManagement}
                  />
                </div>
              </section>

              <section>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-text-tertiary mb-2">
                  Memory advanced
                </h3>
                <div className="rounded-md border border-border-muted divide-y divide-border-muted bg-bg-primary">
                  <ReloadRow
                    label="Reload memory config"
                    hint="memory.enabled injection switch"
                    busy={reloadScope === 'memory'}
                    onClick={() => handleReload('memory')}
                  />
                </div>
                {reloadError && reloadSection === 'memory' && (
                  <div className="mt-2 rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-[11px] text-danger">
                    {reloadError}
                  </div>
                )}
                {!reloadError && reloadResult && reloadSection === 'memory' && (
                  <div className="mt-2 rounded-md border border-border-muted bg-bg-tertiary px-3 py-2 text-[11px] font-mono text-text-secondary space-y-0.5">
                    {reloadResult.memory && (
                      <div>
                        memory.enabled: {String(reloadResult.memory.before.enabled ?? '?')} →{' '}
                        {String(reloadResult.memory.after.enabled ?? '?')}
                        {reloadResult.memory.before.enabled !== undefined &&
                        reloadResult.memory.before.enabled !== reloadResult.memory.after.enabled
                          ? ' (changed)'
                          : ''}
                      </div>
                    )}
                  </div>
                )}
              </section>
            </>
          ) : activeTab === 'remote' ? (
            <>
              {/* Remote / Tunnel — cloudflared tunnel managed by the internal
              Python launcher. Only rendered when config.json has a remote
              section with enabled=true. Restart kills only Pan's own
              launcher-recorded tunnel process and picks up port +
              remote.protocol. */}
              {remoteStatus?.available && remoteStatus.enabled && (
                <RemoteSettingsSection
                  id="remote-tunnel"
                  testId="remote-tunnel-section"
                  title="Remote / Tunnel"
                  description="cloudflared 隧道，由 Pan 启动器托管；重启会按当前 config.json 重新拉起。"
                  status={<RemoteStatus tone={remoteStatus.running ? 'ok' : 'off'}>
                    cloudflared · {remoteStatus.running ? 'running' : 'stopped'}
                    {remoteStatus.protocol ? ` · ${remoteStatus.protocol}` : ''}
                    {remoteStatus.port ? ` · :${remoteStatus.port}` : ''}
                  </RemoteStatus>}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <Button size="sm" disabled={remoteBusy} onClick={handleRemoteRestart}>
                      {remoteBusy ? 'Restarting…' : 'Restart tunnel'}
                    </Button>
                  </div>
                  <p className="text-[11px] text-text-tertiary leading-relaxed">
                    Stops Pan's own launcher-recorded cloudflared only — the cloudflared-ssh service
                    is untouched — and restarts it with the current config.json.
                  </p>
                </RemoteSettingsSection>
              )}
              <McpRemoteSettings />
              <TailscaleSettings />
              <LanSettings />
            </>
          ) : activeTab === 'plugins' ? (
            <>
              <LocalPluginPanelsSettings />
              <QqPluginsPanel />
              <section>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-text-tertiary mb-2">
                  Plugin manifests
                </h3>
                <div className="rounded-md border border-border-muted divide-y divide-border-muted bg-bg-primary">
                  <ReloadRow
                    label="Reload plugin manifests"
                    hint="plugin_manifests list in config.json (add/remove manifests)"
                    busy={reloadScope === 'plugin'}
                    onClick={() => handleReload('plugin')}
                  />
                </div>
                {reloadError && reloadSection === 'plugin' && (
                  <div className="mt-2 rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-[11px] text-danger">
                    {reloadError}
                  </div>
                )}
                {!reloadError && reloadResult && reloadSection === 'plugin' && (
                  <div className="mt-2 rounded-md border border-border-muted bg-bg-tertiary px-3 py-2 text-[11px] font-mono text-text-secondary space-y-0.5">
                    {reloadResult.plugin && <PluginResult plugin={reloadResult.plugin} />}
                  </div>
                )}
                <p className="mt-1.5 text-[11px] text-text-tertiary leading-relaxed">
                  Re-applies the plugin_manifests list; port / logging / remote stay
                  startup-frozen and need a server restart to apply.
                </p>
              </section>
            </>
          ) : activeTab === 'data' ? (
            <DataSettingsPanel
              catalog={dataCatalog}
              loading={dataCatalogLoading}
              error={dataCatalogError}
              retention={dataRetention}
              retentionDraft={dataRetentionDraft}
              retentionLoading={dataRetentionLoading}
              retentionError={dataRetentionError}
              retentionSaving={dataRetentionSaving}
              retentionSaveError={dataRetentionSaveError}
              retentionDirty={dataRetentionDirty}
              onRetentionChange={updateDataRetentionDraft}
              onSaveRetention={() => void saveDataRetentionDraft()}
              jobsRetentionSlot={<JobRetentionSettings />}
            />
          ) : (
            <>
              {/* Main Pan service — deliberately separate from worker and tunnel
              restarts. The API only schedules a detached supervisor; the
              browser expects a short disconnect while Pan is replaced. */}
              <section>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-text-tertiary mb-2">
                  Pan service
                </h3>
                {mainLifecycleStatusLoading && (
                  <p className="mb-2 text-[11px] text-text-tertiary">
                    Checking current Pan lifecycle status…
                  </p>
                )}
                {mainLifecycleStatusError && (
                  <div role="alert" className="mb-2 rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-[11px] text-danger">
                    {mainLifecycleStatusError}
                    <button
                      type="button"
                      disabled={mainLifecycleStatusLoading}
                      onClick={() => void refreshMainLifecycleStatus()}
                      className="ml-2 underline underline-offset-2 disabled:opacity-60"
                    >
                      Refresh status
                    </button>
                  </div>
                )}
                {mainRestartState === 'confirming' ? (
                  <div className="rounded-md border border-warning/40 bg-warning/10 px-3 py-3">
                    <p className="text-xs text-text-primary">
                      Restart the Pan main service? The dashboard will briefly disconnect and all
                      workers will be stopped; durable queued work is recovered by the new service
                      process.
                    </p>
                    <MainLifecycleRunningChoice
                      strategy={sessionLifecycle.exitStrategy}
                      markRunningOffline={mainLifecycleMarkRunningOffline}
                      onChange={setMainLifecycleMarkRunningOffline}
                      inputName="main-restart-running-session-state"
                    />
                    <div className="mt-3 flex justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setMainLifecycleMarkRunningOffline(null);
                          setMainRestartState('idle');
                        }}
                        className="rounded border border-border-default px-3 py-1.5 text-xs text-text-secondary hover:bg-bg-hover"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        onClick={handleMainRestart}
                        disabled={
                          !serviceLifecycle ||
                          (sessionLifecycle.exitStrategy === 'ask' &&
                            mainLifecycleMarkRunningOffline === null) ||
                          mainLifecycleStatusLoading ||
                          Boolean(mainLifecycleStatusError) ||
                          !mainRestartStatus?.available ||
                          !mainExitStatus?.available ||
                          Boolean(mainRestartStatus?.pending) ||
                          Boolean(mainExitStatus?.pending) ||
                          mainExitState === 'confirming' ||
                          mainExitState === 'exiting' ||
                          mainLifecycleActionInFlightRef.current
                        }
                        className="rounded bg-warning px-3 py-1.5 text-xs text-black hover:opacity-90"
                      >
                        Confirm restart
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={
                      !serviceLifecycle ||
                      mainLifecycleStatusLoading ||
                      Boolean(mainLifecycleStatusError) ||
                      !mainRestartStatus?.available ||
                      !mainExitStatus?.available ||
                      !sessionLifecycleLoaded ||
                      sessionLifecycleLoading ||
                      sessionLifecycleSaving ||
                      mainRestartState === 'restarting' ||
                      Boolean(mainRestartStatus?.pending) ||
                      Boolean(mainExitStatus?.pending) ||
                      mainExitState === 'confirming' ||
                      mainExitState === 'exiting' ||
                      mainLifecycleActionInFlightRef.current
                    }
                    onClick={() => {
                      setMainLifecycleMarkRunningOffline(null);
                      setMainRestartState('confirming');
                    }}
                    className="w-full flex items-center justify-between gap-3 rounded-md border border-border-muted bg-bg-primary px-3 py-2 text-left hover:bg-bg-hover transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    <span className="min-w-0">
                      <span className="block text-xs text-text-primary">
                        Restart Pan main service
                      </span>
                      <span className="block text-[10px] text-text-tertiary font-mono mt-0.5">
                        {mainRestartState === 'restarting'
                          ? mainRestartHealthCheckActive
                            ? 'Waiting for /api/health (max 16 seconds)'
                            : mainRestartStatus?.pending
                              ? 'Pan restart is in progress'
                              : 'Scheduling Pan restart…'
                          : !serviceLifecycle
                            ? lifecycleUnavailableLabel
                            : mainRestartStatus?.available
                              ? 'Applies startup-only config changes'
                              : mainRestartStatus?.reason || 'Checking restart support…'}
                      </span>
                    </span>
                    <span className="shrink-0 text-[11px] text-text-tertiary">
                      {mainRestartState === 'restarting' ? 'Restarting…' : 'Restart'}
                    </span>
                  </button>
                )}
                {mainRestartState === 'restarting' && mainRestartHealthCheckActive && (
                  <button
                    type="button"
                    onClick={cancelMainRestartCheck}
                    className="mt-2 text-[11px] text-text-tertiary hover:text-text-primary underline underline-offset-2"
                  >
                    Stop checking (restart continues)
                  </button>
                )}
                {mainRestartState === 'restored' && (
                  <p className="mt-1.5 text-[11px] text-success">
                    Pan main service is healthy again.
                  </p>
                )}
                {mainRestartError && (
                  <div className="mt-2 rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-[11px] text-danger">
                    {mainRestartError}
                  </div>
                )}
                {mainRestartState === 'cancelled' && (
                  <p className="mt-1.5 text-[11px] text-text-tertiary">
                    Health checking stopped; the scheduled restart was not cancelled.
                  </p>
                )}
                <p className="mt-1.5 text-[11px] text-text-tertiary leading-relaxed">
                  Restarts this Pan instance through the internal Python launcher supervisor.
                  Worker and Remote/Tunnel restart controls are separate.
                </p>
              </section>

              {/* Both buttons only navigate to the real Behavior settings.
              They never schedule Restart/Exit and never write a value. */}
              <section aria-label="Session policy shortcuts">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-text-tertiary mb-2">
                  Session policy
                </h3>
                <div className="rounded-md border border-border-muted divide-y divide-border-muted bg-bg-primary">
                  <button
                    type="button"
                    data-testid="open-exit-session-policy"
                    onClick={() => openBehaviorSessionPolicy('exit-strategy')}
                    className="w-full flex items-center justify-between gap-3 px-3 py-2 text-left hover:bg-bg-hover transition-colors"
                  >
                    <span className="min-w-0">
                      <span className="block text-xs text-text-primary">
                        退出/重启时的Session策略
                      </span>
                      <span className="block text-[10px] text-text-tertiary font-mono mt-0.5">
                        Behavior → Restart and Exit Session policy
                      </span>
                    </span>
                    <span className="shrink-0 text-[11px] text-text-tertiary">Open</span>
                  </button>
                  <button
                    type="button"
                    data-testid="open-startup-session-policy"
                    onClick={() => openBehaviorSessionPolicy('startup-preference')}
                    className="w-full flex items-center justify-between gap-3 px-3 py-2 text-left hover:bg-bg-hover transition-colors"
                  >
                    <span className="min-w-0">
                      <span className="block text-xs text-text-primary">
                        启动后的Session恢复策略
                      </span>
                      <span className="block text-[10px] text-text-tertiary font-mono mt-0.5">
                        Behavior → Startup preference
                      </span>
                    </span>
                    <span className="shrink-0 text-[11px] text-text-tertiary">Open</span>
                  </button>
                </div>
                <p className="mt-1.5 text-[11px] text-text-tertiary leading-relaxed">
                  Opens the matching Behavior setting. It does not restart or exit Pan and does
                  not change the saved policy.
                </p>
              </section>

              <LoginStartupSettings />

              {/* Stop-only Pan exit — intentionally has no health-recovery
              polling because this action makes the current service unavailable. */}
              <section className="mt-4">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-text-tertiary mb-2">
                  Exit Pan service
                </h3>
                {mainExitState === 'confirming' ? (
                  <div className="rounded-md border border-danger/40 bg-danger/10 px-3 py-3">
                    <p className="text-xs text-text-primary">
                      Stop this Pan service and all live Workers? Pan will not restart and the
                      dashboard will disconnect after the stop is scheduled.
                    </p>
                    <MainLifecycleRunningChoice
                      strategy={sessionLifecycle.exitStrategy}
                      markRunningOffline={mainLifecycleMarkRunningOffline}
                      onChange={setMainLifecycleMarkRunningOffline}
                      inputName="main-exit-running-session-state"
                    />
                    <div className="mt-3 flex justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setMainLifecycleMarkRunningOffline(null);
                          setMainExitState('idle');
                        }}
                        className="rounded border border-border-default px-3 py-1.5 text-xs text-text-secondary hover:bg-bg-hover"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        onClick={handleMainExit}
                        disabled={
                          !serviceLifecycle ||
                          (sessionLifecycle.exitStrategy === 'ask' &&
                            mainLifecycleMarkRunningOffline === null) ||
                          mainLifecycleStatusLoading ||
                          Boolean(mainLifecycleStatusError) ||
                          !mainRestartStatus?.available ||
                          !mainExitStatus?.available ||
                          Boolean(mainRestartStatus?.pending) ||
                          Boolean(mainExitStatus?.pending) ||
                          mainRestartState === 'confirming' ||
                          mainRestartState === 'restarting' ||
                          mainLifecycleActionInFlightRef.current
                        }
                        className="rounded bg-danger px-3 py-1.5 text-xs text-white hover:opacity-90"
                      >
                        Confirm exit
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={
                      !serviceLifecycle ||
                      !mainExitStatus?.available ||
                      mainLifecycleStatusLoading ||
                      Boolean(mainLifecycleStatusError) ||
                      !sessionLifecycleLoaded ||
                      sessionLifecycleLoading ||
                      sessionLifecycleSaving ||
                      mainExitState === 'exiting' ||
                      mainExitState === 'exited' ||
                      Boolean(mainExitStatus?.pending) ||
                      mainRestartState === 'restarting' ||
                      mainRestartState === 'confirming' ||
                      Boolean(mainRestartStatus?.pending) ||
                      mainLifecycleActionInFlightRef.current
                    }
                    onClick={() => {
                      setMainLifecycleMarkRunningOffline(null);
                      setMainExitState('confirming');
                    }}
                    className="w-full flex items-center justify-between gap-3 rounded-md border border-danger/30 bg-bg-primary px-3 py-2 text-left hover:bg-bg-hover transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    <span className="min-w-0">
                      <span className="block text-xs text-text-primary">Exit Pan main service</span>
                      <span className="block text-[10px] text-text-tertiary font-mono mt-0.5">
                        {mainExitState === 'exiting'
                          ? 'Stopping Workers and Pan…'
                          : mainExitState === 'exited'
                            ? 'Exit scheduled; this service will go offline'
                            : !serviceLifecycle
                              ? lifecycleUnavailableLabel
                              : mainExitStatus?.available
                                ? 'Stops this Pan instance without restarting it'
                                : mainExitStatus?.reason || 'Checking exit support…'}
                      </span>
                    </span>
                    <span className="shrink-0 text-[11px] text-text-tertiary">
                      {mainExitState === 'exiting' ? 'Exiting…' : 'Exit'}
                    </span>
                  </button>
                )}
                {mainExitState === 'exited' && (
                  <p className="mt-1.5 text-[11px] text-success">
                    Pan exit is scheduled. No health-recovery check will run.
                  </p>
                )}
                {mainExitError && (
                  <div className="mt-2 rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-[11px] text-danger">
                    {mainExitError}
                  </div>
                )}
                <p className="mt-1.5 text-[11px] text-text-tertiary leading-relaxed">
                  Pan first closes its own live Workers through the internal shutdown path, then a
                  detached stop-only supervisor stops this checkout. Restart remains separate.
                </p>
              </section>

            </>
          )}
        </div>
      </div>

      {/* Worker config edit dialog — portal stacks above the settings card. */}
      {workerEditOpen && (
        <WorkerEditModal
          values={workerValues}
          loading={workerLoading}
          saving={workerSaving}
          error={workerEditError}
          onValueChange={(k, v) => setWorkerValues((prev) => ({ ...prev, [k]: v }))}
          onSave={handleWorkerSave}
          onClose={() => setWorkerEditOpen(false)}
        />
      )}
    </div>,
    document.body,
  );
}
