// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vitest';
import type { AccountSnapshot } from '@/types/pluginPanels';
import { capturePanelScope, dedupeQuotaRequest, projectAccountDisplay, readCachedSnapshot,
  readPanelDisplay, resetPluginPanelRuntime, startListRequest, startPanelRead, writeCachedSnapshot, writePanelDisplay } from './pluginPanelRuntime';
import { useAutomationAuth } from '@/stores/automationStore';

beforeEach(() => {
  useAutomationAuth.setState({ authenticated: true, cacheContext: 'verified-a', loginGeneration: 0 });
  resetPluginPanelRuntime();
});

it('restores same-tab projections after runtime reset and isolates panel, app and login', () => {
  const scope = capturePanelScope('cc-switch-bridge', 'accounts');
  const value: AccountSnapshot = { app: 'codex', currentProviderId: null, observedAt: 100,
    revision: 99, providers: [], accounts: [], accountError: null };
  writeCachedSnapshot(scope, value);
  resetPluginPanelRuntime(true); // A reload loses module memory but keeps this tab's storage.
  expect(readCachedSnapshot(scope, 'codex')?.revision).toBeUndefined();
  expect(readCachedSnapshot(scope, 'codex')?.observedAt).toBe(100);
  expect(readCachedSnapshot(scope, 'claude')).toBeNull();
  expect(readCachedSnapshot(capturePanelScope('other', 'accounts'), 'codex')).toBeNull();
  useAutomationAuth.setState({ cacheContext: 'verified-b' });
  expect(readCachedSnapshot(scope, 'codex')).toBeNull();
  expect(readCachedSnapshot(capturePanelScope('cc-switch-bridge', 'accounts'), 'codex')).toBeNull();
  expect(sessionStorage.getItem('pan.plugin-panel-display.v1')).toBeNull();
});

it('rejects late list, quota and status reads after logout, including restoring the same context', async () => {
  const scope = capturePanelScope('cc-switch-bridge', 'accounts');
  let listDone!: (v: AccountSnapshot) => void;
  let quotaDone!: (v: never) => void;
  let statusDone!: (v: unknown) => void;
  const list = startListRequest(scope, 'codex', () => new Promise(resolve => { listDone = resolve; })).promise;
  const quota = dedupeQuotaRequest(scope, 'codex', 'a', () => new Promise(resolve => { quotaDone = resolve; })).promise;
  const status = startPanelRead(scope, 'rotation', () => new Promise(resolve => { statusDone = resolve; }));
  const checks = [expect(list).rejects.toThrow('登录已变化'), expect(quota).rejects.toThrow('登录已变化'), expect(status).rejects.toThrow('登录已变化')];
  useAutomationAuth.getState().clear();
  useAutomationAuth.setState({ authenticated: true, cacheContext: 'verified-a' });
  listDone({} as AccountSnapshot); quotaDone({} as never); statusDone({});
  await Promise.all(checks);
  writePanelDisplay(scope, 'rotation', { secret: 'late' });
  expect(sessionStorage.getItem('pan.plugin-panel-display.v1')).toBeNull();
});

it('does not fall back to an unverified browser identity and tolerates blocked or corrupt storage', () => {
  const scope = capturePanelScope('cc-switch-bridge', 'accounts');
  sessionStorage.setItem('pan.plugin-panel-display.v1', '{invalid');
  expect(readPanelDisplay(scope, 'rotation')).toBeNull();
  const blocked = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied'); });
  writePanelDisplay(scope, 'rotation', { enabled: false });
  expect(readPanelDisplay(scope, 'rotation')).toEqual({ enabled: false });
  blocked.mockRestore();
  useAutomationAuth.setState({ authenticated: true, cacheContext: null });
  writePanelDisplay(capturePanelScope('cc-switch-bridge', 'accounts'), 'rotation', { enabled: true });
  expect(readPanelDisplay(capturePanelScope('cc-switch-bridge', 'accounts'), 'rotation')).toBeNull();
});

it('persists only display fields and drops revisions, credentials and arbitrary diagnostics', () => {
  const snapshot = { app: 'codex', currentProviderId: 'synthetic', observedAt: 100, revision: 42,
    apiKey: 'secret-top', accountError: 'sensitive diagnostic',
    providers: [{ id: 'synthetic', name: 'Synthetic account', origin: 'https://user:secret@host',
      notes: 'secret-note', category: 'official', isCurrent: true, nonManualDisabled: false,
      apiKey: 'secret-provider', quota: { status: 'ok', available: true, queriedAt: 100,
        message: 'secret-diagnostic', token: 'secret-quota',
        tiers: [{ name: 'week', usedPercent: 20, resetsAt: null, extra: 'secret-tier' }],
        balances: [{ remaining: 2, unit: 'USD', extra: 'secret-balance' }] } }],
    accounts: [{ id: 'test-account', login: 'Synthetic label', isDefault: true, token: 'secret-account' }],
  } as unknown as AccountSnapshot;
  const display = projectAccountDisplay(snapshot);
  const json = JSON.stringify(display);
  expect(json).not.toContain('secret');
  expect(display.revision).toBeUndefined();
  expect(display.accountError).toBeNull();
  expect(display.providers[0]?.quota?.tiers[0]?.usedPercent).toBe(20);
  expect(display.accounts[0]?.login).toBe('Synthetic label');
  expect(projectAccountDisplay(display)).toEqual(display);
});
