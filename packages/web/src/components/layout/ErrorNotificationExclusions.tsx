import { settingsText } from '@/components/layout/settingsCatalog';
import { useEffect, useState } from 'react';
import { useAppSettingsStore } from '@/stores/appSettingsStore';
import { lockerRequest } from '@/views/lockerModel';

interface ErrorType { id: string; label: string }

/** Both entrances edit the same committed store value; failed writes change nothing. */
export function ErrorNotificationExclusions({ scope = '', illegal = false, collapsed = false }: { scope?: string; illegal?: boolean; collapsed?: boolean }) {
  const exclusions = useAppSettingsStore((s) => s.errorNotificationExclusions);
  const terminal = useAppSettingsStore((s) => s.terminalBehavior);
  const saveTerminal = useAppSettingsStore((s) => s.saveTerminalBehavior);
  const value = illegal ? { enabled: true, types: terminal.illegalByErrorType ?? [] } : exclusions;
  const save = useAppSettingsStore((s) => s.saveErrorNotificationExclusions);
  const [catalog, setCatalog] = useState<ErrorType[]>([]);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void lockerRequest<{ types: ErrorType[] }>('/api/notifications/error-types', 'GET', undefined, controller.signal)
      .then((result) => setCatalog(result.types))
      .catch((reason) => { if (!controller.signal.aborted) setError(String(reason)); });
    return () => controller.abort();
  }, []);
  const update = async (next: typeof value) => {
    setBusy(true); setError('');
    try { if (illegal) await saveTerminal({ ...terminal, illegalByErrorType: next.types }); else await save(next); }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not save exclusions'); }
    finally { setBusy(false); }
  };
  const filtered = catalog.filter((row) => `${row.label} ${row.id}`.toLowerCase().includes(query.trim().toLowerCase()));
  return <div data-testid={illegal ? "error-illegal-policy" : "error-notification-exclusions"} className="space-y-2 rounded border border-border-muted p-2 text-xs">
    {!illegal && <label className="flex items-center gap-2" data-settings-id={scope + 'error-notification-exclusions.1'}><input type="checkbox" checked={value.enabled} disabled={busy}
      onChange={(event) => { void update({ ...value, enabled: event.target.checked }); }} />{settingsText(scope + 'error-notification-exclusions.1')}</label>}
    {!illegal && <p className="text-[11px] text-text-secondary" data-settings-id={scope + 'error-notification-exclusions.2'}>{settingsText(scope + 'error-notification-exclusions.2')}</p>}
    <details open={!illegal && !collapsed || undefined} data-settings-id={illegal ? 'offline-error-policy' : scope + 'error-filter-disclosure'}>
      <summary className="cursor-pointer"><h3 className="inline text-xs font-semibold">{settingsText(illegal ? 'offline-error-policy' : 'error-filter-disclosure')}</h3><span className="ml-2 text-text-secondary">{value.types.length} selected</span></summary>
      {illegal && <p className="my-2 text-text-secondary">{settingsText('offline-error-policy.hint')}</p>}
    <input aria-label={settingsText(scope + 'error-notification-exclusions.3')} type="search" value={query} onChange={(event) => setQuery(event.target.value)}
      className="w-full rounded border border-border-default bg-bg-primary px-2 py-1" data-settings-id={scope + 'error-notification-exclusions.3'} />
    <p data-settings-id={scope + 'error-notification-exclusions.4'}>{value.types.length} {settingsText(scope + 'error-notification-exclusions.4')}{filtered.length} {settingsText(scope + 'error-notification-exclusions.5')}{catalog.length} {settingsText(scope + 'error-notification-exclusions.6')}</p>
    <div aria-label={settingsText(scope + 'error-notification-exclusions.7')} className="h-40 overflow-y-auto space-y-1" style={{ height: 160, overflowY: 'auto' }} data-settings-id={scope + 'error-notification-exclusions.7'}>
      {filtered.map((row) => <label key={row.id} className="flex items-start gap-2 py-1 break-all">
        <input type="checkbox" disabled={busy} checked={value.types.includes(row.id)} onChange={(event) => {
          void update({ ...value, types: event.target.checked ? [...value.types, row.id] : value.types.filter((id) => id !== row.id) });
        }} />{row.label}
      </label>)}
      {!filtered.length && <p data-settings-id={scope + 'error-notification-exclusions.8'}>{settingsText(scope + 'error-notification-exclusions.8')}</p>}
    </div>
    </details>
    {error && <p role="alert" className="text-danger">{error}</p>}
  </div>;
}
