import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRightLeft, Bell, RefreshCw, ShieldCheck, SlidersHorizontal } from 'lucide-react';
import { invokePluginPanel } from '@/services/api';
import type { PluginPanel } from '@/types/pluginPanels';
import type { SourceNotificationSettings } from '@/stores/appSettingsStore';
import { NotificationRouteEditor } from '@/components/layout/SourceNotificationPanel';
import { capturePanelScope, isPanelScopeCurrent, readPanelDisplay, startPanelRead, writePanelDisplay } from './pluginPanelRuntime';

const button = 'inline-flex min-h-10 items-center justify-center gap-2 rounded-lg border border-border-default px-4 py-2 text-sm font-medium transition-colors hover:bg-bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-40';
const primaryButton = `${button} border-accent bg-accent text-bg-primary hover:bg-accent/90`;
const check = 'mt-0.5 h-4 w-4 shrink-0 accent-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent';
interface FallbackFilters {
  remainingEnabled: boolean; remainingPercent: number;
  resetEnabled: boolean; resetDays: number; resetHours: number;
  dailyEnabled: boolean; dailyPercent: number;
}
const fallbackDefaults: FallbackFilters = { remainingEnabled: false, remainingPercent: 0,
  resetEnabled: false, resetDays: 0, resetHours: 0, dailyEnabled: false, dailyPercent: 0 };
interface RotationStatus {
  enabled: boolean; revision: number; generation: string | null; ownerActive: boolean;
  ledgerState: 'absent' | 'retained'; lastError: string | null; recoveryError: string | null;
  ledger: null | { cursor: number | null; pendingCount: number; batchCount: number; unresolvedBatches: unknown[] };
  recovery: SourceNotificationSettings & { revision: number };
  fallbackFilters?: FallbackFilters;
}

type RotationDisplay = Pick<RotationStatus, 'enabled' | 'fallbackFilters'> & {
  hasLedger: boolean; pendingCount: number; unresolvedCount: number;
  recovery: Pick<SourceNotificationSettings, 'enabled' | 'system' | 'browser' | 'qqReport'>;
};
function projectRotationDisplay(value: RotationStatus): RotationDisplay {
  return { enabled: value.enabled, fallbackFilters: value.fallbackFilters,
    hasLedger: !!value.ledger, pendingCount: value.ledger?.pendingCount ?? 0,
    unresolvedCount: value.ledger?.unresolvedBatches.length ?? 0,
    recovery: { enabled: value.recovery.enabled, system: value.recovery.system,
      browser: value.recovery.browser, qqReport: value.recovery.qqReport } };
}

