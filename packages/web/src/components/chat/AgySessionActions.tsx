import type { useAgySettings } from '@/hooks/useAgySettings';
import { Button } from '@/components/ui/Button';
import { useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { terminalRequest, type TerminalView } from '@/services/terminal';
import { useCapability } from '@/stores/platformStore';
import { useSessionStore } from '@/stores/sessionStore';
import { useUIStore } from '@/stores/uiStore';
import { TerminalSquare } from 'lucide-react';

export function AgyStandaloneTerminal({ sessionId, compact = false }: { sessionId: string; compact?: boolean }) {
  const supported = useCapability('terminal.native');
  const navigate = useNavigate();
  const launchPending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  if (!supported) return compact ? null : <p className="text-text-secondary">Pan Terminal is unavailable on this host.</p>;

  const launch = async () => {
    if (launchPending.current || useSessionStore.getState().currentSessionId !== sessionId || !window.confirm(
      'Open a separate official AGY terminal in this working directory? It starts a new conversation. Keep active Pan conversations in chat.',
    )) return;
    if (useSessionStore.getState().currentSessionId !== sessionId) return;
    launchPending.current = true;
    setBusy(true);
    setError('');
    try {
      const terminal = await terminalRequest<TerminalView>('/agy-standalone', { session_id: sessionId });
      if (useSessionStore.getState().currentSessionId === sessionId) {
        const query = new URLSearchParams({ agy: terminal.terminal_id, fromSession: sessionId });
        navigate(`/terminals?${query}`);
      }
    } catch (reason) {
      const code = (reason as Error).message;
      const message = code === 'agy-standalone-version-required'
        ? 'The separate terminal requires official AGY 1.6 or newer.'
        : `Could not open the separate AGY terminal (${code}).`;
      setError(message);
      if (compact) useUIStore.getState().showToast(message, 'error');
    } finally {
      launchPending.current = false;
      setBusy(false);
    }
  };

  if (compact) return (
    <Button type="button" title={error || undefined} disabled={busy} onClick={() => void launch()}>
      <TerminalSquare size={14} aria-hidden="true" /> Separate AGY Terminal
    </Button>
  );

  return (
    <div className="space-y-2 border-t border-border-muted pt-2">
      <p className="text-text-secondary">Start a separate AGY conversation in this working directory.</p>
      <Button disabled={busy} onClick={() => void launch()}>Open separate AGY Terminal</Button>
      {error && <p role="status" className="text-danger">{error}</p>}
    </div>
  );
}

export function AgyConnectionStatus({ state }: { state: ReturnType<typeof useAgySettings> }) {
  const { snapshot, notice, command, cancel, canCancel, refresh, isPending } = state;
  const waiting = isPending();
  const error = notice || snapshot?.error;
  return (
    <div className="space-y-2 text-xs">
      {error && <p role="status" className="text-danger">{error}</p>}
      {waiting && <p role="status" className="text-text-secondary">Waiting for AGY…</p>}
      {canCancel && <Button type="button" onClick={() => void cancel()}>Cancel settings request</Button>}
      {!snapshot && (error
        ? <Button type="button" onClick={() => void refresh()}>Refresh settings</Button>
        : <p role="status" className="text-text-secondary">Reading Session settings…</p>)}
      {snapshot && (snapshot.status === 'unopened' || snapshot.status === 'error') && (
        <>
          <p className="text-text-secondary">
            {snapshot.openBlockedReason ??
              'Connect to read the available models, effort and modes. If AGY requires sign-in, use the official CLI on the Pan host and connect again.'}
          </p>
          <Button type="button" disabled={waiting || snapshot.turnBusy || !!snapshot.openBlockedReason} onClick={() => void command()}>
            {snapshot.status === 'error' ? 'Reconnect AGY' : 'Connect to AGY'}
          </Button>
        </>
      )}
      {snapshot?.status === 'preview' && (
        <p className="text-text-secondary">Preview from AGY. Applying a setting opens the official conversation.</p>
      )}
      {snapshot?.status === 'ready' && snapshot.options.length === 0 && (
        <p role="status" className="text-text-secondary">AGY did not publish any settings for this Session.</p>
      )}
    </div>
  );
}
