import { useEffect, useRef, useState } from 'react';
import { invokePluginPanel } from '@/services/api';
import type { PluginPanel } from '@/types/pluginPanels';
import type { SourceNotificationSettings } from '@/stores/appSettingsStore';
import { NotificationRouteEditor } from '@/components/layout/SourceNotificationPanel';

const button = 'rounded-lg border border-border-default px-3 py-2 text-sm hover:bg-bg-hover disabled:opacity-40';
interface RotationStatus {
  enabled: boolean; revision: number; generation: string | null; ownerActive: boolean;
  ledgerState: 'absent' | 'retained'; lastError: string | null; recoveryError: string | null;
  ledger: null | { cursor: number | null; pendingCount: number; batchCount: number; unresolvedBatches: unknown[] };
  recovery: SourceNotificationSettings & { revision: number };
}

export function AutoRotationPanel({ panel }: { panel: PluginPanel }) {
  const [status, setStatus] = useState<RotationStatus | null>(null);
  const [mode, setMode] = useState<'' | 'resume' | 'new'>('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const admitted = useRef(false);
  const mounted = useRef(true);
  const load = async () => {
    if (admitted.current) return;
    admitted.current = true; setBusy(true);
    try {
      const value = await invokePluginPanel<RotationStatus>(panel.pluginId, panel.id, 'rotation_status', {});
      if (mounted.current) { setStatus(value); setError(''); setUncertain(false); }
    } catch (reason) {
      if (mounted.current) setError(reason instanceof Error ? reason.message : '无法读取轮换状态');
    } finally { admitted.current = false; if (mounted.current) setBusy(false); }
  };
  useEffect(() => {
    mounted.current = true; void load();
    return () => { mounted.current = false; };
  }, [panel.pluginId, panel.id]); // Stable panel identity owns all requests.

  const write = async (action: string, args: Record<string, unknown>) => {
    if (admitted.current || uncertain) throw new Error('请先刷新并核对状态');
    admitted.current = true; setBusy(true);
    try {
      const value = await invokePluginPanel<RotationStatus>(panel.pluginId, panel.id, action, args, crypto.randomUUID());
      if (mounted.current) { setStatus(value); setError(''); setMode(''); }
    } catch (reason) {
      if (mounted.current) {
        setUncertain(true);
        setError(reason instanceof Error ? reason.message : '操作结果未确认');
      }
      throw reason;
    } finally { admitted.current = false; if (mounted.current) setBusy(false); }
  };
  return <section className="h-full overflow-auto p-4 sm:p-6 text-text-primary" aria-label="Auto Rotation">
    <div className="mx-auto max-w-6xl space-y-5">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div><h1 className="text-xl font-semibold">Auto Rotation</h1>
          <p className="mt-1 text-sm text-text-tertiary">服务端持久运行；关闭浏览器不会停用。仅在 Pan 的 Codex 额度错误事件要求接续时轮换。</p></div>
        <button type="button" className={button} disabled={busy} onClick={() => void load()}>刷新轮换状态</button>
      </header>
      {error && <p role="alert" className="break-words text-sm text-danger">{error}</p>}
      {uncertain && <p role="status" className="text-sm text-amber-500">操作结果未确认，已停止提交。请刷新并核对持久状态；不会自动重发。</p>}
      {!status && <p role="status">{busy ? '正在读取…' : '尚无轮换状态'}</p>}
      {status && <>
        <div className="rounded-xl border border-border-default bg-bg-secondary p-4 space-y-3">
          <p role="status">自动轮换：{status.enabled ? '已启用' : '已停用（默认关闭）'} · owner：{status.ownerActive ? '已持有' : '未持有'} · 设置版本 {status.revision}</p>
          {(status.lastError || status.recoveryError) && <p role="alert" className="break-words text-danger">执行已保留原状态：{status.lastError || status.recoveryError}</p>}
          <p className="text-sm break-all">Generation：{status.generation || '暂无'}</p>
          {status.ledger ? <p className="text-sm">账本游标 {status.ledger.cursor ?? '尚未建立'} · pending {status.ledger.pendingCount} · 批次 {status.ledger.batchCount} · 未决批次 {status.ledger.unresolvedBatches.length}</p>
            : <p role="status" className="text-sm">首次暂无账本；请从新事件开始。恢复旧游标当前不可用。</p>}
          <fieldset disabled={busy || uncertain} className="space-y-3">
            {!status.enabled && <fieldset className="space-y-2">
              <legend className="mb-2 font-medium">本次开启方式（必须明确选择）</legend>
              <label className="flex items-start gap-2 text-sm"><input className="mt-1" type="radio" name="rotation-mode" value="resume"
                checked={mode === 'resume'} disabled={status.ledgerState === 'absent'} onChange={() => setMode('resume')} />
                <span>接续上次关闭后的账本游标<span className="block text-text-tertiary">保留 pending、去重、unknown 和等待批次，继续消费关闭期间持久保留的事件。</span></span></label>
              <label className="flex items-start gap-2 text-sm"><input className="mt-1" type="radio" name="rotation-mode" value="new"
                checked={mode === 'new'} onChange={() => setMode('new')} />
                <span>从新事件开始<span className="block text-text-tertiary">以开启时权威事件末尾新建 generation；不重放旧事件，不混入历史批次，旧证据保留审计。</span></span></label>
            </fieldset>}
            <button type="button" className={button} disabled={!status.enabled && !mode}
              onClick={() => void write('rotation_config', { enabled: !status.enabled, expectedRevision: status.revision,
                ...(!status.enabled ? { mode } : {}) }).catch(() => {})}>{status.enabled ? '停用自动轮换' : '启用自动轮换'}</button>
          </fieldset>
        </div>
        <p className="text-sm text-text-secondary">账号优先级在“账号配置”中编辑。当前账号可用时保留；需要换号时先筛选可用且未禁止非手动使用的账号，再比较优先级。同级或未设置保持原顺序。</p>
        <fieldset disabled={busy || uncertain}>
          <NotificationRouteEditor source="cc-switch-recovery" title="账号额度恢复提醒"
            saved={status.recovery} onSave={(settings) => write('recovery_config', { settings, expectedRevision: status.recovery.revision })} />
        </fieldset>
        <p className="text-sm text-text-tertiary">只有已观测耗尽后，两额度窗口均实测可用才提醒一次。启动初见可用、时间到期、未知或陈旧样本都不算恢复。禁用账号不参与自动查询或选取。</p>
      </>}
    </div>
  </section>;
}
