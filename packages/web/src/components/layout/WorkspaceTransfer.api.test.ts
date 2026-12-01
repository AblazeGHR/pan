// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { commitWorkspacePackage, preflightWorkspacePackage, exportWorkspacePackage, ApiRequestError } from '@/services/api';
import { foregroundActivity } from '@/services/foregroundActivity';
import { useAutomationAuth } from '@/stores/automationStore';

afterEach(() => { vi.unstubAllGlobals(); useAutomationAuth.getState().clear(); });

it('does not hold foreground scheduling during a pending commit and retains ordinary user authorization', async () => {
  let release!: (response: Response) => void;
  const fetch = vi.fn((_url: string, _options?: RequestInit) => new Promise<Response>((resolve) => { release = resolve; }));
  vi.stubGlobal('fetch', fetch);
  useAutomationAuth.setState({ token: 'fixture-user-token', authenticated: true });
  const before = foregroundActivity().requests;
  const body = { package: { fixture: true }, choices: {}, expectedDigest: 'digest', operationId: 'wtx_0123456789abcdef', confirm: true as const };
  const pending = commitWorkspacePackage(body);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  expect(foregroundActivity().requests).toBe(before);
  const options = fetch.mock.calls[0]?.[1] as RequestInit;
  expect(options.credentials).toBe('same-origin');
  expect(options.headers).toMatchObject({ authorization: 'Bearer fixture-user-token', 'content-type': 'application/json' });
  expect(JSON.parse(String(options.body))).toEqual(body);
  release(new Response(JSON.stringify({ ok: true, status: 'committed' })));
  await expect(pending).resolves.toMatchObject({ ok: true });
});

it('keeps server preflight rejection details and surfaces administrator denial', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, preflightReady: false, issues: [{ code: 'unsupported_version', path: '$.schemaVersion', message: 'Invalid package version' }] })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ detail: 'User administration required' }), { status: 403 }));
  vi.stubGlobal('fetch', fetch);
  await expect(preflightWorkspacePackage({}, {})).resolves.toMatchObject({ ok: false, preflightReady: false, issues: [expect.objectContaining({ code: 'unsupported_version' })] });
  await expect(exportWorkspacePackage('ws-fixture')).rejects.toBeInstanceOf(ApiRequestError);
  expect(fetch).toHaveBeenLastCalledWith('/api/workspace-transfer/export', expect.objectContaining({ body: JSON.stringify({ workspaceId: 'ws-fixture', omitExternalReferences: false }) }));
});
