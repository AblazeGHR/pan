// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { WorkspaceTransfer } from './WorkspaceTransfer';
import { useWorkspaceTransfer as store, openWorkspaceTransfer, updateTransferChoices,
  checkWorkspacePackage, commitWorkspaceTransfer, readWorkspacePackage, exportSelectedWorkspace } from './workspaceTransferState';
import { useWorkspaceStore } from '@/stores/workspaceStore';
import { useSessionStore } from '@/stores/sessionStore';
import * as api from '@/services/api';

vi.mock('@/services/api', async (original) => ({ ...await original<typeof api>(),
  exportWorkspacePackage: vi.fn(), preflightWorkspacePackage: vi.fn(), commitWorkspacePackage: vi.fn(),
}));
const initial = store.getState();
const workspace = { id: 'ws-menu', name: 'Menu workspace', order: null };
const pkg = { workspace: { id: 'ws-package', name: 'Package workspace' }, sessions: [{ id: 'ses-a', name: 'SessionA' }] };
const preview: api.WorkspaceTransferResponse = { ok: true, preflightReady: true, canCommit: false, issues: [], plan: { mode: 'preserve', packageDigest: 'server-digest' } };
const file = (value: unknown) => ({ name: 'package.json', text: async () => JSON.stringify(value) }) as File;