function FallbackEditor({ status, disabled, save }: { status: RotationStatus; disabled: boolean;
  save: (filters: FallbackFilters) => Promise<unknown> }) {
  const [draft, setDraft] = useState(status.fallbackFilters ?? fallbackDefaults);
  const [saved, setSaved] = useState(false);
  useEffect(() => { setDraft(status.fallbackFilters ?? fallbackDefaults); }, [status.revision]);
  const change = (patch: Partial<FallbackFilters>) => { setDraft(value => ({ ...value, ...patch })); setSaved(false); };
  const input = 'w-20 max-w-full rounded-lg border border-border-default bg-bg-primary px-3 py-2 tabular-nums focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/20 disabled:opacity-40';
  const selectedCount = [draft.remainingEnabled, draft.resetEnabled, draft.dailyEnabled].filter(Boolean).length;
  const dirty = JSON.stringify(draft) !== JSON.stringify(status.fallbackFilters ?? fallbackDefaults);
  return <form className="min-w-0 rounded-2xl border border-border-default bg-bg-secondary p-5 sm:p-6"
    onSubmit={event => { event.preventDefault(); void save(draft).then(() => setSaved(true)).catch(() => {}); }}>
    <fieldset disabled={disabled} className="min-w-0">
      <legend className="sr-only">备选账号高级筛选</legend>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-base font-semibold"><SlidersHorizontal aria-hidden="true" size={18} className="text-accent" />备选账号高级筛选</h2>
        <span className="rounded-full bg-bg-primary px-2.5 py-1 text-xs text-text-secondary">选择 {selectedCount} / 3 项</span>
      </div>
      <p className="mt-2 text-sm leading-6 text-text-secondary">开启的条件须同时满足。仅筛选已可用的备选账号。</p>
      <div className="mt-2 divide-y divide-border-default">
        <div className="space-y-3 py-5">
          <label className="flex cursor-pointer items-start gap-3 text-sm font-medium"><input className={check} type="checkbox" checked={draft.remainingEnabled}
            onChange={event => change({ remainingEnabled: event.target.checked })} />剩余周额度下限</label>
          <div className="ml-7 flex flex-wrap items-center gap-2 text-sm text-text-secondary">
            <span>剩余周额度 ≥</span><input aria-label="剩余周额度百分比" className={input} type="number" required min="0" max="100" step="any"
              disabled={!draft.remainingEnabled} value={draft.remainingPercent} onChange={event => change({ remainingPercent: event.target.valueAsNumber })} /><span>%</span>
          </div>
        </div>
        <div className="space-y-3 py-5">
          <label className="flex cursor-pointer items-start gap-3 text-sm font-medium"><input className={check} type="checkbox" checked={draft.resetEnabled}
            onChange={event => change({ resetEnabled: event.target.checked })} />距周额度重置上限</label>
          <div className="ml-7 flex flex-wrap items-center gap-2 text-sm text-text-secondary">
            <span>重置时间 ≤</span><input aria-label="重置上限天数" className={input} type="number" required min="0" step="1"
              disabled={!draft.resetEnabled} value={draft.resetDays} onChange={event => change({ resetDays: event.target.valueAsNumber })} /><span>天</span>
            <input aria-label="重置上限小时" className={input} type="number" required min="0" max="23" step="1"
              disabled={!draft.resetEnabled} value={draft.resetHours} onChange={event => change({ resetHours: event.target.valueAsNumber })} /><span>小时</span>
          </div>
          <p className="ml-7 text-xs leading-5 text-text-tertiary">一天按 24 小时，按实际剩余时间比较，不舍入。</p>
        </div>
        <div className="space-y-3 py-5">
          <label className="flex cursor-pointer items-start gap-3 text-sm font-medium"><input className={check} type="checkbox" checked={draft.dailyEnabled}
            onChange={event => change({ dailyEnabled: event.target.checked })} />按剩余整天数筛选</label>
          <div className="ml-7 flex flex-wrap items-center gap-2 text-sm text-text-secondary">
            <span>剩余周额度 ≥</span><input aria-label="每整天所需周额度百分比" className={input} type="number" required min="0" max="100" step="any"
              disabled={!draft.dailyEnabled} value={draft.dailyPercent} onChange={event => change({ dailyPercent: event.target.valueAsNumber })} /><span>% × 剩余整天数</span>
          </div>
          <p className="ml-7 text-xs leading-5 text-text-tertiary">舍弃小时及余量；2 天 18 小时按 2 天，不足一天按 0 天。</p>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-3 border-t border-border-default pt-4">
        <button className={primaryButton} type="submit">保存备选筛选</button>
        {saved ? <p role="status" className="text-sm text-text-secondary">备选筛选已保存。</p>
          : dirty && <p role="status" className="text-sm text-text-secondary">有尚未保存的更改</p>}
      </div>
    </fieldset>
  </form>;
}

