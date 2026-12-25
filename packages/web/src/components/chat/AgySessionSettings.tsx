import type { AgyOption, useAgySettings } from '@/hooks/useAgySettings';
import { Button } from '@/components/ui/Button';
import { useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { terminalRequest, type TerminalView } from '@/services/terminal';
import { useCapability } from '@/stores/platformStore';
import { useSessionStore } from '@/stores/sessionStore';
import { branchSession } from '@/services/api';

const labels: Record<AgyOption['id'], string> = {
  model: 'Model', thought_level: 'Effort', mode: 'Mode',
};

function AgyStandaloneTerminal({ sessionId }: { sessionId: string }) {
  const supported = useCapability('terminal.native');
  const navigate = useNavigate();
  const launchPending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  if (!supported) return <p className="text-text-secondary">Pan Terminal is unavailable on this host.</p>;

  const launch = async () => {
    if (launchPending.current || !window.confirm(
      'Open a separate official AGY terminal in this working directory? It starts a new conversation. Keep active Pan conversations in chat.',
    )) return;
    launchPending.current = true;
    setBusy(true);
    setError('');
    try {
      const terminal = await terminalRequest<TerminalView>('/agy-standalone', { session_id: sessionId });
      if (useSessionStore.getState().currentSessionId === sessionId) {
        navigate(`/terminals?agy=${encodeURIComponent(terminal.terminal_id)}`);
      }
    } catch (reason) {
      const code = (reason as Error).message;
      setError(code === 'agy-standalone-version-required'
        ? 'The separate terminal requires official AGY 1.6 or newer.'
        : `Could not open the separate AGY terminal (${code}).`);
    } finally {
      launchPending.current = false;
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2 border-t border-border-muted pt-2">
      <p className="text-text-secondary">Start a separate AGY conversation in this working directory.</p>
      <Button disabled={busy} onClick={() => void launch()}>Open separate AGY Terminal</Button>
      {error && <p role="status" className="text-danger">{error}</p>}
    </div>
  );
}

export function AgySessionSettings({
  sessionId, state, onClose,
}: { sessionId: string; state: ReturnType<typeof useAgySettings>; onClose: () => void }) {
  const { snapshot, notice, command, cancel, canCancel, refresh, isPending } = state;
  const [forking, setForking] = useState(false);
  const [forkError, setForkError] = useState('');
  const busy = isPending();
  const disabled = busy || snapshot?.turnBusy || forking;
  const error = notice || snapshot?.error;

  const fork = async () => {
    if (!snapshot?.canFork || disabled) return;
    const store = useSessionStore.getState();
    const source = store.sessions.find((session) => session.id === sessionId);
    const name = window.prompt('Fork AGY Session name', `${source?.name || 'agy'}-branch`)?.trim();
    if (!name) return;
    setForking(true);
    setForkError('');
    try {
      const forked = await branchSession(sessionId, name, {
        workerId: snapshot.workerId, generation: snapshot.generation,
        connectionId: snapshot.connectionId, revision: snapshot.revision,
      });
      await store.loadSessions();
      if (useSessionStore.getState().currentSessionId === sessionId) {
        onClose();
        await store.selectSession(forked.id);
      }
    } catch (reason) {
      setForkError((reason as Error).message);
      void refresh();
    } finally {
      setForking(false);
    }
  };

  return (
    <section aria-label="AGY session settings" className="space-y-2 text-xs">
      {error && <p role="status" className="text-danger">{error}</p>}
      {forkError && <p role="status" className="text-danger">{forkError}</p>}
      {busy && <p role="status" className="text-text-secondary">Waiting for AGY…</p>}
      {canCancel && <Button onClick={() => void cancel()}>Cancel AGY settings request</Button>}
      {!snapshot && (
        error
          ? <Button onClick={() => void refresh()}>Refresh AGY settings</Button>
          : <p role="status" className="text-text-secondary">Reading Pan’s AGY settings…</p>
      )}
      {snapshot && (snapshot.status === 'unopened' || snapshot.status === 'error') && (
        <>
          <p className="text-text-secondary">
            Open AGY to read this Session’s available models, effort and modes. If needed, sign in with the official
            CLI on the Pan host.
          </p>
          <Button disabled={disabled} onClick={() => void command()}>
            {snapshot.status === 'error' ? 'Reconnect AGY settings' : 'Open AGY settings'}
          </Button>
        </>
      )}
      {(snapshot?.status === 'ready' || snapshot?.status === 'preview') && (
        <>
          {snapshot.status === 'preview' && (
            <p className="text-text-secondary">AGY preview. Choosing a value opens the official Session.</p>
          )}
          {snapshot.options.length === 0 && (
            <p role="status" className="text-text-secondary">AGY did not publish any settings for this Session.</p>
          )}
          {snapshot.options.map((option) => (
            <label key={option.id} className="block text-text-secondary">
              <span className="mb-1 block" title={option.description}>{labels[option.id]}</span>
              <select
                aria-label={labels[option.id]}
                value={option.currentValue}
                disabled={disabled}
                onChange={(event) => {
                  const value = event.target.value;
                  const choice = option.options.find((v) => v.value === value);
                  if (!choice) return;
                  if (option.id === 'mode' && !window.confirm(
                    `Change AGY mode to ${choice.name}?${choice.description ? `\n\n${choice.description}` : ''}`,
                  )) return;
                  void command({ configId: option.id, value });
                }}
                className="w-full rounded border border-border-default bg-bg-tertiary px-2 py-1 text-text-primary"
              >
                {option.options.map(({ value, name, description }) => (
                  <option key={value} value={value} title={description}>{name}</option>
                ))}
              </select>
            </label>
          ))}
          {snapshot.usage && (
            <p className="text-text-secondary">
              AGY context: {snapshot.usage.used.toLocaleString()} / {snapshot.usage.size.toLocaleString()} tokens
            </p>
          )}
          {snapshot.canFork && (
            <Button disabled={disabled} onClick={() => void fork()}>Fork AGY Session</Button>
          )}
        </>
      )}
      <AgyStandaloneTerminal sessionId={sessionId} />
    </section>
  );
}
