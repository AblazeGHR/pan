import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { actionRequest } from '@/services/api';
import { wsClient } from '@/services/ws';
import { useSessionStore } from '@/stores/sessionStore';
import type { AdapterConfig, SessionRuntimeSettings } from '@/types';

const settingIds = { model: 'model', effort: 'thought_level', permissionMode: 'mode' } as const;
const BYPASS_MODE = 'bypass';
const BYPASS_LABEL = 'Bypass (--dangerously-skip-permissions)';
type RuntimeSetting = keyof typeof settingIds;

function projectSettings(snapshot?: SessionRuntimeSettings): AdapterConfig | null {
  if (snapshot?.status !== 'ready' && snapshot?.status !== 'preview') return null;
  const options = (key: RuntimeSetting) => snapshot.options.find((option) => option.id === settingIds[key]);
  const model = options('model');
  const effort = options('effort');
  const mode = options('permissionMode');
  const permissionModes = (mode?.options ?? []).map((choice) => ({ value: choice.value, label: choice.name }));
  if ((permissionModes.length > 0 || snapshot.bypassPermissions)
      && !permissionModes.some((entry) => entry.value === BYPASS_MODE)) {
    permissionModes.push({ value: BYPASS_MODE, label: BYPASS_LABEL });
  }
  const supportedSettings = (Object.keys(settingIds) as RuntimeSetting[]).filter((key) => (
    key === 'permissionMode' ? permissionModes.length > 0 : !!options(key)
  ));
  return {
    supportedSettings,
    models: model?.options.map((choice) => choice.value) ?? [],
    defaultModel: model?.currentValue ?? '',
    modelLabels: Object.fromEntries(model?.options.map((choice) => [choice.value, choice.name]) ?? []),
    effortValues: effort?.options.map((choice) => choice.value) ?? [],
    currentEffort: effort?.currentValue,
    effortLabels: Object.fromEntries(effort?.options.map((choice) => [choice.value, choice.name]) ?? []),
    permissionModes,
    defaultPermissionMode: snapshot.bypassPermissions ? BYPASS_MODE : (mode?.currentValue ?? ''),
    executionModes: ['stream'],
  };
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
  const [record, setRecord] = useState<{ id: string; snapshot: SessionRuntimeSettings }>();
  const [notice, setNotice] = useState<{ id: string; text: string }>();
  const [, renderRequests] = useReducer((version: number) => version + 1, 0);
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
      const snapshot = await actionRequest<SessionRuntimeSettings>(settingsPath(sessionId), 'GET', undefined, current.signal);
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
      'worker.crashed', 'worker.zombie', 'worker.status', 'queue.item_added', 'queue.item_removed',
      'queue.snapshot', 'open', 'resync_required'].map((type) => wsClient.on(type, (event) => {
      if (type === 'worker.status' && event.sessionId === sessionId) {
        setRecord((current) => (
          current?.id === sessionId
            ? { id: sessionId, snapshot: { ...current.snapshot, turnBusy: event.status === 'running' } }
            : current
        ));
      }
      if (type === 'open' || type === 'resync_required' || event.sessionId === sessionId) void refresh();
    }));
    return () => {
      reads.current?.abort();
      stops.forEach((stop) => stop());
    };
  }, [sessionId, refresh]);

  const snapshot = record?.id === sessionId ? record?.snapshot : undefined;
  const config = useMemo(() => projectSettings(snapshot), [snapshot]);
  const isPending = () => !!sessionId && (requests.current.has(sessionId) || snapshot?.pending === true);
  const command = async (
    selection?: { key: RuntimeSetting; value: string },
    reportError?: (message: string) => void,
  ) => {
    if (!sessionId || !isActive(sessionId) || isPending() || snapshot?.turnBusy || snapshot?.openBlockedReason) return false;
    if (selection && snapshot?.status !== 'ready' && snapshot?.status !== 'preview') return false;
    if (selection) {
      const option = snapshot?.options.find((entry) => entry.id === settingIds[selection.key]);
      if (!option || option.currentValue === selection.value
          || !option.options.some((entry) => entry.value === selection.value)) return false;
    }
    const requestId = newRequestId();
    const path = settingsPath(sessionId);
    requests.current.set(sessionId, requestId);
    renderRequests();
    setNotice(undefined);
    try {
      const result = selection
        ? await actionRequest<Receipt>(`sessions/${encodeURIComponent(sessionId)}`, 'PATCH', {
          [selection.key]: selection.value,
          runtimeSettings: {
            requestId, workerId: snapshot?.workerId, generation: snapshot?.generation,
            connectionId: snapshot?.connectionId, revision: snapshot?.revision,
            confirmMode: selection.key === 'permissionMode',
          },
          })
        : await actionRequest<Receipt>(path, 'POST', { action: 'open', requestId });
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
      await refresh();
      requests.current.delete(sessionId);
      renderRequests();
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
    snapshot, config, isPending, command, cancel, refresh,
    canCancel: !!sessionId && requests.current.has(sessionId) && snapshot?.pending === true,
    notice: notice?.id === sessionId ? notice?.text : undefined,
  };
}
