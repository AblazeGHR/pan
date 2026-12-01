import { create } from 'zustand';
import * as api from '@/services/api';
import { useWorkspaceStore } from '@/stores/workspaceStore';
import { useSessionStore } from '@/stores/sessionStore';
import type { Workspace } from '@/types';

type Phase = 'idle' | 'reading' | 'exporting' | 'checking' | 'committing' | 'unknown' | 'done';
interface TransferState {
  open: boolean;
  anchor: Workspace | null;
  mode: 'export' | 'import';
  phase: Phase;
  pkg: unknown;
  filename: string;
  choices: api.WorkspaceTransferChoices;
  preview: api.WorkspaceTransferResponse | null;
  reviewed: boolean;
  result: api.WorkspaceTransferResponse | null;
  request: api.WorkspaceTransferCommit | null;
  error: string;
  omitExport: boolean;
}

const initial: TransferState = {
  open: false, anchor: null, mode: 'export', phase: 'idle', pkg: undefined,
  filename: '', choices: {}, preview: null, reviewed: false, result: null, request: null, error: '', omitExport: false,
};

// Page-lifetime state, deliberately outside the responsive rail. Navigation,
// drawer dismissal and breakpoint remounts cannot lose a pending request or its
// original retry identity. No package/credentials are written to browser storage.
export const useWorkspaceTransfer = create<TransferState>(() => ({ ...initial }));
export const transferBusy = (phase: Phase) => ['reading', 'exporting', 'checking', 'committing'].includes(phase);
export const transferLocked = (phase: Phase) => transferBusy(phase) || phase === 'unknown';

export function openWorkspaceTransfer(anchor: Workspace) {
  const current = useWorkspaceTransfer.getState();
  if (current.anchor && (current.anchor.id === anchor.id || transferLocked(current.phase))) useWorkspaceTransfer.setState({ open: true });
  else useWorkspaceTransfer.setState({ ...initial, anchor, open: true });
}

export function resetWorkspaceTransfer() {
  const state = useWorkspaceTransfer.getState();
  if (!transferLocked(state.phase)) useWorkspaceTransfer.setState({ ...initial, anchor: state.anchor, open: true });
}

export function updateTransferChoices(choices: api.WorkspaceTransferChoices) {
  if (transferLocked(useWorkspaceTransfer.getState().phase)) return;
  useWorkspaceTransfer.setState({ choices, reviewed: false, result: null, request: null, phase: 'idle', error: '' });
}

const message = (e: unknown) => e instanceof Error ? e.message : String(e);

export async function readWorkspacePackage(file: File) {
  if (transferLocked(useWorkspaceTransfer.getState().phase)) return;
  useWorkspaceTransfer.setState({ phase: 'reading', preview: null, result: null, request: null, pkg: undefined, choices: {}, filename: file.name, error: '' });
  try {
    const pkg: unknown = JSON.parse(await file.text());
    useWorkspaceTransfer.setState({ pkg, phase: 'idle' });
    await checkWorkspacePackage();
  } catch (e) {
    useWorkspaceTransfer.setState({ phase: 'idle', error: `无法读取 JSON：${message(e)}` });
  }
}

export async function checkWorkspacePackage() {
  const state = useWorkspaceTransfer.getState();
  if (transferLocked(state.phase) || state.pkg === undefined) return;
  useWorkspaceTransfer.setState({ phase: 'checking', preview: null, result: null, request: null, error: '' });
  try {
    const preview = await api.preflightWorkspacePackage(state.pkg, state.choices);
    useWorkspaceTransfer.setState({ preview, reviewed: true, phase: 'idle' });
  } catch (e) {
    useWorkspaceTransfer.setState({ phase: 'idle', error: message(e) });
  }
}

export async function exportSelectedWorkspace() {
  const state = useWorkspaceTransfer.getState();
  if (transferLocked(state.phase) || !state.anchor) return;
  useWorkspaceTransfer.setState({ phase: 'exporting', error: '', result: null });
  try {
    const result = await api.exportWorkspacePackage(state.anchor.id, state.omitExport);
    useWorkspaceTransfer.setState({ result, phase: result.ok ? 'done' : 'idle' });
    if (!result.ok || result.package === undefined) return;
    const blob = new Blob([JSON.stringify(result.package, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `workspace-${state.anchor.id.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (e) {
    useWorkspaceTransfer.setState({ phase: 'idle', error: message(e) });
  }
}

export async function commitWorkspaceTransfer() {
  const state = useWorkspaceTransfer.getState();
  if (transferBusy(state.phase) || state.phase === 'done') return;
  let body = state.request;
  if (state.phase !== 'unknown') {
    if (!state.reviewed || !state.preview?.ok || !state.preview.preflightReady || !state.preview.plan?.packageDigest) return;
    // Capture exactly what was preflighted. Retry sends this same body, even
    // after a lost response; it must never invent another operation identity.
    try {
      // getRandomValues is available on ordinary HTTP as well as HTTPS;
      // randomUUID is restricted to secure contexts. Keep 128 bits of entropy.
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      const operationId = `wtx_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
      body = structuredClone({ package: state.pkg, choices: state.choices,
        expectedDigest: state.preview.plan.packageDigest, operationId, confirm: true as const });
    } catch (e) {
      useWorkspaceTransfer.setState({ phase: 'idle', request: null, error: `无法准备导入操作：${message(e)}。尚未提交，请重试。` });
      return;
    }
  }
  if (!body) return;
  useWorkspaceTransfer.setState({ phase: 'committing', request: body, error: '' });
  let result: api.WorkspaceTransferResponse;
  try {
    result = await api.commitWorkspacePackage(body);
  } catch (e) {
    useWorkspaceTransfer.setState({ phase: 'unknown', error: `提交结果尚未确认：${message(e)}。请重试原操作以核对结果。` });
    return;
  }
  if (!result.ok) {
    useWorkspaceTransfer.setState({ phase: 'idle', result, preview: null, error: result.error?.message || '服务器拒绝导入，请重新预检。' });
    return;
  }
  useWorkspaceTransfer.setState({ phase: 'done', result });
  // Preserve the confirmed receipt if refreshing fails. Never describe a
  // committed operation as failed and invite another import.
  const refresh = await Promise.allSettled([
    useWorkspaceStore.getState().loadWorkspaces(),
    useSessionStore.getState().loadSessions({ throwOnError: true }),
  ]);
  const workspaceError = useWorkspaceStore.getState().error;
  if (workspaceError || refresh.some((r) => r.status === 'rejected')) useWorkspaceTransfer.setState({ error: `导入已完成，列表刷新失败：${workspaceError || '请刷新列表'}` });
}
