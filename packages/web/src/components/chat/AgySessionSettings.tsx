import type { AgyOption, useAgySettings } from '@/hooks/useAgySettings';
import { Button } from '@/components/ui/Button';

const labels: Record<AgyOption['id'], string> = {
  model: 'Model', thought_level: 'Effort', mode: 'Mode',
};

export function AgySessionSettings({ state }: { state: ReturnType<typeof useAgySettings> }) {
  const { snapshot, notice, command, cancel, canCancel, refresh, isPending } = state;
  const busy = isPending();
  const disabled = busy || snapshot?.turnBusy;
  const error = notice || snapshot?.error;

  return (
    <section aria-label="AGY session settings" className="space-y-2 text-xs">
      {error && <p role="status" className="text-danger">{error}</p>}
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
        </>
      )}
    </section>
  );
}