export function AutoRotationPanel({ panel }: { panel: PluginPanel }) {
  const scope = useMemo(() => capturePanelScope(panel.pluginId, panel.id), [panel.pluginId, panel.id]);
  const [status, setStatus] = useState<RotationStatus | null>(() => {
    const cached = readPanelDisplay<RotationDisplay>(scope, 'auto-rotation');
    if (!cached || typeof cached.enabled !== 'boolean' || !Number.isSafeInteger(cached.unresolvedCount)
        || cached.unresolvedCount < 0 || cached.unresolvedCount > 4096 || !cached.recovery) return null;
    return { ...cached, revision: 0, generation: null, ownerActive: false, lastError: null, recoveryError: null,
      ledgerState: cached.hasLedger ? 'retained' : 'absent',
      ledger: cached.hasLedger ? { cursor: null, pendingCount: cached.pendingCount, batchCount: 0,
        unresolvedBatches: Array(cached.unresolvedCount).fill(null) } : null,
      recovery: { ...cached.recovery, revision: 0, qqTargets: [] } };
  });
  const [confirmed, setConfirmed] = useState(false);
  const confirmedRef = useRef(false);
  const [mode, setMode] = useState<'' | 'resume' | 'new'>('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const admitted = useRef(false);
  const mounted = useRef(true);
  const load = async () => {
    if (admitted.current) return;
    admitted.current = true; setBusy(true); confirmedRef.current = false; setConfirmed(false);
    try {
      const value = await startPanelRead(scope, 'auto-rotation', () => invokePluginPanel<RotationStatus>(panel.pluginId, panel.id, 'rotation_status', {}));
      if (mounted.current && isPanelScopeCurrent(scope)) {
        writePanelDisplay(scope, 'auto-rotation', projectRotationDisplay(value));
        setStatus(value); setError(''); setUncertain(false); confirmedRef.current = true; setConfirmed(true);
      }
    } catch (reason) {
      if (mounted.current) setError(reason instanceof Error ? reason.message : '无法读取轮换状态');
    } finally { admitted.current = false; if (mounted.current) setBusy(false); }
  };
  useEffect(() => {
    mounted.current = true; void load();
    return () => { mounted.current = false; };
  }, [panel.pluginId, panel.id]); // Stable panel identity owns all requests.

  const write = async (action: string, args: Record<string, unknown>) => {
    if (admitted.current || uncertain || !confirmedRef.current || !isPanelScopeCurrent(scope)) throw new Error('请先刷新并核对状态');
    admitted.current = true; setBusy(true);
    try {
      const value = await invokePluginPanel<RotationStatus>(panel.pluginId, panel.id, action, args, crypto.randomUUID());
      if (mounted.current && isPanelScopeCurrent(scope)) {
        writePanelDisplay(scope, 'auto-rotation', projectRotationDisplay(value));
        setStatus(value); setError(''); setMode('');
      }
    } catch (reason) {
      if (mounted.current) {
        setUncertain(true);
        setError(reason instanceof Error ? reason.message : '操作结果未确认');
      }
      throw reason;
    } finally { admitted.current = false; if (mounted.current) setBusy(false); }
  };
  return <section className="h-full overflow-auto px-4 py-6 sm:p-8 text-text-primary" aria-label="Auto Rotation">
    <div className="mx-auto max-w-6xl space-y-6">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex min-w-0 items-start gap-3">
          <span className="mt-0.5 flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-accent/10 text-accent"><ArrowRightLeft size={22} aria-hidden="true" /></span>
          <div><h1 className="text-2xl font-semibold tracking-tight">Auto Rotation</h1>
            <p className="mt-1.5 max-w-[36rem] text-sm leading-6 text-text-secondary">Codex 额度耗尽时，为进行中的任务选择可用账号。</p></div>
        </div>
        <button type="button" className={button} disabled={busy} onClick={() => void load()}><RefreshCw aria-hidden="true" size={15} />刷新轮换状态</button>
      </header>
      {error && <p role="alert" className="break-words text-sm text-danger">{error}</p>}
      {uncertain && <p role="status" className="text-sm text-amber-500">操作结果未确认，已停止提交。请刷新并核对持久状态；不会自动重发。</p>}
      {!status && <p role="status">{busy ? '正在读取…' : '尚无轮换状态'}</p>}
      {status && !confirmed && <p role="status" className="rounded-lg border border-border-default bg-bg-secondary p-3 text-sm text-text-secondary">正在显示上次成功数据；实时确认前暂停轮换与设置变更。{busy ? '正在后台更新…' : '请刷新重试。'}</p>}
      {status && <>
        {(status.lastError || status.recoveryError) && <p role="alert" className="rounded-lg border border-danger/25 bg-danger/5 p-3 text-sm break-words text-danger">执行已保留原状态：{status.lastError || status.recoveryError}</p>}
        <div className="flex flex-wrap items-center justify-between gap-x-8 gap-y-4 rounded-2xl border border-border-default bg-bg-secondary px-5 py-4 sm:px-6">
          <div>
            <p role="status" className="flex items-center gap-2 text-sm font-medium"><span aria-hidden="true" className={`h-2 w-2 rounded-full ${status.enabled ? 'bg-emerald-500' : 'bg-text-tertiary'}`} />自动轮换：{status.enabled ? '已启用' : '已停用（默认关闭）'}</p>
            <p className="mt-1 text-xs leading-5 text-text-tertiary">服务端持续运行，关闭浏览器不影响已启用的轮换。</p>
          </div>
          <dl className="flex flex-wrap gap-6 text-sm">
            <div><dt className="text-xs text-text-tertiary">等待接续</dt><dd className="mt-1 font-semibold tabular-nums">{status.ledger?.pendingCount ?? 0}</dd></div>
            <div><dt className="text-xs text-text-tertiary">未决批次</dt><dd className="mt-1 font-semibold tabular-nums">{status.ledger?.unresolvedBatches.length ?? 0}</dd></div>
          </dl>
        </div>
        <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,0.9fr)_minmax(0,1.2fr)]">
        <div className="min-w-0 rounded-2xl border border-border-default bg-bg-secondary p-5 sm:p-6">
          <h2 className="flex items-center gap-2 text-base font-semibold"><ArrowRightLeft size={18} aria-hidden="true" className="text-accent" />轮换控制</h2>
          <p className="mt-2 text-sm leading-6 text-text-secondary">仅在任务收到 Codex 额度错误、需要接续时执行。</p>
          {!status.ledger && <p role="status" className="mt-4 rounded-lg bg-bg-primary p-3 text-xs leading-5 text-text-secondary">首次暂无账本；请从新事件开始。恢复旧游标当前不可用。</p>}
          <fieldset disabled={busy || uncertain || !confirmed} className="mt-5 space-y-5">
            {!status.enabled && <fieldset className="space-y-3">
              <legend className="mb-3 text-xs font-medium text-text-secondary">本次开启方式（必须明确选择）</legend>
              <label className={`flex items-start gap-3 rounded-xl border p-4 text-sm ${mode === 'resume' ? 'border-accent bg-accent/5' : 'border-border-default'} ${status.ledgerState === 'absent' ? 'opacity-45' : 'cursor-pointer'}`}><input className={check} type="radio" name="rotation-mode" value="resume"
                checked={mode === 'resume'} disabled={status.ledgerState === 'absent'} onChange={() => setMode('resume')} />
                <span className="min-w-0 font-medium">接续上次关闭后的账本游标<span className="mt-1.5 block text-xs font-normal leading-5 text-text-tertiary">保留待接续任务、等待批次及未决结果，继续处理关闭期间保留的事件。</span></span></label>
              <label className={`flex cursor-pointer items-start gap-3 rounded-xl border p-4 text-sm ${mode === 'new' ? 'border-accent bg-accent/5' : 'border-border-default'}`}><input className={check} type="radio" name="rotation-mode" value="new"
                checked={mode === 'new'} onChange={() => setMode('new')} />
                <span className="min-w-0 font-medium">从新事件开始<span className="mt-1.5 block text-xs font-normal leading-5 text-text-tertiary">只处理本次开启后的新事件。旧批次及证据保留，不参与本次轮换。</span></span></label>
            </fieldset>}
            <button type="button" className={status.enabled ? button : primaryButton} disabled={!status.enabled && !mode}
              onClick={() => void write('rotation_config', { enabled: !status.enabled, expectedRevision: status.revision,
                ...(!status.enabled ? { mode } : {}) }).catch(() => {})}>{status.enabled ? '停用自动轮换' : '启用自动轮换'}</button>
          </fieldset>
          <div className="mt-6 border-t border-border-default pt-5">
            <h3 className="flex items-center gap-2 text-sm font-medium"><ShieldCheck size={16} aria-hidden="true" className="text-text-secondary" />账号选择顺序</h3>
            <p className="mt-2 text-xs leading-6 text-text-secondary">当前账号可用时继续使用。换号时，先检查额度与禁用状态，再应用高级筛选，最后按“账号配置”中的顺序选择。</p>
            <p className="mt-2 text-xs leading-6 text-text-tertiary">没有合格备选时保留任务，等待重新评估。</p>
          </div>
        </div>
        <FallbackEditor status={status} disabled={busy || uncertain || !confirmed}
          save={filters => write('fallback_config', { filters, expectedRevision: status.revision })} />
        </div>
        <div className="rounded-2xl border border-border-default bg-bg-secondary p-5 sm:p-6">
        <h2 className="mb-2 flex items-center gap-2 text-base font-semibold"><Bell size={18} aria-hidden="true" className="text-accent" />额度恢复提醒</h2>
        <p className="mb-5 text-sm leading-6 text-text-secondary">账号耗尽后，两额度窗口均实测恢复可用时提醒一次。</p>
        <fieldset disabled={busy || uncertain || !confirmed} className="[&>div]:mb-0 [&>div]:rounded-xl [&>div]:p-4 [&>div]:sm:p-5">
          <NotificationRouteEditor source="cc-switch-recovery" title="账号额度恢复提醒"
            saved={status.recovery} onSave={(settings) => write('recovery_config', { settings, expectedRevision: status.recovery.revision })} />
        </fieldset>
        <p className="mt-3 text-xs leading-6 text-text-tertiary">启动初见可用、时间到期、未知或陈旧样本都不算恢复。禁用账号不参与自动查询或选取。</p>
        </div>
        {confirmed && <details className="border-t border-border-default pt-4 text-xs text-text-tertiary">
          <summary className="w-fit cursor-pointer py-1 focus-visible:outline-2 focus-visible:outline-accent">运行诊断</summary>
          <dl className="mt-3 grid gap-3 sm:grid-cols-2">
            <div><dt>Generation</dt><dd className="mt-1 break-all font-mono">{status.generation || '暂无'}</dd></div>
            <div><dt>Owner / 设置版本</dt><dd className="mt-1">{status.ownerActive ? '已持有' : '未持有'} / {status.revision}</dd></div>
            <div><dt>账本游标 / 批次数</dt><dd className="mt-1">{status.ledger?.cursor ?? '尚未建立'} / {status.ledger?.batchCount ?? 0}</dd></div>
          </dl>
        </details>}
      </>}
    </div>
  </section>;
}
