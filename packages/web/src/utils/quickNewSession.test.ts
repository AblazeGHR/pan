import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createQuickNewSession } from './quickNewSession';

const mocks = vi.hoisted(() => ({
  fetchAdapterConfig: vi.fn(),
  fetchCliStatus: vi.fn(),
  fetchNewSessionDefaults: vi.fn(),
  fetchSessionTemplates: vi.fn(),
  createNewSession: vi.fn(),
  getCreationWorkspaceIds: vi.fn(),
  activeWorkspaceId: 'ws-current' as string | null,
}));

vi.mock('@/services/api', () => ({
  fetchAdapterConfig: mocks.fetchAdapterConfig,
  fetchCliStatus: mocks.fetchCliStatus,
  fetchNewSessionDefaults: mocks.fetchNewSessionDefaults,
  fetchSessionTemplates: mocks.fetchSessionTemplates,
}));
vi.mock('@/stores/sessionStore', () => ({
  useSessionStore: { getState: () => ({
    sessions: [{ name: 'session-1' }],
    createNewSession: mocks.createNewSession,
  }) },
}));
vi.mock('@/stores/uiStore', () => ({
  useUIStore: { getState: () => ({ activeWorkspaceId: mocks.activeWorkspaceId }) },
}));
vi.mock('@/utils/creationWorkspace', () => ({
  getCreationWorkspaceIds: mocks.getCreationWorkspaceIds,
}));

describe('createQuickNewSession', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.activeWorkspaceId = 'ws-current';
    mocks.getCreationWorkspaceIds.mockImplementation(async (id) => id ? [id] : []);
    mocks.fetchNewSessionDefaults.mockResolvedValue(null);
    mocks.fetchCliStatus.mockResolvedValue({ adapters: [{ name: 'cbc', available: true }] });
    mocks.fetchSessionTemplates.mockResolvedValue([]);
    mocks.fetchAdapterConfig.mockResolvedValue({ executionModes: ['stream'] });
    mocks.createNewSession.mockResolvedValue({ id: 'created' });
  });

  it('applies all saved fields, the current Workspace, and the next automatic name', async () => {
    mocks.fetchNewSessionDefaults.mockResolvedValue({
      adapter: 'codex',
      sessionTemplate: 'review',
      workdir: 'D:\\work\\repo',
    });
    mocks.fetchCliStatus.mockResolvedValue({ adapters: [{ name: 'codex', available: true }] });
    mocks.fetchSessionTemplates.mockResolvedValue([{ name: 'review', adapter: 'codex' }]);

    await createQuickNewSession();

    expect(mocks.getCreationWorkspaceIds).toHaveBeenCalledWith('ws-current');
    expect(mocks.createNewSession).toHaveBeenCalledTimes(1);
    expect(mocks.createNewSession).toHaveBeenCalledWith('session-2', 'D:\\work\\repo', 'codex', 'review', {
      workspaceIds: ['ws-current'],
    });
  });

  it('ignores a retired saved output mode: no execution mode is selected or sent', async () => {
    // A config.json written before the Oneshot retirement may still carry
    // ``outputMode``. It must not change what gets created, and no mode may be
    // sent to the API (every Session runs as a stream Worker).
    mocks.fetchNewSessionDefaults.mockResolvedValue({ adapter: 'cbc', outputMode: 'oneshot', sessionTemplate: '', workdir: 'D:/work/repo' });
    await createQuickNewSession();
    expect(mocks.createNewSession).toHaveBeenCalledWith('session-2', 'D:/work/repo', 'cbc', undefined, {
      workspaceIds: ['ws-current'],
    });
    expect(mocks.fetchAdapterConfig).not.toHaveBeenCalled();
  });

  it('preserves direct-create defaults when no saved config exists', async () => {
    await createQuickNewSession();

    expect(mocks.createNewSession).toHaveBeenCalledTimes(1);
    expect(mocks.createNewSession).toHaveBeenCalledWith('session-2', undefined, undefined, undefined, {
      workspaceIds: ['ws-current'],
    });
    expect(mocks.fetchCliStatus).not.toHaveBeenCalled();
  });

  it('surfaces a defaults read failure without creating a Session', async () => {
    mocks.fetchNewSessionDefaults.mockRejectedValue(new Error('offline'));

    await expect(createQuickNewSession()).rejects.toThrow('offline');
    expect(mocks.createNewSession).not.toHaveBeenCalled();
  });

  it('surfaces a saved-config validation read failure without creating a Session', async () => {
    mocks.fetchNewSessionDefaults.mockResolvedValue({
      adapter: 'cbc', sessionTemplate: '', workdir: '',
    });
    mocks.fetchCliStatus.mockRejectedValue(new Error('CLI status unavailable'));

    await expect(createQuickNewSession()).rejects.toThrow('CLI status unavailable');
    expect(mocks.createNewSession).not.toHaveBeenCalled();
  });

  it.each([
    ['unavailable adapter', { adapter: 'gone', sessionTemplate: '', workdir: '' }, { adapters: [] }, [], 'adapter'],
    ['missing template', { adapter: 'cbc', sessionTemplate: 'gone', workdir: '' }, { adapters: [{ name: 'cbc', available: true }] }, [], 'Template'],
  ])('rejects a saved config with %s instead of creating with different settings', async (_label, defaults, cliStatus, templates, message) => {
    mocks.fetchNewSessionDefaults.mockResolvedValue(defaults);
    mocks.fetchCliStatus.mockResolvedValue(cliStatus);
    mocks.fetchSessionTemplates.mockResolvedValue(templates);

    await expect(createQuickNewSession()).rejects.toThrow(message);
    expect(mocks.createNewSession).not.toHaveBeenCalled();
  });

  it('does not issue duplicate creates when invoked again while defaults are loading', async () => {
    let resolveDefaults!: (value: null) => void;
    mocks.fetchNewSessionDefaults.mockImplementation(() => new Promise((resolve) => {
      resolveDefaults = resolve;
    }));
    const first = createQuickNewSession();
    const second = createQuickNewSession();
    expect(mocks.fetchNewSessionDefaults).toHaveBeenCalledTimes(1);
    expect(mocks.createNewSession).not.toHaveBeenCalled();

    resolveDefaults(null);
    await Promise.all([first, second]);
    expect(mocks.createNewSession).toHaveBeenCalledTimes(1);
  });
});
