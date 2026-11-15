import { useState } from 'react';
import { useAppSettingsStore } from '@/stores/appSettingsStore';

export function TerminalBehaviorSettingsGroup() {
  const value = useAppSettingsStore((s) => s.terminalBehavior);
  const save = useAppSettingsStore((s) => s.saveTerminalBehavior);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [classification, setClassification] = useState('');
  const entries = Object.entries(value.autoReportByErrorType);
  const update = async (next: Record<string, boolean>) => {
    setBusy(true); setError('');
    try { await save({ autoReportByErrorType: next }); }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not save terminal Behavior'); }
    finally { setBusy(false); }
  };
  return <section aria-label="Terminal Behavior" data-testid="terminal-behavior-settings" className="mt-4">
    <h3 className="text-xs font-semibold uppercase tracking-wide text-text-tertiary mb-2">Terminal behavior</h3>
    <p className="text-xs text-text-secondary mb-2">Choose structured terminal error types that should skip automatic reports. Error history and terminal diagnostics are always retained.</p>
    <div className="flex gap-2">
      <input aria-label="Runtime error classification" value={classification} disabled={busy} onChange={(e) => setClassification(e.target.value)} placeholder="e.g. provider_rate_limited" className="min-w-0 flex-1 rounded border border-border-default bg-bg-primary px-2 py-1 text-xs" />
      <button type="button" disabled={busy || !classification.trim()} className="rounded border border-border-default px-2 py-1 text-xs" onClick={() => { const key = classification.trim(); void update({ ...value.autoReportByErrorType, [key]: false }).then(() => setClassification('')); }}>Disable report</button>
    </div>
    <div className="mt-2 space-y-1">{entries.map(([key, enabled]) => <div key={key} className="flex items-center justify-between rounded border border-border-muted px-2 py-1 text-xs"><span className="break-all">{key}</span><span className="flex items-center gap-2"><button type="button" disabled={busy} onClick={() => void update({ ...value.autoReportByErrorType, [key]: !enabled })}>{enabled ? 'Report' : 'Skip report'}</button><button type="button" disabled={busy} aria-label={`Remove ${key}`} onClick={() => { const next = { ...value.autoReportByErrorType }; delete next[key]; void update(next); }}>×</button></span></div>)}</div>
    {error && <p role="alert" className="mt-2 text-xs text-danger">{error}</p>}
  </section>;
}
