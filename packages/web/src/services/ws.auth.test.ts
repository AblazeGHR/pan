// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { automationLogin, restoreAutomationSession, useAutomationAuth } from '@/stores/automationStore';
import { wsClient } from './ws';

class AuthSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  static latest: AuthSocket;
  readyState = AuthSocket.OPEN;
  onopen: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onmessage = null;
  onerror = null;
  constructor(_url: string) { AuthSocket.latest = this; }
  close() { this.readyState = 3; }
}
const settle = () => vi.dynamicImportSettled();
const login = () => useAutomationAuth.setState({ authenticated: true, token: null, expiresAt: 10000 });
const close = (code: number) => AuthSocket.latest.onclose!({ code });

beforeEach(() => { vi.stubGlobal('WebSocket', AuthSocket); login(); });
afterEach(async () => {
  wsClient.disconnect();
  await settle();
  useAutomationAuth.getState().clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe.each([4401, 4403])('WebSocket authentication close %i', (code) => {
  it('revokes the current login and does not reconnect', async () => {
    vi.useFakeTimers(); wsClient.connect();
    const socket = AuthSocket.latest;
    close(code); await settle();
    expect(useAutomationAuth.getState().authenticated).toBe(false);
    vi.advanceTimersByTime(60000);
    expect(AuthSocket.latest).toBe(socket);
  });
  it('cannot revoke a successor login while its old close callback settles', async () => {
    wsClient.connect(); close(code);
    useAutomationAuth.getState().clear(); login(); await settle();
    expect(useAutomationAuth.getState().authenticated).toBe(true);
  });
  it('ignores a queued close from a replaced physical socket', async () => {
    wsClient.connect();
    const queuedClose = AuthSocket.latest.onclose!;
    wsClient.reconnect();
    const successor = AuthSocket.latest;
    queuedClose({ code }); await settle();
    expect(useAutomationAuth.getState().authenticated).toBe(true);
    expect(AuthSocket.latest).toBe(successor);
    close(code); await settle();
    expect(useAutomationAuth.getState().authenticated).toBe(false);
  });
  it('ignores an old login close even before the physical socket is replaced', async () => {
    wsClient.connect(); useAutomationAuth.getState().clear(); login();
    close(code); await settle();
    expect(useAutomationAuth.getState().authenticated).toBe(true);
  });
  it('cannot revoke a successor on duplicate close delivery', async () => {
    wsClient.connect();
    const queuedClose = AuthSocket.latest.onclose!;
    close(code); await settle();
    expect(useAutomationAuth.getState().authenticated).toBe(false);
    login(); queuedClose({ code }); await settle();
    expect(useAutomationAuth.getState().authenticated).toBe(true);
  });
  it('still revokes the current login after its cookie lifetime is renewed', async () => {
    wsClient.connect();
    useAutomationAuth.setState({ expiresAt: 20000, sessionDays: 30 });
    close(code); await settle();
    expect(useAutomationAuth.getState().authenticated).toBe(false);
  });
  it('binds a repeated successful cookie login to a new authority', async () => {
    wsClient.connect();
    const oldSocket = AuthSocket.latest;
    const oldClose = oldSocket.onclose!;
    const original = useAutomationAuth.getState();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true, json: async () => ({ expiresIn: 3600 }),
    }));
    await automationLogin('synthetic-successor');
    expect(original).toMatchObject({ authenticated: true, token: null });
    expect(useAutomationAuth.getState()).toMatchObject({ authenticated: true, token: null });
    oldClose({ code }); await settle();
    expect(useAutomationAuth.getState().authenticated).toBe(true);
    expect(AuthSocket.latest).not.toBe(oldSocket);
    close(code); await settle();
    expect(useAutomationAuth.getState().authenticated).toBe(false);
  });
  it('revokes a new socket opened after repeated successful cookie login', async () => {
    wsClient.connect();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true, json: async () => ({ expiresIn: 3600 }),
    }));
    await automationLogin('synthetic-successor');
    wsClient.reconnect();
    close(code); await settle();
    expect(useAutomationAuth.getState().authenticated).toBe(false);
  });
  it('ignores a queued close after explicit disconnect', async () => {
    wsClient.connect();
    const queuedClose = AuthSocket.latest.onclose!;
    wsClient.disconnect(); queuedClose({ code }); await settle();
    expect(useAutomationAuth.getState().authenticated).toBe(true);
  });
});

it('advances identity only for successful login, not failed login, restore or expiry renewal', async () => {
  const generation = useAutomationAuth.getState().loginGeneration;
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 401 }));
  await expect(automationLogin('synthetic-invalid')).rejects.toThrow();
  expect(useAutomationAuth.getState().loginGeneration).toBe(generation);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true,
    json: async () => ({ authenticated: true, expiresAt: 200, sessionDays: 30 }) }));
  await restoreAutomationSession();
  useAutomationAuth.setState({ expiresAt: 300000 });
  expect(useAutomationAuth.getState().loginGeneration).toBe(generation);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ expiresIn: 3600 }) }));
  await automationLogin('synthetic-success');
  expect(useAutomationAuth.getState().loginGeneration).toBe(generation + 1);
  await automationLogin('synthetic-next-success');
  expect(useAutomationAuth.getState().loginGeneration).toBe(generation + 2);
});

it('retains normal reconnect and successful login behavior', async () => {
  vi.useFakeTimers(); wsClient.connect();
  const first = AuthSocket.latest;
  first.readyState = 3; close(1006); vi.advanceTimersByTime(2001);
  expect(AuthSocket.latest).not.toBe(first);
  expect(useAutomationAuth.getState().authenticated).toBe(true);
  useAutomationAuth.getState().clear();
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ expiresIn: 3600 }) }));
  await automationLogin('synthetic-only');
  expect(useAutomationAuth.getState().authenticated).toBe(true);
  expect(useAutomationAuth.getState().token).toBeNull();
});
