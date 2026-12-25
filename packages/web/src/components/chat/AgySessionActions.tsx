import type { useAgySettings } from '@/hooks/useAgySettings';
import { Button } from '@/components/ui/Button';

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
      {snapshot?.status === 'error' && snapshot.workerId && (
        <Button type="button" disabled={waiting || snapshot.turnBusy} onClick={() => void command()}>
          Refresh session settings
        </Button>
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