beforeEach(() => {
  vi.clearAllMocks();
  store.setState({ ...initial }, true);
  vi.spyOn(useWorkspaceStore.getState(), 'loadWorkspaces').mockResolvedValue();
  vi.spyOn(useSessionStore.getState(), 'loadSessions').mockResolvedValue();
  vi.mocked(api.preflightWorkspacePackage).mockResolvedValue(preview);
  vi.mocked(api.commitWorkspacePackage).mockResolvedValue({ ok: true, status: 'committed', workspaceId: 'ws-package' });
  openWorkspaceTransfer(workspace);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('Workspace metadata transfer', () => {
  it('generates a 16-byte hex operation identity without randomUUID and reuses it on original retry', async () => {
    const getRandomValues = vi.fn((bytes: Uint8Array) => {
      expect(bytes).toHaveLength(16);
      bytes.set(Array.from({ length: 16 }, (_, i) => i));
      return bytes;
    });
    vi.stubGlobal('crypto', { getRandomValues });
    await readWorkspacePackage(file(pkg));
    vi.mocked(api.commitWorkspacePackage).mockRejectedValueOnce(new Error('lost response'));
    await expect(commitWorkspaceTransfer()).resolves.toBeUndefined();
    const original = structuredClone(store.getState().request);
    expect(original?.operationId).toBe('wtx_000102030405060708090a0b0c0d0e0f');
    expect(store.getState().phase).toBe('unknown');
    await commitWorkspaceTransfer();
    expect(getRandomValues).toHaveBeenCalledTimes(1);
    expect(api.commitWorkspacePackage).toHaveBeenNthCalledWith(2, original);
    expect(store.getState().phase).toBe('done');
  });

  it('shows identity generation failure without submitting or losing the reviewed plan', async () => {
    vi.stubGlobal('crypto', { getRandomValues: () => { throw new Error('random source unavailable'); } });
    store.setState({ mode: 'import' });
    await readWorkspacePackage(file(pkg));
    render(<WorkspaceTransfer />);
    await act(async () => { await expect(commitWorkspaceTransfer()).resolves.toBeUndefined(); });
    expect(screen.getByRole('alert').textContent).toContain('无法准备导入操作');
    expect(api.commitWorkspacePackage).not.toHaveBeenCalled();
    expect(store.getState().phase).toBe('idle');
    expect(store.getState().request).toBeNull();
    expect(store.getState().reviewed).toBe(true);
  });

  it('uses backend defaults, exact package/digest, and read-only preflightReady convention', async () => {
    await readWorkspacePackage(file(pkg));
    expect(api.preflightWorkspacePackage).toHaveBeenCalledWith(pkg, {});
    await commitWorkspaceTransfer();
    expect(api.commitWorkspacePackage).toHaveBeenCalledWith({ package: pkg, choices: {}, expectedDigest: 'server-digest', operationId: expect.stringMatching(/^wtx_[0-9a-f]{32}$/), confirm: true });
    expect(vi.mocked(api.commitWorkspacePackage).mock.calls[0]?.[0]).not.toHaveProperty('workspaceId');
    expect(useWorkspaceStore.getState().loadWorkspaces).toHaveBeenCalledTimes(1);
    expect(useSessionStore.getState().loadSessions).toHaveBeenCalledWith({ throwOnError: true });
  });

  it('invalidates confirmation whenever choices change and shows old issues until rechecked', async () => {
    await readWorkspacePackage(file(pkg));
    updateTransferChoices({ conflict: 'new_ids', names: { workspace: 'Chosen' } });
    await commitWorkspaceTransfer();
    expect(api.commitWorkspacePackage).not.toHaveBeenCalled();
    expect(store.getState().reviewed).toBe(false);
    await checkWorkspacePackage();
    await commitWorkspaceTransfer();
    expect(api.commitWorkspacePackage).toHaveBeenCalledWith(expect.objectContaining({ choices: { conflict: 'new_ids', names: { workspace: 'Chosen' } } }));
  });

  it('keeps pending work across dismissal and prevents duplicate submits and edits', async () => {
    await readWorkspacePackage(file(pkg));
    let finish!: (result: api.WorkspaceTransferResponse) => void;
    vi.mocked(api.commitWorkspacePackage).mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const pending = commitWorkspaceTransfer();
    store.setState({ open: false });
    updateTransferChoices({ conflict: 'overwrite' });
    await commitWorkspaceTransfer();
    openWorkspaceTransfer({ ...workspace, id: 'ws-other' });
    expect(store.getState().anchor?.id).toBe('ws-menu');
    expect(store.getState().choices).toEqual({});
    expect(api.commitWorkspacePackage).toHaveBeenCalledTimes(1);
    finish({ ok: true, status: 'committed' });
    await pending;
    expect(store.getState().phase).toBe('done');
  });

  it('retries an unknown outcome with the original immutable request and operationId', async () => {
    await readWorkspacePackage(file(pkg));
    vi.mocked(api.commitWorkspacePackage).mockRejectedValueOnce(new Error('lost response'));
    await commitWorkspaceTransfer();
    const original = structuredClone(store.getState().request);
    expect(store.getState().phase).toBe('unknown');
    await checkWorkspacePackage();
    updateTransferChoices({ conflict: 'overwrite' });
    await commitWorkspaceTransfer();
    expect(api.preflightWorkspacePackage).toHaveBeenCalledTimes(1);
    expect(api.commitWorkspacePackage).toHaveBeenNthCalledWith(2, original);
    expect(store.getState().phase).toBe('done');
  });

  it('blocks invalid JSON, blocked plans and rejected commits without reporting success', async () => {
    await readWorkspacePackage({ name: 'bad.json', text: async () => '{' } as File);
    expect(api.preflightWorkspacePackage).not.toHaveBeenCalled();
    expect(store.getState().error).toContain('JSON');
    vi.mocked(api.preflightWorkspacePackage).mockResolvedValueOnce({ ok: true, preflightReady: false, issues: [{ code: 'blocked', path: '$', message: 'Blocked' }] });
    await readWorkspacePackage(file(pkg));
    await commitWorkspaceTransfer();
    expect(api.commitWorkspacePackage).not.toHaveBeenCalled();
    await checkWorkspacePackage();
    vi.mocked(api.commitWorkspacePackage).mockResolvedValueOnce({ ok: false, error: { code: 'preflight_stale', path: '$', message: 'Changed target' } });
    await commitWorkspaceTransfer();
    expect(store.getState().preview).toBeNull();
    expect(store.getState().phase).toBe('idle');
    expect(useWorkspaceStore.getState().loadWorkspaces).not.toHaveBeenCalled();
  });

  it('retains confirmed success if refreshing the session list fails', async () => {
    await readWorkspacePackage(file(pkg));
    vi.mocked(useSessionStore.getState().loadSessions).mockRejectedValueOnce(new Error('refresh unavailable'));
    await commitWorkspaceTransfer();
    expect(store.getState().result?.ok).toBe(true);
    expect(store.getState().phase).toBe('done');
    expect(store.getState().error).toContain('刷新失败');
  });

  it('exports only the menu workspace with external omission off by default', async () => {
    vi.mocked(api.exportWorkspacePackage).mockResolvedValue({ ok: false, issues: [{ code: 'external_reference', path: '$', message: 'External' }] });
    await exportSelectedWorkspace();
    expect(api.exportWorkspacePackage).toHaveBeenCalledWith('ws-menu', false);
    expect(store.getState().phase).toBe('idle');
    openWorkspaceTransfer({ id: 'ws-other', name: 'Other', order: null });
    await exportSelectedWorkspace();
    expect(api.exportWorkspacePackage).toHaveBeenLastCalledWith('ws-other', false);
  });

  it('renders backend plan and required dependency/rename choices without selecting a disposition', async () => {
    vi.mocked(api.preflightWorkspacePackage).mockResolvedValue({ ...preview, preflightReady: false,
      issues: [{ code: 'model_unavailable', path: '$.sessions[0].model', message: 'Missing cached model' }] });
    store.setState({ mode: 'import' });
    await readWorkspacePackage(file(pkg));
    render(<WorkspaceTransfer />);
    expect((screen.getByRole('button', { name: '确认导入工作区' }) as HTMLButtonElement).disabled).toBe(true);
    const dependency = screen.getByLabelText('依赖处理 · ses-a:model');
    expect((dependency as HTMLSelectElement).value).toBe('');
    fireEvent.change(dependency, { target: { value: 'disable' } });
    expect(store.getState().choices.dependencies).toEqual({ 'ses-a:model': 'disable' });
    fireEvent.change(screen.getByLabelText('冲突处理'), { target: { value: 'new_ids' } });
    expect((screen.getByLabelText('工作区名称') as HTMLInputElement).value).toBe('Package workspace');
    expect(screen.getByText(/选择已更改/)).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '重新预检' })); });
    expect(api.preflightWorkspacePackage).toHaveBeenLastCalledWith(pkg, { conflict: 'new_ids', dependencies: { 'ses-a:model': 'disable' } });
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    expect(screen.getByRole('button', { name: /工作区迁移/ })).toBeTruthy();
  });

  it('keeps conflict controls recoverable after the server returns a cancelled plan', async () => {
    store.setState({ mode: 'import', pkg, choices: { conflict: 'cancel' },
      preview: { ok: false, preflightReady: false, plan: null, issues: [{ code: 'cancelled', path: '$.choices.conflict', message: 'Cancelled' }] } });
    render(<WorkspaceTransfer />);
    fireEvent.change(screen.getByLabelText('冲突处理'), { target: { value: 'preserve' } });
    expect(store.getState().choices.conflict).toBe('preserve');
    await act(checkWorkspacePackage);
    expect((screen.getByRole('button', { name: '确认导入工作区' }) as HTMLButtonElement).disabled).toBe(false);
  });
});
