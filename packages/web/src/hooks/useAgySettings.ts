import { useCallback, useEffect, useRef, useState } from 'react';
import { actionRequest } from '@/services/api';
import { wsClient } from '@/services/ws';
import { useSessionStore } from '@/stores/sessionStore';

export interface AgyOption {
  id: 'model' | 'thought_level' | 'mode';
  name: string;
  description?: string;
  currentValue: string;
  options: { value: string; name: string; description?: string }[];
}

interface Snapshot {
  status: 'unopened' | 'preview' | 'ready' | 'error';
  options: AgyOption[];
  pending: boolean;
  turnBusy: boolean;
  workerId?: string;
  generation?: number;
  connectionId?: string;
  revision?: number;
  error?: string;
  usage?: { used: number; size: number } | null;
  canFork?: boolean;
}

interface Receipt {
  outcome: 'confirmed' | 'cancelling' | 'cancelled' | 'rejected' | 'unknown';
  error: string;
}

function settingsPath(id: string) {
  return `sessions/${encodeURIComponent(id)}/agy-settings`;
}

function newRequestId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)),
    (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function useAgySettings(sessionId?: string) {
  const [record, setRecord] = useState<{ id: string; snapshot: Snapshot }>();
  const [notice, setNotice] = useState<{ id: string; text: string }>();
  const [localId, setLocalId] = useState('');
  const reads = useRef<AbortController | undefined>(undefined);
  const requests = useRef(new Map<string, string>());
  const isActive = useCallback(
    (id: string) => useSessionStore.getState().currentSessionId === id,
    [],
  );
  const refresh = useCallback(async () => {
    if (!sessionId || !isActive(sessionId)) return;
    reads.current?.abort();
    const current = new AbortController();
    reads.current = current;
    try {
      const snapshot = await actionRequest<Snapshot>(settingsPath(sessionId), 'GET', undefined, current.signal);
      if (!current.signal.aborted && isActive(sessionId)) setRecord({ id: sessionId, snapshot });
    } catch (error) {
      if (!current.signal.aborted && isActive(sessionId)) {
        setRecord(undefined);
        setNotice({ id: sessionId, text: (error as Error).message });
      }
    }
  }, [sessionId, isActive]);

  useEffect(() => {
    if (!sessionId) return;
    void refresh();
    const stops = ['agy.settings', 'worker.spawned', 'worker.restarted', 'worker.destroyed',
      'worker.crashed', 'worker.zombie', 'worker.status', 'open', 'resync_required'].map((type) => wsClient.on(type, (event) => {
      if (type === 'open' || type === 'resync_required' || event.sessionId === sessionId) void refresh();
    }));
    return () => {
      reads.current?.abort();
      stops.forEach((stop) => stop());
    };
  }, [sessionId, refresh]);

  const snapshot = record?.id === sessionId ? record?.snapshot : undefined;
  const isPending = () => !!sessionId && (requests.current.has(sessionId) || snapshot?.pending === true);
  const command = async (
    selection?: { configId: AgyOption['id']; value: string },
    reportError?: (message: string) => void,
  ) => {
    if (!sessionId || !isActive(sessionId) || isPending() || snapshot?.turnBusy) return false;
    if (selection && snapshot?.status !== 'ready' && snapshot?.status !== 'preview') return false;
    const requestId = newRequestId();
    const path = settingsPath(sessionId);
    requests.current.set(sessionId, requestId);
    setLocalId(requestId);
    setNotice(undefined);
    try {
      const body = selection ? {
        action: 'set', requestId, ...selection,
        workerId: snapshot?.workerId, generation: snapshot?.generation,
        connectionId: snapshot?.connectionId, revision: snapshot?.revision,
      } : { action: 'open', requestId };
      const result = await actionRequest<Receipt>(path, 'POST', body);
      if (isActive(sessionId) && result.error) {
        setNotice({ id: sessionId, text: result.error });
        reportError?.(result.error);
      }
      return result.outcome === 'confirmed';
    } catch (error) {
      if (isActive(sessionId)) {
        const text = `AGY settings request was not confirmed. ${(error as Error).message}`;
        setNotice({ id: sessionId, text });
        reportError?.(text);
      }
      return false;
    } finally {
      requests.current.delete(sessionId);
      setLocalId((id) => id === requestId ? '' : id);
      void refresh();
    }
  };

  const cancel = async () => {
    if (!sessionId || !isActive(sessionId)) return;
    const requestId = requests.current.get(sessionId);
    if (!requestId) return;
    try {
      const result = await actionRequest<Receipt>(settingsPath(sessionId), 'POST', { action: 'cancel', requestId });
      if (isActive(sessionId) && requests.current.get(sessionId) === requestId && result.error) {
        setNotice({ id: sessionId, text: result.error });
      }
    } catch (error) {
      if (isActive(sessionId)) setNotice({ id: sessionId, text: (error as Error).message });
    }
  };

  return {
    snapshot, isPending, command, cancel, refresh,
    canCancel: !!localId && !!sessionId && requests.current.get(sessionId) === localId && snapshot?.pending === true,
    notice: notice?.id === sessionId ? notice?.text : undefined,
  };
}
