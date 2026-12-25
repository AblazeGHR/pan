import { beginForegroundRequest, foregroundActivity, subscribeForegroundActivity } from './foregroundActivity';

/** Read one canonical body, before display-time Markdown link projection. */
export async function fetchSessionMessageText(sessionId: string, messageId: string): Promise<string> {
  const data = await request<{
    ok?: boolean; sessionId?: string; message?: { messageId?: string; content?: string };
  }>(`/api/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}`);
  if (!data.ok || data.sessionId !== sessionId || data.message?.messageId !== messageId
      || typeof data.message.content !== 'string') {
    throw new Error('Message body is unavailable');
  }
  return data.message.content;
}
import type {
  Session,
  SessionUsageView,
  CodexQuotaProjection,
  ApiSessionsResponse,
  ApiSessionResponse,
  ApiSessionHistoryResponse,
  ApiHistorySearchResponse,
  ApiGenericResponse,
  ApiDelayedRestartResponse,
  AdapterConfig,
  ApiConfigResponse,
  ApiDataCatalogResponse,
  ApiDataRetentionResponse,
  ApiConfigReloadResponse,
  ApiModelsResponse,
  ApiCodexRefreshOfficialModelsResponse,
  ApiWorkerSettingsUpdateResponse,
  ApiAdaptersResponse,
  ApiCliStatusResponse,
  ApiBatchDeleteResponse,
  SessionTemplate,
  ApiSessionTemplatesResponse,
  ApiSessionTemplateTargetsResponse,
  ApiSessionTemplateSaveResponse,
  SessionTemplateManifestTarget,
  SessionTemplateSaveInput,
  PanAccess,
  PluginBinding,
  CbcProject,
  CbcSessionItem,
  KimiWorkspace,
  KimiSessionItem,
  OpencodeSessionItem,
  CodexSessionItem,
  SettingsBody,
  WorkerItem,
  ApiWorkerListResponse,
  ApiFsListResponse,
  ApiFsReadResponse,
  ApiFsWriteResponse,
  ApiFsGenericResponse,
  FsEntry,
  ApiClaimResponse,
  ApiSessionOrderResponse,
  ApiSessionPinResponse,
  ApiSessionUnreadAckResponse,
  ApiSessionUnreadActionResponse,
  ApiReapplyUnreadRecordingResponse,
  ApiWorkspacesResponse,
  ApiWorkspaceResponse,
  ApiWorkspaceOrderResponse,
  Workspace,
  ApiReportSubscribeResponse,
  ApiReadonlyResponse,
  ApiSessionReportToManagerResponse,
  ApiSessionManualReportResponse,
  ApiSessionMsgBridgeResponse,
  ApiQqContactsResponse,
  ApiQqChannelsResponse,
  ApiQqSubscribeResponse,
  QqContact,
  QqChannelInfo,
  McpServerInfo,
  ApiMcpServersResponse,
  AgentQueueItem,
  ApiSessionQueueResponse,
  ApiRemoteStatusResponse,
  ApiRemoteRestartResponse,
  ApiMainRestartStatusResponse,
  ApiMainRestartResponse,
  ApiMainExitStatusResponse,
  ApiMainExitResponse,
  ApiSessionLifecyclePreferences,
  ApiSessionLegalStateSyncResult,
  ApiStartupRecoveryRecord,
  ApiStartupRecoveryClaimResponse,
  ApiStartupRecoveryChoice,
  ApiHealthResponse,
  AttachmentRef,
  MessagePart,
  RewindScope,
  ApiRewindResponse,
  ApiRewindJobStatus,
  ScheduledTask,
  ScheduledTaskInput,
  ScheduledTaskPatch,
  SchedulerStatus,
  SchedulerApiError,
  SchedulerNextFire,
  TaskRun,
  ApiScheduledTasksResponse,
  ApiScheduledTaskResponse,
  ApiTaskRunsResponse,
  ApiSchedulerNextResponse,
  ApiSchedulerStatusResponse,
  ApiSchedulerActionResponse,
} from '@/types';
import type {
  Job,
  JobCreateInput,
  JobKindMeta,
  JobPatchInput,
  JobRunRecord,
} from '@/types/jobs';
import type { ActionRegistry } from '@/types/actions';

const BASE = '/api';

export class ApiRequestError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiRequestError';
    this.status = status;
  }
}

/** An explicit application rejection, distinct from an unconfirmed transport outcome. */
export class SubmissionRejectedError extends Error {}

export interface DirectoryEntry {
  name: string;
  path: string;
  isDirectory: boolean;
}

export interface DirectoryListResponse {
  current: string;
  parent: string | null;
  entries: DirectoryEntry[];
}

export interface DirectoryCreateResponse {
  ok: true;
  path: string;
}

export interface SessionAttachmentUploadResponse {
  ok: boolean;
  /** Compatibility alias; new UI labels use displayName. */
  filename: string;
  /** Stable opaque server reference; currently the storage filename. */
  attachmentId?: string;
  displayName?: string;
  storageFilename?: string;
  href?: string;
  /** Legacy absolute storage path, never used as the Markdown label. */
  path: string;
  size: number;
}

export interface ServerFileAttachmentResponse extends AttachmentRef {
  ok: boolean;
  path: string;
  size: number;
}

/** Optional navigation work yields to real reads without a startup timer. */
function waitForForeground(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
  if (foregroundActivity().requests === 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const cleanup = () => { unsubscribe(); signal?.removeEventListener('abort', abort); };
    const abort = () => { cleanup(); reject(new DOMException('Aborted', 'AbortError')); };
    const check = () => { if (foregroundActivity().requests === 0) { cleanup(); resolve(); } };
    const unsubscribe = subscribeForegroundActivity(check);
    signal?.addEventListener('abort', abort, { once: true });
    check();
  });
}

async function request<T>(url: string, options?: RequestInit, background = false): Promise<T> {
  const protectedPath = url.startsWith('/api/');
  const authStore = protectedPath ? (await import('@/stores/automationStore')).useAutomationAuth : null;
  const auth = authStore?.getState();
  if (protectedPath) options = { ...options, credentials: 'same-origin', headers: {
    ...options?.headers, ...(auth?.token ? { Authorization: `Bearer ${auth.token}` } : {}),
  } };
  const finish = background ? () => {} : beginForegroundRequest();
  try { return await requestBody<T>(url, options, background); }
  catch (error) {
    if (error instanceof ApiRequestError && error.status === 401 && authStore?.getState() === auth) auth?.clear();
    throw error;
  }
  finally { finish(); }
}

export function actionRequest<T>(path = '', method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
  return request<T>('/api/' + path, { method, signal, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}

export async function fetchPluginPanels(): Promise<import('@/types/pluginPanels').PluginPanel[]> {
  const data = await request<{ panels: import('@/types/pluginPanels').PluginPanel[] }>('/api/plugins/panels');
  return data.panels;
}

const localPanelPath = (plugin: string, panel: string) =>
  `/api/plugin-panels/${encodeURIComponent(plugin)}/${encodeURIComponent(panel)}`;

export async function fetchLocalPluginPanels(): Promise<import('@/types/pluginPanels').LocalPluginPanel[]> {
  const data = await request<{ panels: import('@/types/pluginPanels').LocalPluginPanel[] }>('/api/plugin-panels');
  return data.panels;
}

/** The build command is declared by the plugin manifest; this request only
 *  names the panel and can never supply one. */
export function buildLocalPluginPanel(plugin: string, panel: string) {
  return request<import('@/types/pluginPanels').LocalPluginPanel>(localPanelPath(plugin, panel) + '/build',
    { method: 'POST' });
}

export function setLocalPluginPanelEnabled(plugin: string, panel: string, enabled: boolean) {
  return request<import('@/types/pluginPanels').LocalPluginPanel>(
    localPanelPath(plugin, panel) + (enabled ? '/enable' : '/disable'), { method: 'POST' });
}

export function unbuildLocalPluginPanel(plugin: string, panel: string) {
  return request<import('@/types/pluginPanels').LocalPluginPanel>(localPanelPath(plugin, panel) + '/unbuild',
    { method: 'POST' });
}

/** A panel action failure that kept a stable host-provided code. */
export class PluginPanelError extends Error {
  readonly code?: string;

  constructor(message: string, code?: string) {
    super(message);
    this.name = 'PluginPanelError';
    this.code = code;
  }
}

/** Host errors may carry `{"ok":false,"error":{"code","message"}}` JSON; keep
 *  the code so callers can react to a known condition instead of matching
 *  broad message text. Plain-text errors remain plain failures. */
export function pluginPanelFailure(text: string): PluginPanelError {
  try {
    const payload = JSON.parse(text) as { error?: { code?: unknown; message?: unknown } };
    const code = payload?.error?.code;
    const message = payload?.error?.message;
    if (typeof code === 'string' && code) {
      return new PluginPanelError(typeof message === 'string' && message ? message : text, code);
    }
  } catch {
    // Not structured; keep the original text below.
  }
  return new PluginPanelError(text);
}

export async function invokePluginPanel<T>(plugin: string, panel: string, action: string,
  args: Record<string, unknown>, requestId?: string): Promise<T> {
  const result = await request<{ isError?: boolean; structuredContent?: T; content?: { type: string; text?: string }[] }>(
    `/api/plugins/${encodeURIComponent(plugin)}/panels/${encodeURIComponent(panel)}/actions/${encodeURIComponent(action)}`,
    { method: 'POST', body: JSON.stringify({ arguments: args, ...(requestId ? { requestId } : {}) }) });
  if (result.isError || result.structuredContent === undefined) {
    throw pluginPanelFailure(result.content?.find((item) => item.type === 'text')?.text || '插件未返回有效结果');
  }
  return result.structuredContent;
}

async function requestBody<T>(url: string, options?: RequestInit, background = false): Promise<T> {
  // Authorization adds headers to formerly headerless JSON requests. Merge
  // defaults after spreading options so authentication cannot erase JSON type.
  const headers = new Headers({ 'Content-Type': 'application/json' });
  new Headers(options?.headers).forEach((value, key) => headers.set(key, value));
  const res = await fetch(url, {
    ...options,
    headers: Object.fromEntries(headers),
  });
  if (!res.ok) {
    let detail = '';
    try {
      const body = (await res.json()) as { detail?: unknown; error?: unknown };
      const candidate = body.detail ?? body.error;
      if (typeof candidate === 'string' && candidate.trim()) detail = candidate.trim();
    } catch {
      // Some error responses are empty or not JSON; retain the HTTP status below.
    }
    const status = res.statusText ? `HTTP ${res.status}: ${res.statusText}` : `HTTP ${res.status}`;
    throw new ApiRequestError(res.status, detail ? `${status}: ${detail}` : status);
  }
  if (!background) {
    if (url.includes('/navigation?')) {
      const text = await res.text();
      await waitForForeground(options?.signal ?? undefined);
      const started = performance.now();
      const value = JSON.parse(text) as T;
      performance.clearMeasures('message-navigation-decode');
      performance.measure('message-navigation-decode', { start: started, end: performance.now() });
      return value;
    }
    return res.json() as Promise<T>;
  }
  // Bound speculative decode work, including decompressed responses. A
  // foreground request may abort this read before JSON.parse starts.
  const reader = res.body?.getReader();
  if (!reader) throw new Error('No speculative history response body');
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let bytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (options?.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > 512 * 1024) throw new Error('Speculative history byte budget exceeded');
      chunks.push(decoder.decode(chunk.value, { stream: true }));
    }
    chunks.push(decoder.decode());
    if (options?.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    return JSON.parse(chunks.join('')) as T;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export interface QqGatewayPlugin {
  id: string;
  name: string;
  channel: string;
  wsUrl: string;
  cwd: string;
  command: string[];
  autoStart: boolean;
  running: boolean;
  endpointReachable: boolean;
  installed: boolean;
  tokenConfigured: boolean;
}

export interface QqGatewayPluginsResponse {
  plugins: QqGatewayPlugin[];
  selected: string;
  manifestPath: string;
  legacyMultiChannel: boolean;
  legacyChannelCount: number;
  snowlumaAccounts: SnowLumaAccount[];
}

export interface SnowLumaAccount {
  bot_uin: string;
  ws_url: string;
}

export const fetchQqGatewayPlugins = () =>
  request<QqGatewayPluginsResponse>(`${BASE}/settings/qq-plugins`);

export const selectQqGatewayPlugin = (id: string) =>
  request<{ ok: boolean; requiresPanRestart: boolean }>(`${BASE}/settings/qq-plugins/${encodeURIComponent(id)}/select`, { method: 'POST' });

export const startQqGatewayPlugin = (id: string) =>
  request<{ ok: boolean }>(`${BASE}/settings/qq-plugins/${encodeURIComponent(id)}/start`, { method: 'POST' });

export const stopQqGatewayPlugin = (id: string) =>
  request<{ ok: boolean }>(`${BASE}/settings/qq-plugins/${encodeURIComponent(id)}/stop`, { method: 'POST' });

export const setQqGatewayPluginAutostart = (id: string, enabled: boolean) =>
  request<{ ok: boolean }>(`${BASE}/settings/qq-plugins/${encodeURIComponent(id)}/autostart`, {
    method: 'PUT', body: JSON.stringify({ enabled }),
  });

export const setQqGatewayPluginToken = (id: string, token: string) =>
  request<{ ok: boolean; requiresPanRestart: boolean }>(`${BASE}/settings/qq-plugins/${encodeURIComponent(id)}/token`, {
    method: 'PUT', body: JSON.stringify({ token }),
  });

export const setSnowLumaAccounts = (accounts: SnowLumaAccount[]) =>
  request<{ ok: boolean; requiresPanRestart: boolean }>(`${BASE}/settings/qq-plugins/snowluma/accounts`, {
    method: 'PUT', body: JSON.stringify({ accounts }),
  });

export async function fetchDirectories(path?: string, includeFiles = false): Promise<DirectoryListResponse> {
  const params = new URLSearchParams();
  if (path) params.set('path', path);
  if (includeFiles) params.set('include_files', 'true');
  const query = params.toString() ? `?${params.toString()}` : '';
  return request<DirectoryListResponse>(`${BASE}/directories${query}`);
}

export async function createDirectory(path: string): Promise<DirectoryCreateResponse> {
  const data = await request<DirectoryCreateResponse | { ok: false; error?: string }>(`${BASE}/directories`, {
    method: 'POST',
    body: JSON.stringify({ path }),
  });
  if (!data.ok) throw new Error(data.error || '目录创建失败');
  return data as DirectoryCreateResponse;
}

export async function uploadSessionAttachment(
  sessionId: string,
  file: File,
  onProgress?: (loaded: number, total: number) => void,
  signal?: AbortSignal,
): Promise<SessionAttachmentUploadResponse> {
  const finishRequest = beginForegroundRequest();
  return new Promise<SessionAttachmentUploadResponse>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', abort);
      callback();
    };
    const abort = () => {
      xhr.abort();
      finish(() => reject(new Error('附件上传已取消')));
    };
    xhr.open('POST', `${BASE}/sessions/${encodeURIComponent(sessionId)}/attachments`);
    xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
    xhr.setRequestHeader('X-Filename', encodeURIComponent(file.name));
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress?.(event.loaded, event.total);
    };
    xhr.onload = () => {
      let data: Partial<SessionAttachmentUploadResponse> & { detail?: string } = {};
      try {
        data = JSON.parse(xhr.responseText || '{}');
      } catch {
        // The status text below is more useful than exposing a JSON parse error.
      }
      if (xhr.status < 200 || xhr.status >= 300 || !data.ok || !data.path) {
        finish(() => reject(new Error(data.detail || `HTTP ${xhr.status}: ${xhr.statusText}`)));
        return;
      }
      finish(() => {
        onProgress?.(data.size ?? file.size, data.size ?? file.size);
        resolve(data as SessionAttachmentUploadResponse);
      });
    };
    xhr.onerror = () => finish(() => reject(new Error('附件上传失败，请检查网络连接')));
    xhr.onabort = () => finish(() => reject(new Error('附件上传已取消')));
    if (signal?.aborted) {
      finish(() => reject(new Error('附件上传已取消')));
      return;
    }
    signal?.addEventListener('abort', abort, { once: true });
    try {
      xhr.send(file);
    } catch (error) {
      finish(() => reject(error instanceof Error ? error : new Error(String(error))));
    }
  }).finally(finishRequest);
}

export type NativePickerStatus = 'selected' | 'cancelled' | 'failed' | 'timeout' | 'busy' | 'unavailable';

export interface NativePickerResult {
  status: NativePickerStatus;
  paths: string[];
}

/** Register an existing server-side file without sending a client path back in
 * the message protocol. Directories are rejected by the server in phase 1. */
export async function pickNativeServerFiles(sessionId: string, directory: string) {
  return request<NativePickerResult>(
    `${BASE}/sessions/${encodeURIComponent(sessionId)}/attachments/native-picker`,
    { method: 'POST', body: JSON.stringify({ directory }), signal: AbortSignal.timeout(100_000) },
  );
}

/** Pick one folder before a Session exists (New Session workdir).
 *
 * Uses the same native picker singleton as the attachment route in directory
 * mode, so the gate, timeout and cleanup behavior are identical. The local API
 * boundary is the one the picker dialog already browses with
 * (`GET /api/directories`): no Session is created to authorize the request, and
 * the returned path still goes through the normal New Session validation. This
 * entry is directory-only; the server rejects file mode (the attachment flow
 * stays the only way to pick files).
 */
export async function pickNativeServerDirectory(directory: string) {
  return request<NativePickerResult>(`${BASE}/native-picker`, {
    method: 'POST',
    body: JSON.stringify({ directory, mode: 'directories' }),
    signal: AbortSignal.timeout(100_000),
  });
}

export async function registerServerFileAttachment(
  sessionId: string,
  path: string,
): Promise<ServerFileAttachmentResponse> {
  const data = await request<ServerFileAttachmentResponse | { ok?: false; detail?: string }>(
    `${BASE}/sessions/${encodeURIComponent(sessionId)}/attachments/from-server-file`,
    { method: 'POST', body: JSON.stringify({ path }) },
  );
  if (!data.ok) throw new Error('detail' in data ? data.detail || '服务端附件注册失败' : '服务端附件注册失败');
  return data as ServerFileAttachmentResponse;
}

// ── Sessions ──

export async function fetchSessions(summary = false): Promise<Session[]> {
  const url = summary ? `${BASE}/sessions?summary=1` : `${BASE}/sessions`;
  const data = await request<ApiSessionsResponse>(url);
  if (data.error) throw new Error(data.error);
  return data.sessions || [];
}

export type SessionFetchView = 'metadata' | 'full';

/**
 * Session metadata is the default UI read. The legacy full response remains
 * available explicitly for callers that need history/raw payloads.
 */
export async function fetchSession(
  id: string,
  view: SessionFetchView = 'metadata',
  signal?: AbortSignal,
): Promise<Session> {
  const query = view === 'metadata' ? '?view=metadata' : '';
  const data = await request<ApiSessionResponse>(`${BASE}/sessions/${id}${query}`, { signal });
  if (data.error) throw new Error(data.error);
  return data;
}

export async function markSessionSafelyOffline(
  id: string,
): Promise<ApiSessionLegalStateSyncResult> {
  return request<ApiSessionLegalStateSyncResult>(
    `${BASE}/sessions/${encodeURIComponent(id)}/legality/mark-safe-offline`,
    { method: 'POST' },
  );
}

export async function markSessionIllegal(
  id: string,
): Promise<ApiSessionLegalStateSyncResult> {
  return request<ApiSessionLegalStateSyncResult>(
    `${BASE}/sessions/${encodeURIComponent(id)}/legality/mark-illegal`,
    { method: 'POST' },
  );
}

export async function fetchSessionUsage(id: string, signal?: AbortSignal): Promise<SessionUsageView> {
  const data = await request<SessionUsageView>(`${BASE}/sessions/${encodeURIComponent(id)}/usage`, { signal });
  if (data.ok === false) throw new Error(data.error?.message || 'Failed to load session usage');
  return data;
}

/** Refresh account-scoped Codex quota separately from persisted Session usage. */
export async function fetchCodexQuota(id: string, signal?: AbortSignal): Promise<CodexQuotaProjection> {
  const data = await request<CodexQuotaProjection & { error?: { message?: string } }>(
    `${BASE}/codex/quota?session_id=${encodeURIComponent(id)}`,
    { signal },
  );
  if (data.ok === false) throw new Error(data.error?.message || 'Failed to refresh Codex quota');
  return data;
}

export async function fetchSessionHistory(
  id: string,
  before: number = 0,
  limit: number = 50,
  signal?: AbortSignal,
  searchJump = false,
  background = false,
): Promise<ApiSessionHistoryResponse> {
  const data = await request<ApiSessionHistoryResponse>(
    `${BASE}/sessions/${id}/history?before=${before}&limit=${limit}${searchJump ? '&searchJump=true' : ''}`,
    background ? { signal, priority: 'low' } : { signal },
    background,
  );
  if (data.error) throw new Error(data.error);
  return data;
}

/** Compact navigation pages contain no full conversation bodies or attachments. */
export async function fetchSessionNavigation(id: string, before = 0, limit = 500, signal?: AbortSignal): Promise<ApiSessionHistoryResponse> {
  await waitForForeground(signal);
  const data = await requestBody<ApiSessionHistoryResponse>(`${BASE}/sessions/${id}/navigation?before=${before}&limit=${limit}`, { signal, priority: 'low' });
  if (data.error) throw new Error(data.error);
  return data;
}

export async function fetchHistorySearch(
  query: string,
  limit = 50,
  cursor?: string,
  signal?: AbortSignal,
  options?: {
    sessionId?: string;
    roles?: import('@/types').HistorySearchRole[];
    countMode?: 'messages' | 'content';
    matchIndex?: number;
    viewportStart?: number;
    viewportEnd?: number;
    messageId?: string;
    prepareLegacy?: boolean;
  },
): Promise<ApiHistorySearchResponse> {
  const params = new URLSearchParams({
    q: query,
    limit: String(Math.min(100, Math.max(1, Math.floor(Number.isFinite(limit) ? limit : 50)))),
  });
  if (cursor) params.set('cursor', cursor);
  if (options?.sessionId) params.set('sessionId', options.sessionId);
  if (options?.roles) params.set('roles', options.roles.join(','));
    if (options?.countMode) params.set('countMode', options.countMode);
    if (options?.sessionId && options.countMode === 'content' && !cursor && options.prepareLegacy !== false) params.set('prepareLegacy', 'true');
  if (options?.matchIndex !== undefined) params.set('matchIndex', String(options.matchIndex));
  if (options?.viewportStart !== undefined) params.set('viewportStart', String(options.viewportStart));
  if (options?.viewportEnd !== undefined) params.set('viewportEnd', String(options.viewportEnd));
  if (options?.messageId) params.set('messageId', options.messageId);
  return request<ApiHistorySearchResponse>(`${BASE}/history/search?${params.toString()}`, { signal });
}

export interface HistorySearchPreparation {
  result: ApiHistorySearchResponse;
  completed: number;
  total: number;
  done: boolean;
  failedSessions: string[];
}

export async function prepareHistorySearch(
  query: string, roles: import('@/types').HistorySearchRole[], limit: number,
  signal: AbortSignal, onProgress: (event: HistorySearchPreparation) => void,
): Promise<void> {
  const finish = beginForegroundRequest();
  try { await prepareHistorySearchBody(query, roles, limit, signal, onProgress); }
  finally { finish(); }
}

async function prepareHistorySearchBody(
  query: string, roles: import('@/types').HistorySearchRole[], limit: number,
  signal: AbortSignal, onProgress: (event: HistorySearchPreparation) => void,
): Promise<void> {
  const response = await fetch(`${BASE}/history/search/prepare`, {
    method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ q: query, roles: roles.join(','), limit }),
  });
  if (!response.ok) {
    let detail = '';
    try {
      const body = await response.json() as { detail?: unknown; error?: { message?: unknown } };
      const candidate = body.detail ?? body.error?.message;
      if (typeof candidate === 'string') detail = candidate;
    } catch { /* An older server or reverse proxy may return an HTML error. */ }
    const status = `HTTP ${response.status}`;
    const message = response.status === 404 || response.status === 405
      ? `Old-history preparation is unavailable on this server (${status}). Check that the updated backend is running and the request is routed to it. Results are incomplete.`
      : `Old-history preparation failed (${status})${detail ? `: ${detail}` : '.'} Results are incomplete. Retry search.`;
    throw new ApiRequestError(response.status, message);
  }
  if (!response.body) throw new Error('Search preparation stream is unavailable.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  let completed = false;
  try {
    while (true) {
      const chunk = await reader.read();
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      pending += decoder.decode(chunk.value, { stream: !chunk.done });
      let end: number;
      while ((end = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, end);
        pending = pending.slice(end + 1);
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        if (event.error) throw new ApiRequestError(event.error.status, event.error.message);
        if (!event.result || typeof event.done !== 'boolean') throw new Error('Invalid search preparation event.');
        completed = event.done;
        onProgress(event);
      }
      if (chunk.done) break;
    }
    if (!completed) throw new Error('Search preparation interrupted; results are incomplete.');
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export async function rewindSessionHistory(
  sessionId: string,
  messageId: string,
  scope: RewindScope,
): Promise<ApiRewindResponse> {
  const data = await request<ApiRewindResponse>(
    `${BASE}/sessions/${encodeURIComponent(sessionId)}/history/${encodeURIComponent(messageId)}/rewind`,
    { method: 'POST', body: JSON.stringify({ scope }) },
  );
  if (!data.ok) {
    const error = typeof data.error === 'string' ? data.error : data.error?.message;
    throw new Error(error || '撤回失败');
  }
  return data;
}

export async function fetchRewindJobStatus(
  sessionId: string,
  jobId: string,
): Promise<ApiRewindJobStatus> {
  const data = await request<ApiRewindJobStatus>(
    `${BASE}/sessions/${encodeURIComponent(sessionId)}/rewind/${encodeURIComponent(jobId)}`,
  );
  if (!data.ok) {
    const error = typeof data.error === 'string' ? data.error : data.error?.message;
    throw new Error(error || '撤回状态查询失败');
  }
  return data;
}

export interface CreateSessionSettings {
  prepareAgySettings?: boolean;
  nativeControl?: boolean;
  model?: string;
  permissionMode?: string;
  alwaysThinkingEnabled?: boolean;
  effort?: string;
  outputMode?: string;
  modelContextWindow?: number;
  modelAutoCompactTokenLimit?: number;
  systemPrompt?: string;
  mcpServers?: string[];
  pluginBindings?: PluginBinding[];
  panAccess?: PanAccess;
  workspaceIds?: string[];
}

export async function createSession(
  name: string,
  workdir?: string | null,
  adapter?: string,
  sessionTemplate?: string,
  settings?: CreateSessionSettings,
): Promise<Session> {
  const body: Record<string, unknown> = { name, adapter: adapter || 'cbc' };
  if (workdir) body.workdir = workdir;
  if (sessionTemplate) body.sessionTemplate = sessionTemplate;
  if (settings?.prepareAgySettings) body.prepareAgySettings = true;
  if (typeof settings?.nativeControl === 'boolean')
    body.nativeControl = settings.nativeControl;
  // Per-adapter settings (backend _create_session applies them). Sent only
  // when provided so the server-side adapter default still applies otherwise.
  if (settings?.model) body.model = settings.model;
  if (settings?.permissionMode) body.permissionMode = settings.permissionMode;
  if (typeof settings?.alwaysThinkingEnabled === 'boolean')
    body.alwaysThinkingEnabled = settings.alwaysThinkingEnabled;
  if (settings?.effort) body.effort = settings.effort;
  if (settings?.outputMode) body.outputMode = settings.outputMode;
  if (settings?.modelContextWindow !== undefined)
    body.modelContextWindow = settings.modelContextWindow;
  if (settings?.modelAutoCompactTokenLimit !== undefined)
    body.modelAutoCompactTokenLimit = settings.modelAutoCompactTokenLimit;
  if (settings?.systemPrompt !== undefined) body.systemPrompt = settings.systemPrompt;
  if (settings?.mcpServers !== undefined) body.mcpServers = settings.mcpServers;
  if (settings?.pluginBindings !== undefined) body.pluginBindings = settings.pluginBindings;
  if (settings?.panAccess !== undefined) body.panAccess = settings.panAccess;
  if (settings?.workspaceIds !== undefined)
    body.workspaceIds = settings.workspaceIds;
  const data = await request<ApiSessionResponse>(`${BASE}/sessions`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
  if (data.error) throw new Error(data.error);
  return data;
}

export async function fetchSessionTemplates(): Promise<SessionTemplate[]> {
  const data = await request<ApiSessionTemplatesResponse>(`${BASE}/session-templates`);
  if (data.error) throw new Error(data.error);
  return data.sessionTemplates || [];
}

export async function fetchSessionTemplateTargets(): Promise<SessionTemplateManifestTarget[]> {
  const data = await request<ApiSessionTemplateTargetsResponse>(`${BASE}/session-templates/targets`);
  if (data.error) throw new Error(data.error);
  return data.manifestTargets || [];
}

export async function saveSessionTemplate(input: SessionTemplateSaveInput): Promise<void> {
  const data = await request<ApiSessionTemplateSaveResponse>(`${BASE}/session-templates`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
  if (data.error || data.ok !== true) {
    throw new Error(data.error || 'Session Template 保存失败');
  }
}

export interface NewSessionDefaults {
  adapter: string;
  outputMode: string;
  sessionTemplate: string;
  workdir: string;
  pluginBindings?: PluginBinding[];
}

export async function fetchNewSessionDefaults(): Promise<NewSessionDefaults | null> {
  const data = await request<{ defaults?: NewSessionDefaults | null }>(`${BASE}/new-session-defaults`);
  return data.defaults ?? null;
}

export async function saveNewSessionDefaults(
  defaults: NewSessionDefaults,
): Promise<NewSessionDefaults> {
  const data = await request<{ defaults?: NewSessionDefaults; error?: string }>(
    `${BASE}/new-session-defaults`,
    { method: 'PUT', body: JSON.stringify(defaults) },
  );
  if (data.error || !data.defaults) throw new Error(data.error || 'Failed to save New Session defaults');
  return data.defaults;
}

export async function fetchMcpServers(signal?: AbortSignal): Promise<McpServerInfo[]> {
  const data = await request<ApiMcpServersResponse>(`${BASE}/mcp/servers`, { signal });
  // `loaded: false` means the manifest isn't loaded yet — return empty rather
  // than throwing, so the modal can show an explanatory empty state.
  if (!data.loaded) return [];
  return data.servers || [];
}

export async function patchSession(id: string, settings: SettingsBody): Promise<Session> {
  const data = await request<ApiSessionResponse>(`${BASE}/sessions/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(settings),
  });
  if (data.error) throw new Error(data.error);
  return data;
}

export async function deleteSession(id: string): Promise<ApiGenericResponse> {
  const data = await request<ApiGenericResponse>(`${BASE}/sessions/${id}`, {
    method: 'DELETE',
  });
  if (data.error) throw new Error(data.error);
  return data;
}

export async function batchDeleteSessions(
  sessionIds: string[],
  cascadeSessionIds: string[] = [],
): Promise<ApiBatchDeleteResponse> {
  const data = await request<ApiBatchDeleteResponse>(`${BASE}/sessions/batch-delete`, {
    method: 'POST',
    body: JSON.stringify({ sessionIds, cascadeSessionIds }),
  });
  if (data.error) throw new Error(data.error);
  return data;
}

export async function renameSession(id: string, name: string): Promise<ApiGenericResponse> {
  const data = await request<ApiGenericResponse>(`${BASE}/sessions/${id}/rename`, {
    method: 'POST',
    body: JSON.stringify({ name }),
  });
  if (data.error) throw new Error(data.error);
  return data;
}

export interface HandoffOptions {
  handoffPrompt: string;
  targetSessionId?: string;
  copySettings?: boolean;
  adapter?: string;
  overrideOriginalPrompt?: boolean;
  originalPrompt?: string;
}

export async function handoffSession(id: string, options: HandoffOptions): Promise<{
  ok: boolean; session: Session; archivedSession: Session;
}> {
  const data = await request<{ ok: boolean; session: Session; archivedSession: Session; error?: string }>(
    `${BASE}/sessions/${id}/handoff`, { method: 'POST', body: JSON.stringify(options) },
  );
  if (data.error) throw new Error(data.error);
  return data;
}

export async function branchSession(
  id: string,
  name: string,
  agyRuntime?: { workerId?: string; generation?: number; connectionId?: string; revision?: number },
): Promise<Session> {
  const data = await request<ApiSessionResponse>(`${BASE}/sessions/${id}/branch`, {
    method: 'POST',
    body: JSON.stringify({ name, agyRuntime }),
  });
  if (data.error) throw new Error(data.error);
  return data;
}

// ── Agent queue (session.queue_pending, normalized) ──

export type SessionQueueItems = AgentQueueItem[] & {
  queueRevision?: number;
  agentReportsPaused?: boolean;
  queuePaused?: boolean;
};

function attachQueueSnapshot(items: AgentQueueItem[], data: ApiSessionQueueResponse): SessionQueueItems {
  Object.defineProperty(items, 'queueRevision', { value: data.queueRevision, enumerable: false });
  Object.defineProperty(items, 'agentReportsPaused', { value: data.agentReportsPaused, enumerable: false });
  Object.defineProperty(items, 'queuePaused', { value: data.queuePaused, enumerable: false });
  return items as SessionQueueItems;
}

function queueResponseError(error: ApiSessionQueueResponse['error'], fallback: string): string {
  return typeof error === 'string' ? error : error?.message || fallback;
}

export async function fetchSessionQueue(sessionId: string): Promise<SessionQueueItems> {
  const data = await request<ApiSessionQueueResponse>(`${BASE}/sessions/${sessionId}/queue`);
  if (data.error) throw new Error(queueResponseError(data.error, 'Could not load queue'));
  return attachQueueSnapshot(data.items || [], data);
}

export async function setSessionQueuePaused(sessionId: string, paused: boolean): Promise<SessionQueueItems> {
  const data = await request<ApiSessionQueueResponse>(
    `${BASE}/sessions/${sessionId}/queue/paused`,
    { method: 'PATCH', body: JSON.stringify({ paused }) },
  );
  if (data.ok === false || data.error) {
    throw new Error(queueResponseError(data.error, 'Could not update queue pause state'));
  }
  return attachQueueSnapshot(data.items || [], data);
}

export async function steerSessionQueueItem(sessionId: string, itemId: string, expectedRevision: number): Promise<void> {
  const data = await request<ApiSessionQueueResponse>(
    `${BASE}/sessions/${sessionId}/queue/${encodeURIComponent(itemId)}/steer`,
    { method: 'POST', body: JSON.stringify({ expectedRevision }) },
  );
  if (data.ok !== true || data.error) {
    throw new Error(queueResponseError(data.error, 'Queue Steer was not confirmed'));
  }
}

export async function setSessionAgentReportsPaused(
  sessionId: string,
  paused: boolean,
): Promise<SessionQueueItems> {
  const data = await request<ApiSessionQueueResponse>(
    `${BASE}/sessions/${sessionId}/queue/reports-paused`,
    { method: 'PATCH', body: JSON.stringify({ paused }) },
  );
  if (data.ok === false || data.error) {
    throw new Error(queueResponseError(data.error, 'Could not update report pause state'));
  }
  return attachQueueSnapshot(data.items || [], data);
}

export async function setSessionQueueItemLocked(
  sessionId: string,
  itemId: string,
  locked: boolean,
): Promise<SessionQueueItems> {
  const data = await request<ApiSessionQueueResponse>(
    `${BASE}/sessions/${sessionId}/queue/${encodeURIComponent(itemId)}/lock`,
    { method: 'PATCH', body: JSON.stringify({ locked }) },
  );
  if (data.ok === false || data.error) {
    throw new Error(queueResponseError(data.error, 'Queue item lock update failed'));
  }
  return attachQueueSnapshot(data.items || [], data);
}

export async function setSessionQueueItemsLocked(
  sessionId: string,
  locked: boolean,
): Promise<SessionQueueItems> {
  const data = await request<ApiSessionQueueResponse>(
    `${BASE}/sessions/${sessionId}/queue/locks`,
    { method: 'PATCH', body: JSON.stringify({ locked }) },
  );
  if (data.ok === false || data.error) {
    throw new Error(queueResponseError(data.error, 'Queue locks update failed'));
  }
  return attachQueueSnapshot(data.items || [], data);
}

export async function enqueueSessionMessage(
  sessionId: string,
  text: string,
  clientMessageId: string,
  parts?: MessagePart[],
  locked = false,
): Promise<{
  item: AgentQueueItem;
  items?: AgentQueueItem[];
  queueRevision?: number;
  agentReportsPaused?: boolean;
  queuePaused?: boolean;
  duplicate?: boolean;
}> {
  const data = await request<{
    ok?: boolean;
    item?: AgentQueueItem;
    items?: AgentQueueItem[];
    queueRevision?: number;
    agentReportsPaused?: boolean;
  queuePaused?: boolean;
    duplicate?: boolean;
    error?: { message?: string } | string;
  }>(`${BASE}/sessions/${sessionId}/queue`, {
    method: 'POST',
    body: JSON.stringify({ text, clientMessageId, ...(parts ? { parts } : {}), ...(locked ? { locked: true } : {}) }),
  });
  if (!data.ok || !data.item) {
    const error = typeof data.error === 'string' ? data.error : data.error?.message;
    if (data.ok === false || data.error) throw new SubmissionRejectedError(error || '消息尚未入队');
    throw new Error('消息入队回执不完整，结果未确认');
  }
  return {
    item: data.item,
    items: data.items,
    queueRevision: data.queueRevision,
    agentReportsPaused: data.agentReportsPaused,
    queuePaused: data.queuePaused,
    duplicate: data.duplicate,
  };
}

export async function updateSessionQueueItem(
  sessionId: string,
  itemId: string,
  text: string,
  expectedRevision?: number,
  editToken?: string,
  /** New attachment references only; the server resolves every other field
   *  from the Session attachment registry. */
  parts?: Array<{ type: 'attachment'; attachmentId: string }>,
  composerParts?: Array<{ type: 'text'; text: string } | { type: 'attachment'; attachmentId: string; occurrenceId: string }>,
): Promise<Omit<ApiSessionQueueResponse, 'error'> & {
  item?: AgentQueueItem;
  error?: { code?: string; message?: string } | string;
}> {
  const data = await request<Omit<ApiSessionQueueResponse, 'error'> & {
    item?: AgentQueueItem;
    error?: { code?: string; message?: string } | string;
  }>(`${BASE}/sessions/${sessionId}/queue/${itemId}`, {
    method: 'PATCH',
    body: JSON.stringify({ text, expectedRevision, editToken, ...(composerParts ? { composerParts } : parts?.length ? { parts } : {}) }),
  });
  if (data.ok === false || data.error) {
    const error = typeof data.error === 'string' ? data.error : data.error?.message;
    throw new Error(error || '队列项更新失败');
  }
  return data;
}

export async function acquireSessionQueueItemEdit(
  sessionId: string,
  itemId: string,
  editToken: string,
  expectedRevision?: number,
  includeBody = false,
): Promise<{
  expiresAt: number;
  text?: string;
  bodyFormat?: 'text' | 'json' | 'parts';
  revision?: number;
}> {
  const data = await request<{
    ok?: boolean;
    expiresAt?: number;
    text?: string;
    bodyFormat?: 'text' | 'json' | 'parts';
    revision?: number;
    error?: { message?: string } | string;
  }>(`${BASE}/sessions/${sessionId}/queue/${itemId}/edit`, {
    method: 'POST',
    body: JSON.stringify({ editToken, expectedRevision, includeBody }),
  });
  if (!data.ok || typeof data.expiresAt !== 'number') {
    const error = typeof data.error === 'string' ? data.error : data.error?.message;
    throw new Error(error || '无法锁定正在编辑的队列消息');
  }
  if (includeBody && (typeof data.text !== 'string' || typeof data.revision !== 'number'
      || !['text', 'json', 'parts'].includes(data.bodyFormat || ''))) {
    throw new Error('编辑接口未返回完整正文；为避免覆盖预览内容，已停止编辑');
  }
  return { expiresAt: data.expiresAt, text: data.text, bodyFormat: data.bodyFormat, revision: data.revision };
}

export async function releaseSessionQueueItemEdit(
  sessionId: string,
  itemId: string,
  editToken: string,
): Promise<void> {
  const data = await request<{
    ok?: boolean;
    error?: { message?: string } | string;
  }>(`${BASE}/sessions/${sessionId}/queue/${itemId}/edit/release`, {
    method: 'POST',
    body: JSON.stringify({ editToken }),
  });
  if (!data.ok) {
    const error = typeof data.error === 'string' ? data.error : data.error?.message;
    throw new Error(error || '无法释放队列消息编辑锁');
  }
}

export async function deleteSessionQueueItem(
  sessionId: string,
  itemId: string,
): Promise<Omit<ApiGenericResponse, 'error'> & {
  error?: { code?: string; message?: string } | string;
}> {
  const data = await request<Omit<ApiGenericResponse, 'error'> & {
    ok?: boolean;
    error?: { code?: string; message?: string } | string;
  }>(
    `${BASE}/sessions/${sessionId}/queue/${itemId}`,
    { method: 'DELETE' },
  );
  if (data.ok === false || data.error) {
    const error = typeof data.error === 'string' ? data.error : data.error?.message;
    throw new Error(error || 'Delete failed');
  }
  return data;
}

export async function retrySessionQueueItem(
  sessionId: string,
  itemId: string,
): Promise<Omit<ApiSessionQueueResponse, 'error'> & {
  item?: AgentQueueItem;
  error?: { code?: string; message?: string } | string;
}> {
  // Kept for API compatibility; the server restores the same queue identity
  // when the local CLI hand-off failed or was interrupted.
  const data = await request<Omit<ApiSessionQueueResponse, 'error'> & {
    item?: AgentQueueItem;
    error?: { code?: string; message?: string } | string;
  }>(
    `${BASE}/sessions/${sessionId}/queue/${itemId}/retry`,
    { method: 'POST' },
  );
  if (data.ok === false || data.error) {
    const error = typeof data.error === 'string' ? data.error : data.error?.message;
    throw new Error(error || 'Retry failed');
  }
  return data;
}

export async function reorderSessionQueue(
  sessionId: string,
  order: string[],
  expectedQueueRevision?: number,
): Promise<SessionQueueItems> {
  const data = await request<ApiSessionQueueResponse>(`${BASE}/sessions/${sessionId}/queue/order`, {
    method: 'PATCH',
    body: JSON.stringify({ orderedIds: order, expectedQueueRevision }),
  });
  if (data.error) throw new Error(queueResponseError(data.error, 'Could not reorder queue'));
  return attachQueueSnapshot(data.items || [], data);
}

/** Send a message to a session, queuing it server-side when no worker exists. */
export async function sendSession(sessionId: string, text: string): Promise<ApiGenericResponse> {
  const data = await request<ApiGenericResponse>(`${BASE}/send`, {
    method: 'POST',
    body: JSON.stringify({ sessionId, text, source: 'user' }),
  });
  if (data.error) throw new Error(data.error);
  return data;
}

// ── Session management (claim / unclaim) ──

/** Persist a custom display order for the session list (drag & drop).
 *  Body: {"sessionIds": [full desired order]}. Partial reorders are allowed
 *  server-side (unlisted sessions keep their current relative order), but the
 *  UI always submits a full order. Returns the authoritative full order. */
export async function reorderSessions(
  sessionIds: string[],
): Promise<{ ok: true; order: string[] }> {
  const data = await request<ApiSessionOrderResponse>(`${BASE}/sessions/order`, {
    method: 'POST',
    body: JSON.stringify({ sessionIds }),
  });
  if (data.ok === false) {
    const error = data.error;
    const err = new Error(
      error?.message || 'Reorder failed',
    ) as Error & { code?: string };
    err.code = error?.code || 'reorder_failed';
    throw err;
  }
  return { ok: true, order: data.order || [] };
}

/** One persisted composer attachment occurrence.
 *
 * A local `File` is deliberately absent: bytes that were never uploaded cannot
 * be recovered after a reload, so a draft never claims they can.  Only
 * server-owned identities (`attachmentId` for an uploaded file, `path` for a
 * server file) plus display metadata round-trip. */
export interface ApiSessionDraftAttachment {
  localFileId?: string;
  occurrenceId: string;
  displayName: string;
  attachmentId?: string;
  path?: string;
  href?: string;
  mimeType?: string;
  fileKey?: string;
  source?: 'upload' | 'server_file';
  location?: { line: number; endLine?: number };
}

/** One ordered ComposerValue part.  Attachment occurrences keep their identity
 *  so the restored inline structure and its order are exact; a URL node is
 *  self-contained (address + local occurrence id + optional visible title). */
export type ApiSessionDraftPart =
  | { type: 'text'; value: string }
  | { type: 'attachment'; attachmentId: string; occurrenceId?: string }
  | { type: 'url'; id: string; url: string; label?: string };

export interface ApiSessionDraft {
  text: string;
  parts: ApiSessionDraftPart[];
  attachments: ApiSessionDraftAttachment[];
}

export interface ApiSessionDraftState {
  revision: number;
  draft: ApiSessionDraft | null;
  updatedAt: string | null;
}

/** Read one Session's unsent composer draft.  Resolves to revision 0 / null
 *  draft when the Session has none — a missing draft is an empty composer. */
export async function getSessionDraft(
  sessionId: string,
): Promise<ApiSessionDraftState> {
  const data = await request<ApiSessionDraftState & { ok?: boolean; error?: { message?: string } }>(
    `${BASE}/sessions/${encodeURIComponent(sessionId)}/draft`,
  );
  if (data.error) throw new Error(data.error.message || 'Draft read failed');
  return {
    revision: typeof data.revision === 'number' ? data.revision : 0,
    draft: data.draft ?? null,
    updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : null,
  };
}

export class DraftConflictError extends Error {
  /** The authoritative server draft at conflict time, or null if cleared. */
  readonly current: ApiSessionDraft | null;
  readonly currentRevision: number;

  constructor(current: ApiSessionDraft | null, currentRevision: number) {
    super('Draft changed elsewhere');
    this.name = 'DraftConflictError';
    this.current = current;
    this.currentRevision = currentRevision;
  }
}

/** Compare-and-set one Session's composer draft.
 *
 *  `baseRevision === null` asserts "create only if absent", which is how a
 *  first save refuses to clobber a draft another client already wrote.  A
 *  `null` draft is a versioned tombstone (composer cleared), not a delete. */
export async function putSessionDraft(
  sessionId: string,
  draft: ApiSessionDraft | null,
  baseRevision: number | null,
): Promise<ApiSessionDraftState> {
  const data = await request<
    ApiSessionDraftState & { ok?: boolean; error?: { code?: string; message?: string } }
  >(`${BASE}/sessions/${encodeURIComponent(sessionId)}/draft`, {
    method: 'PUT',
    body: JSON.stringify({ draft, baseRevision }),
  });
  if (data.error) {
    if (data.error.code === 'draft_conflict') {
      throw new DraftConflictError(data.draft ?? null, data.revision ?? 0);
    }
    throw new Error(data.error.message || 'Draft save failed');
  }
  if (typeof data.revision !== 'number') throw new Error('Draft save failed');
  return { revision: data.revision, draft: data.draft ?? null, updatedAt: data.updatedAt ?? null };
}

// ── Message bookmarks ──

export interface ApiBookmarkEntry {
  messageId: string;
  createdAt: string;
}

export interface ApiSessionBookmarks {
  sessionId: string;
  revision: number;
  updatedAt: string | null;
  bookmarks: Record<string, ApiBookmarkEntry>;
  /** Bookmarked ids whose target row no longer resolves in this Session's
   *  history (for example after an ambiguous reimport re-id).  Kept on disk,
   *  excluded from projection, reported here instead of silently dropped. */
  dangling: string[];
}

export interface ApiBookmarkMutation {
  sessionId: string;
  messageId: string;
  /** The resulting bookmark state for the target. */
  bookmarked: boolean;
  /** False when the request repeated the state already on disk (idempotent
   *  no-op: no write, no revision bump, no broadcast). */
  changed: boolean;
  revision: number;
  updatedAt: string | null;
  bookmarks: Record<string, ApiBookmarkEntry>;
}

export class BookmarkRequestError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'BookmarkRequestError';
    this.code = code;
  }
}

function bookmarkEnvelope(
  data: (ApiSessionBookmarks | ApiBookmarkMutation) & { ok?: boolean; error?: { code?: string; message?: string } },
): void {
  if (data.error) throw new BookmarkRequestError(data.error.code ?? 'bookmark_failed', data.error.message ?? 'Bookmark request failed');
}

/** Read one Session's bookmarks for a cold load.  A damaged sidecar is
 *  reported as `bookmarks_unreadable`, never as an empty set. */
export async function fetchSessionBookmarks(sessionId: string): Promise<ApiSessionBookmarks> {
  const data = await request<ApiSessionBookmarks & { ok?: boolean; error?: { code?: string; message?: string } }>(
    `${BASE}/sessions/${encodeURIComponent(sessionId)}/bookmarks`,
  );
  bookmarkEnvelope(data);
  return {
    sessionId: data.sessionId ?? sessionId,
    revision: typeof data.revision === 'number' ? data.revision : 0,
    updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : null,
    bookmarks: data.bookmarks ?? {},
    dangling: Array.isArray(data.dangling) ? data.dangling : [],
  };
}

/** Bookmark one message.  Only durable Pan identities that resolve in this
 *  Session's history are accepted; the call is idempotent. */
export async function addSessionBookmark(sessionId: string, messageId: string): Promise<ApiBookmarkMutation> {
  const data = await request<ApiBookmarkMutation & { ok?: boolean; error?: { code?: string; message?: string } }>(
    `${BASE}/sessions/${encodeURIComponent(sessionId)}/bookmarks/${encodeURIComponent(messageId)}`,
    { method: 'PUT', body: JSON.stringify({}) },
  );
  bookmarkEnvelope(data);
  return data;
}

/** Remove one bookmark.  Idempotent; dangling entries stay removable. */
export async function removeSessionBookmark(sessionId: string, messageId: string): Promise<ApiBookmarkMutation> {
  const data = await request<ApiBookmarkMutation & { ok?: boolean; error?: { code?: string; message?: string } }>(
    `${BASE}/sessions/${encodeURIComponent(sessionId)}/bookmarks/${encodeURIComponent(messageId)}`,
    { method: 'DELETE', body: JSON.stringify({}) },
  );
  bookmarkEnvelope(data);
  return data;
}

/** Persist one shared Session pin toggle; pin metadata is separate from order. */
export async function setSessionPinned(
  sessionId: string,
  pinned: boolean,
): Promise<ApiSessionPinResponse & { ok: true; pinRevision: number; sessionIds: string[] }> {
  const data = await request<ApiSessionPinResponse>(
    `${BASE}/sessions/${encodeURIComponent(sessionId)}/pin`,
    { method: 'POST', body: JSON.stringify({ pinned }) },
  );
  if (data.ok !== true || typeof data.pinRevision !== 'number' || !Array.isArray(data.sessionIds)) {
    throw new Error(data.error?.message || 'Pin update failed');
  }
  return data as ApiSessionPinResponse & { ok: true; pinRevision: number; sessionIds: string[] };
}

/** Acknowledge (advance the read cursor of) one Session's unread done badge.
 *  `observedGeneration` is the done generation the caller actually saw — the
 *  only race boundary (the server advances max(read, observed); duplicate /
 *  delayed / retried cursors are idempotent and never clear newer
 *  generations). Returns the authoritative count + cursor pair. */
export async function ackSessionUnreadDone(
  sessionId: string,
  observedGeneration: number,
): Promise<ApiSessionUnreadAckResponse
  & { ok: true; unreadDoneCount: number; unreadDoneGeneration: number; unreadDoneReadGeneration: number }> {
  const data = await request<ApiSessionUnreadAckResponse>(
    `${BASE}/sessions/${encodeURIComponent(sessionId)}/unread-done/ack`,
    { method: 'POST', body: JSON.stringify({ observed: observedGeneration }) },
  );
  if (data.ok !== true || typeof data.unreadDoneCount !== 'number'
      || typeof data.unreadDoneGeneration !== 'number'
      || typeof data.unreadDoneReadGeneration !== 'number') {
    throw new Error(data.error?.message || 'Unread ack failed');
  }
  return data as ApiSessionUnreadAckResponse
    & { ok: true; unreadDoneCount: number; unreadDoneGeneration: number; unreadDoneReadGeneration: number };
}

/** Apply one Session-menu unread action.
 *
 *  - `enable-tracking` persists a per-Session "record" override (expectedExcluded
 *    must be true): the Session records from new events on; a later global
 *    apply clears the override.
 *  - `mark-unread` records a fresh marker (expectedGeneration = the generation
 *    the caller saw) while the Session records and count is 0.
 *  - `clear-unread` clears up to the observed generation while the Session
 *    keeps recording. A stale expectation fails with state_changed so the
 *    caller refreshes instead of applying a wrong action. */
export async function sessionUnreadAction(
  sessionId: string,
  action: 'enable-tracking' | 'mark-unread' | 'clear-unread',
  expected: { expectedExcluded?: true; expectedGeneration?: number },
): Promise<ApiSessionUnreadActionResponse
  & { ok: true; unreadTracking: boolean; unreadDoneCount: number }> {
  const data = await request<ApiSessionUnreadActionResponse>(
    `${BASE}/sessions/${encodeURIComponent(sessionId)}/unread-action`,
    { method: 'POST', body: JSON.stringify({ action, ...expected }) },
  );
  if (data.ok !== true || typeof data.unreadTracking !== 'boolean'
      || typeof data.unreadDoneCount !== 'number') {
    throw new Error(data.error?.message || 'Unread action failed');
  }
  return data as ApiSessionUnreadActionResponse
    & { ok: true; unreadTracking: boolean; unreadDoneCount: number };
}

/** Re-apply the persisted unread-recording policy to every Session, clearing
 *  per-Session overrides even when the scope set did not change. */
export async function reapplyUnreadRecordingSettings(): Promise<ApiReapplyUnreadRecordingResponse> {
  const data = await request<ApiReapplyUnreadRecordingResponse>(
    `${BASE}/settings/unread-recording/reapply`,
    { method: 'POST' },
  );
  if (data.ok !== true) {
    throw new Error(data.error?.message || 'Could not reapply unread recording settings');
  }
  return data;
}

/** Reorder only the supplied currently pinned IDs; omitted pins keep their slots. */
export async function reorderPinnedSessions(
  sessionIds: string[],
  pinRevision: number,
): Promise<ApiSessionPinResponse & { ok: true; pinRevision: number; sessionIds: string[] }> {
  const data = await request<ApiSessionPinResponse>(`${BASE}/sessions/pins/order`, {
    method: 'POST',
    body: JSON.stringify({ sessionIds, pinRevision }),
  });
  if (data.ok !== true || typeof data.pinRevision !== 'number' || !Array.isArray(data.sessionIds)) {
    throw new Error(data.error?.message || 'Pinned Session reorder failed');
  }
  return data as ApiSessionPinResponse & { ok: true; pinRevision: number; sessionIds: string[] };
}

/* ── Workspaces: durable named session groups (sidebar rail) ── */

export interface WorkspaceTransferChoices {
  conflict?: 'preserve' | 'overwrite' | 'new_ids' | 'cancel';
  dependencies?: Record<string, 'disable' | 'remove'>;
  omitExternalReferences?: boolean;
  names?: { workspace?: string; sessions?: Record<string, string> };
}

export interface WorkspaceTransferIssue {
  code: string;
  path: string;
  message: string;
  resolved?: boolean;
  [key: string]: unknown;
}

export interface WorkspaceTransferResponse {
  ok: boolean;
  package?: unknown;
  issues?: WorkspaceTransferIssue[];
  coordinationIssues?: WorkspaceTransferIssue[];
  preflightReady?: boolean;
  canCommit?: boolean;
  plan?: { packageDigest?: string; mode?: string; [key: string]: unknown } | null;
  error?: WorkspaceTransferIssue;
  preflight?: WorkspaceTransferResponse;
  status?: string;
  workspaceId?: string;
  operationId?: string;
}

export interface WorkspaceTransferCommit {
  package: unknown;
  choices: WorkspaceTransferChoices;
  expectedDigest: string;
  operationId: string;
  confirm: true;
}

// These can be long requests. Do not hold the frontend foreground-request
// gate while the server coordinates the transfer; unrelated reads must run.
export function exportWorkspacePackage(workspaceId: string, omitExternalReferences = false) {
  return request<WorkspaceTransferResponse>(`${BASE}/workspace-transfer/export`, {
    method: 'POST', body: JSON.stringify({ workspaceId, omitExternalReferences }),
  }, true);
}

export function preflightWorkspacePackage(pkg: unknown, choices: WorkspaceTransferChoices) {
  return request<WorkspaceTransferResponse>(`${BASE}/workspace-transfer/preflight`, {
    method: 'POST', body: JSON.stringify({ package: pkg, choices }),
  }, true);
}

export function commitWorkspacePackage(body: WorkspaceTransferCommit) {
  return request<WorkspaceTransferResponse>(`${BASE}/workspace-transfer/commit`, {
    method: 'POST', body: JSON.stringify(body),
  }, true);
}

export async function fetchWorkspaces(): Promise<Workspace[]> {
  const data = await request<ApiWorkspacesResponse>(`${BASE}/workspaces`);
  if (data.error) throw new Error(data.error);
  return data.workspaces || [];
}

function workspaceFailure(data: ApiWorkspaceResponse, fallback: string): Error & { code?: string } {
  const err = new Error(data.error?.message || fallback) as Error & { code?: string };
  err.code = data.error?.code || 'workspace_request_failed';
  return err;
}

export async function createWorkspace(name: string): Promise<Workspace> {
  const data = await request<ApiWorkspaceResponse>(`${BASE}/workspaces`, {
    method: 'POST',
    body: JSON.stringify({ name }),
  });
  if (data.ok === false || !data.workspace) throw workspaceFailure(data, 'Create workspace failed');
  return data.workspace;
}

export async function renameWorkspace(workspaceId: string, name: string): Promise<Workspace> {
  const data = await request<ApiWorkspaceResponse>(`${BASE}/workspaces/${workspaceId}`, {
    method: 'PATCH',
    body: JSON.stringify({ name }),
  });
  if (data.ok === false || !data.workspace) throw workspaceFailure(data, 'Rename workspace failed');
  return data.workspace;
}

/**
 * Replace a Workspace's shared directory list (absolute server paths).
 * Adding/removing only edits metadata; the server validates each path is an
 * existing directory and never creates or deletes anything on disk.
 */
export async function updateWorkspaceDirs(
  workspaceId: string,
  dirs: string[],
): Promise<Workspace> {
  const data = await request<ApiWorkspaceResponse>(`${BASE}/workspaces/${workspaceId}`, {
    method: 'PATCH',
    body: JSON.stringify({ dirs }),
  });
  if (data.ok === false || !data.workspace) throw workspaceFailure(data, 'Update workspace dirs failed');
  return data.workspace;
}

export async function deleteWorkspace(workspaceId: string): Promise<void> {
  const data = await request<{ ok?: boolean; error?: { code?: string; message?: string } }>(
    `${BASE}/workspaces/${workspaceId}`,
    { method: 'DELETE' },
  );
  if (data.ok === false) {
    const err = new Error(data.error?.message || 'Delete workspace failed') as Error & { code?: string };
    err.code = data.error?.code || 'delete_workspace_failed';
    throw err;
  }
}

/** Persist the full workspace display order (backend expands/validates ids). */
export async function saveWorkspaceOrder(workspaceIds: string[]): Promise<string[]> {
  const data = await request<ApiWorkspaceOrderResponse>(`${BASE}/workspaces/order`, {
    method: 'POST',
    body: JSON.stringify({ workspaceIds }),
  });
  if (data.ok === false) {
    const err = new Error(data.error?.message || 'Reorder workspaces failed') as Error & { code?: string };
    err.code = data.error?.code || 'reorder_workspaces_failed';
    throw err;
  }
  return data.order || [];
}

/**
 * Replace one session's workspace membership. Single membership rule: callers
 * pass [] (ungrouped) or exactly one workspace id.
 */
export async function setSessionWorkspaces(
  sessionId: string,
  workspaceIds: string[],
): Promise<Session | undefined> {
  const data = await request<{
    ok?: boolean;
    session?: Session;
    error?: { code?: string; message?: string };
  }>(`${BASE}/sessions/${sessionId}/workspaces`, {
    method: 'PUT',
    body: JSON.stringify({ workspaceIds }),
  });
  if (data.ok === false) {
    const err = new Error(data.error?.message || 'Set session workspace failed') as Error & { code?: string };
    err.code = data.error?.code || 'set_session_workspace_failed';
    throw err;
  }
  return data.session;
}

export async function claimSession(
  managerId: string,
  sessionId: string,
): Promise<ApiClaimResponse> {
  const data = await request<ApiClaimResponse>(`${BASE}/claim`, {
    method: 'POST',
    body: JSON.stringify({ managerId, sessionId }),
  });
  if (data.ok === false) {
    throw new Error(data.error?.message || 'Claim failed');
  }
  return data;
}

export async function unclaimSession(
  managerId: string,
  sessionId: string,
): Promise<ApiClaimResponse> {
  const data = await request<ApiClaimResponse>(`${BASE}/unclaim`, {
    method: 'POST',
    body: JSON.stringify({ managerId, sessionId }),
  });
  if (data.ok === false) {
    throw new Error(data.error?.message || 'Unclaim failed');
  }
  return data;
}

// ── Report subscription (meta-agent subscribes to managed-session reports) ──

export async function reportSubscribe(
  managerId: string,
  sessionId: string,
): Promise<ApiReportSubscribeResponse> {
  const data = await request<ApiReportSubscribeResponse>(`${BASE}/report-subscribe`, {
    method: 'POST',
    body: JSON.stringify({ managerId, sessionId }),
  });
  if (data.error) throw new Error(data.error);
  return data;
}

export async function reportUnsubscribe(
  managerId: string,
  sessionId: string,
): Promise<ApiReportSubscribeResponse> {
  const data = await request<ApiReportSubscribeResponse>(`${BASE}/report-unsubscribe`, {
    method: 'POST',
    body: JSON.stringify({ managerId, sessionId }),
  });
  if (data.error) throw new Error(data.error);
  return data;
}

export async function setSessionReadonly(
  managerId: string | null | undefined,
  sessionId: string,
  enabled: boolean,
  expectedCurrent?: boolean,
): Promise<ApiReadonlyResponse> {
  const data = await request<ApiReadonlyResponse>(`${BASE}/readonly`, {
    method: 'POST',
    body: JSON.stringify({ managerId, sessionId, readonlySession: enabled,
      ...(expectedCurrent === undefined ? {} : { expectedReadonlySession: expectedCurrent }) }),
  });
  if (data.ok === false || data.error) {
    throw new Error(
      typeof data.error === 'string' ? data.error : data.error?.message || 'Block agent control update failed',
    );
  }
  return data;
}

/** Toggle only the current direct manager's completion-report subscription. */
export async function setReportsToManager(
  sessionId: string,
  managerId: string,
  enabled: boolean,
): Promise<ApiSessionReportToManagerResponse & { ok: true; reportsToManager: boolean }> {
  const data = await request<ApiSessionReportToManagerResponse>(
    `${BASE}/sessions/${encodeURIComponent(sessionId)}/report-to-manager`,
    { method: 'PUT', body: JSON.stringify({ managerId, enabled, expectedEnabled: !enabled }) },
  );
  if (data.ok !== true || typeof data.reportsToManager !== 'boolean') {
    throw new Error(data.error?.message || 'Report subscription update failed');
  }
  return data as ApiSessionReportToManagerResponse & { ok: true; reportsToManager: boolean };
}

/**
 * Explicitly report one task's completion to the Session's manager, reusing the
 * automatic report's queue target and content semantics.  Works regardless of
 * the manager's report subscription and never modifies it.
 *
 * Throws {@link ManualReportRejectedError} for a definite server-side
 * rejection (nothing was sent — retrying is a fresh attempt).  Transport
 * failures throw {@link ApiRequestError} / TypeError: the outcome is then
 * unconfirmed and a retry must rely on the server's idempotency key.
 */
export class ManualReportRejectedError extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = 'ManualReportRejectedError';
    this.retryable = retryable;
  }
}

export async function reportTaskManually(
  sessionId: string,
  taskId: string | null,
  taskSeq: number | null,
  messageId: string,
  resultCursor?: number,
): Promise<ApiSessionManualReportResponse> {
  // The run identity travels verbatim: taskId/taskSeq for formal tasks, and
  // the durable resultCursor for a plain run whose terminal has no taskSeq.
  // This function never picks an identity on its own — an identity-less
  // request is refused by the server (`no_run_identity`) instead of being
  // turned into "report the latest terminal".
  const requestBody: Record<string, unknown> = { taskId, taskSeq, messageId };
  if (typeof resultCursor === 'number') requestBody.resultCursor = resultCursor;
  const data = await request<ApiSessionManualReportResponse>(
    `${BASE}/sessions/${encodeURIComponent(sessionId)}/manual-report`,
    { method: 'POST', body: JSON.stringify(requestBody) },
  );
  if (data.ok !== true || typeof data.queueItemId !== 'string') {
    throw new ManualReportRejectedError(
      data.error?.message || '汇报失败',
      data.retryable === true,
    );
  }
  return data;
}

/** Atomically clear all bridge connections, or activate saved completion defaults. */
export async function setSessionMsgBridge(
  sessionId: string,
  enabled: boolean,
): Promise<ApiSessionMsgBridgeResponse & { ok: true; msgBridgeEnabled: boolean }> {
  const data = await request<ApiSessionMsgBridgeResponse>(
    `${BASE}/sessions/${encodeURIComponent(sessionId)}/msg-bridge`,
    { method: 'PUT', body: JSON.stringify({ enabled, expectedEnabled: !enabled }) },
  );
  if (data.ok !== true || typeof data.msgBridgeEnabled !== 'boolean') {
    throw new Error(data.error?.message || 'msgBridge update failed');
  }
  return data as ApiSessionMsgBridgeResponse & { ok: true; msgBridgeEnabled: boolean };
}

// ── QQ postbox (subscribe inbox reminders) ──

export async function setQqReport(sessionId: string, target: string, enabled: boolean): Promise<{ qqReportTargets: string[] }> {
  const data = await request<{ ok?: boolean; qqReportTargets?: string[]; error?: { message?: string } }>(
    `${BASE}/sessions/${encodeURIComponent(sessionId)}/qq-report`,
    { method: 'PUT', body: JSON.stringify({ target, enabled, expectedEnabled: !enabled }) },
  );
  if (data.ok !== true || !Array.isArray(data.qqReportTargets)) {
    throw new Error(data.error?.message || 'QQ report update failed');
  }
  return { qqReportTargets: data.qqReportTargets };
}

export async function qqSubscribe(
  sessionId: string,
  targetType: 'user' | 'group',
  targetId: string,
  botUin?: string,
): Promise<ApiQqSubscribeResponse> {
  const data = await request<ApiQqSubscribeResponse>(`${BASE}/qq/subscribe`, {
    method: 'POST',
    body: JSON.stringify({
      sessionId,
      target_type: targetType,
      target_id: targetId,
      ...(botUin ? { bot_uin: botUin } : {}),
    }),
  });
  if (data.error) throw new Error(data.error);
  return data;
}

export async function qqUnsubscribe(
  sessionId: string,
  targetType: 'user' | 'group',
  targetId: string,
  botUin?: string,
): Promise<ApiQqSubscribeResponse> {
  const data = await request<ApiQqSubscribeResponse>(`${BASE}/qq/unsubscribe`, {
    method: 'POST',
    body: JSON.stringify({
      sessionId,
      target_type: targetType,
      target_id: targetId,
      ...(botUin ? { bot_uin: botUin } : {}),
    }),
  });
  if (data.error) throw new Error(data.error);
  return data;
}

export async function fetchQqContacts(botUin?: string): Promise<QqContact[]> {
  const qs = botUin ? `?bot_uin=${encodeURIComponent(botUin)}` : '';
  const data = await request<ApiQqContactsResponse>(`${BASE}/qq/contacts${qs}`);
  if (data.ok === false) {
    throw new Error(data.error?.message || 'Failed to load QQ contacts');
  }
  return data.contacts || [];
}

export async function fetchQqChannels(): Promise<QqChannelInfo[]> {
  const data = await request<ApiQqChannelsResponse>(`${BASE}/qq/channels`);
  if (data.ok === false) {
    throw new Error(data.error?.message || 'Failed to load QQ channels');
  }
  return data.channels || [];
}

// ── Workers ──

export async function spawnWorker(
  sessionId: string,
  settings?: SettingsBody,
): Promise<ApiGenericResponse> {
  const body: Record<string, unknown> = { sessionId };
  if (settings) Object.assign(body, settings);
  const data = await request<ApiGenericResponse>(`${BASE}/spawn`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
  if (data.error) throw new Error(data.error);
  return data;
}

export async function killWorker(workerId: string): Promise<ApiGenericResponse> {
  const data = await request<ApiGenericResponse>(`${BASE}/kill/${workerId}`, {
    method: 'POST',
  });
  if (data.error) throw new Error(data.error);
  return data;
}

export async function restartWorker(workerId: string): Promise<ApiGenericResponse> {
  const data = await request<ApiGenericResponse>(`${BASE}/worker/${workerId}/restart`, {
    method: 'POST',
  });
  if (data.error) throw new Error(data.error);
  return data;
}

export async function killSessionWorker(sessionId: string): Promise<ApiGenericResponse> {
  const data = await request<ApiGenericResponse>(
    `${BASE}/sessions/${encodeURIComponent(sessionId)}/worker/kill`,
    { method: 'POST' },
  );
  if (data.error) throw new Error(data.error);
  return data;
}

/** Accept an idle-boundary restart, or read its current observable state. */
export async function requestDelayedRestart(sessionId: string, method: 'GET' | 'POST' = 'POST') {
  const data = await request<ApiDelayedRestartResponse>(
    `${BASE}/sessions/${encodeURIComponent(sessionId)}/worker/delayed-restart`,
    { method },
  );
  if (data.error) throw new Error(data.error);
  return data.delayedRestart;
}

/** Restart the live worker for a session, or start one when it has gone away. */
export async function restartOrStartWorker(
  sessionId: string,
): Promise<ApiGenericResponse> {
  const data = await request<ApiGenericResponse>(
    `${BASE}/sessions/${encodeURIComponent(sessionId)}/worker/restart`,
    { method: 'POST' },
  );
  if (data.error) throw new Error(data.error);
  return data;
}

export async function workerSettings(
  workerId: string,
  settings: SettingsBody,
): Promise<ApiGenericResponse> {
  const data = await request<ApiGenericResponse>(`${BASE}/worker/${workerId}/settings`, {
    method: 'POST',
    body: JSON.stringify(settings),
  });
  if (data.error) throw new Error(data.error);
  return data;
}

export async function interruptWorker(workerId: string): Promise<ApiGenericResponse> {
  const data = await request<ApiGenericResponse>(`${BASE}/worker/${workerId}/interrupt`, {
    method: 'POST',
  });
  if (data.error) throw new Error(data.error);
  return data;
}

export async function interruptSessionWorker(sessionId: string): Promise<ApiGenericResponse> {
  const data = await request<ApiGenericResponse>(
    `${BASE}/sessions/${encodeURIComponent(sessionId)}/worker/interrupt`,
    { method: 'POST' },
  );
  if (data.error) throw new Error(data.error);
  return data;
}

export async function steerWorker(workerId: string, text: string): Promise<ApiGenericResponse> {
  const data = await request<ApiGenericResponse>(`${BASE}/worker/${workerId}/steer`, {
    method: 'POST',
    body: JSON.stringify({ text }),
  });
  if (data.error) throw new Error(data.error);
  return data;
}

export async function steerSessionWorker(
  sessionId: string, text: string, messageId?: string,
): Promise<ApiGenericResponse> {
  const data = await request<ApiGenericResponse>(
    `${BASE}/sessions/${encodeURIComponent(sessionId)}/worker/steer`,
    { method: 'POST', body: JSON.stringify({ text, ...(messageId ? { messageId } : {}) }) },
  );
  if (data.error) {
    if (data.outcome !== 'rejected') {
      throw new Error(data.error);
    }
    throw new SubmissionRejectedError(data.error);
  }
  return data;
}

export async function sendWorkerControl(
  workerId: string,
  control: Record<string, unknown>,
): Promise<ApiGenericResponse> {
  const data = await request<ApiGenericResponse>(`${BASE}/worker/${workerId}/control`, {
    method: 'POST',
    body: JSON.stringify({ control }),
  });
  if (data.error) throw new Error(data.error);
  return data;
}

export async function sendSessionWorkerControl(
  sessionId: string,
  control: Record<string, unknown>,
): Promise<ApiGenericResponse> {
  const data = await request<ApiGenericResponse>(
    `${BASE}/sessions/${encodeURIComponent(sessionId)}/worker/control`,
    { method: 'POST', body: JSON.stringify({ control }) },
  );
  if (data.error) throw new Error(data.error);
  return data;
}

export async function takeoverWorker(workerId: string): Promise<ApiGenericResponse> {
  const data = await request<ApiGenericResponse>(`${BASE}/worker/${workerId}/takeover`, {
    method: 'POST',
  });
  if (data.error) throw new Error(data.error);
  return data;
}

export async function fetchTakeoverReadiness(sessionId: string): Promise<{ ready: boolean; reason: string | null }> {
  return request(`${BASE}/sessions/${encodeURIComponent(sessionId)}/worker/takeover-readiness`);
}

export async function takeoverSessionWorker(sessionId: string): Promise<ApiGenericResponse> {
  const data = await request<ApiGenericResponse>(
    `${BASE}/sessions/${encodeURIComponent(sessionId)}/worker/takeover`,
    { method: 'POST' },
  );
  if (data.error) throw new Error(data.error);
  return data;
}

export async function workerBranch(workerId: string, name: string): Promise<ApiGenericResponse> {
  const data = await request<ApiGenericResponse>(`${BASE}/worker/${workerId}/branch`, {
    method: 'POST',
    body: JSON.stringify({ name }),
  });
  if (data.error) throw new Error(data.error);
  return data;
}

export async function listWorkers(): Promise<WorkerItem[]> {
  const data = await request<ApiWorkerListResponse>(`${BASE}/list`);
  return data.workers || [];
}

// ── Configuration ──

export async function fetchAdapterConfig(adapter: string, refresh = false): Promise<AdapterConfig> {
  const data = await request<ApiConfigResponse>(
    `${BASE}/adapter/config?adapter=${encodeURIComponent(adapter)}${refresh ? '&refresh=true' : ''}`,
  );
  return {
    models: data.models || [],
    defaultModel: data.defaultModel || (adapter === 'agy' ? '' : 'deepseek-v4-flash'),
    modelLabels: data.modelLabels,
    catalogError: data.catalogError,
    effortValues: data.effortValues || [],
    modelEfforts: data.modelEfforts || {},
    modelCreditMultipliers: data.modelCreditMultipliers || {},
    permissionModes: data.permissionModes || [],
    defaultPermissionMode: data.defaultPermissionMode || '',
    supportedSettings: data.supportedSettings || ['model', 'permissionMode', 'thinking', 'effort'],
    executionModes: data.executionModes || ['stream'],
  };
}

export async function fetchAdapters(): Promise<ApiAdaptersResponse> {
  return request<ApiAdaptersResponse>(`${BASE}/adapters`);
}

export async function fetchCliStatus(): Promise<ApiCliStatusResponse> {
  return request<ApiCliStatusResponse>(`${BASE}/cli/status`);
}

// ── Config hot-reload ──

/**
 * Force a config.json hot-reload without restarting the server.
 * scope "adapters": invalidate all adapters' model-list caches;
 * scope "worker": re-read worker lifecycle timeouts;
 * scope "plugin": reload the plugin_manifests list (add/remove manifests);
 * scope "memory": re-read the memory.enabled injection switch;
 * scope "all": everything above (server default).
 */
export async function reloadConfig(
  scope: 'adapters' | 'worker' | 'plugin' | 'memory' | 'all',
): Promise<ApiConfigReloadResponse> {
  const data = await request<ApiConfigReloadResponse>(`${BASE}/config/reload`, {
    method: 'POST',
    body: JSON.stringify({ scope }),
  });
  if (data.error) throw new Error(data.error);
  return data;
}

export async function fetchCodexModels(): Promise<ApiModelsResponse> {
  return request<ApiModelsResponse>(`${BASE}/models?adapter=codex`);
}

export async function refreshCodexOfficialModels(): Promise<ApiCodexRefreshOfficialModelsResponse> {
  const data = await request<ApiCodexRefreshOfficialModelsResponse>(
    `${BASE}/codex/refresh-official-models`,
    { method: 'POST' },
  );
  if (!data.ok) throw new Error(data.error || 'Failed to refresh Codex models');
  return data;
}

// ── Remote tunnel (cloudflared) ──

export async function fetchRemoteStatus(): Promise<ApiRemoteStatusResponse> {
  return request<ApiRemoteStatusResponse>(`${BASE}/remote/status`);
}

export async function restartRemoteTunnel(): Promise<ApiRemoteRestartResponse> {
  const data = await request<ApiRemoteRestartResponse>(`${BASE}/remote/restart`, {
    method: 'POST',
  });
  if (!data.ok && data.error) throw new Error(data.error);
  return data;
}

// ── Platform capabilities ──

/**
 * Platform descriptor exposed by the server that owns the filesystem and the
 * processes. Capability keys are the contract; the UI must treat a missing
 * endpoint or a missing key as "available" so a Windows dashboard keeps
 * working against a server that predates the endpoint.
 */
export interface PlatformInfoResponse {
  platform: string;
  capabilities: Record<string, boolean>;
}

export async function fetchPlatformInfo(): Promise<PlatformInfoResponse> {
  return request<PlatformInfoResponse>(`${BASE}/platform`);
}

// ── Main Pan service restart ──

export async function fetchMainRestartStatus(): Promise<ApiMainRestartStatusResponse> {
  return request<ApiMainRestartStatusResponse>(`${BASE}/main/restart/status`);
}

export async function restartMainService(
  options?: { markRunningSessionsOffline: boolean },
): Promise<ApiMainRestartResponse> {
  const data = await request<ApiMainRestartResponse>(`${BASE}/main/restart`, {
    method: 'POST',
    body: JSON.stringify(options ? { options } : {}),
  });
  if (!data.ok) throw new Error(data.error || `Pan restart ${data.status}`);
  return data;
}

export async function fetchMainExitStatus(): Promise<ApiMainExitStatusResponse> {
  return request<ApiMainExitStatusResponse>(`${BASE}/main/exit/status`);
}

export async function exitMainService(
  options?: { markRunningSessionsOffline: boolean },
): Promise<ApiMainExitResponse> {
  const data = await request<ApiMainExitResponse>(`${BASE}/main/exit`, {
    method: 'POST',
    body: JSON.stringify(options ? { options } : {}),
  });
  if (!data.ok) throw new Error(data.error || `Pan exit ${data.status}`);
  return data;
}

export async function fetchStartupRecovery(): Promise<ApiStartupRecoveryRecord> {
  return request<ApiStartupRecoveryRecord>(`${BASE}/main/startup-recovery`, {
    cache: 'no-store',
  });
}

export async function claimStartupRecovery(
  generation: string,
  tabId: string,
): Promise<ApiStartupRecoveryClaimResponse> {
  return request<ApiStartupRecoveryClaimResponse>(`${BASE}/main/startup-recovery/claim`, {
    method: 'POST',
    body: JSON.stringify({ generation, tabId }),
  });
}

export async function decideStartupRecovery(
  generation: string,
  tabId: string,
  choice: ApiStartupRecoveryChoice,
): Promise<ApiStartupRecoveryRecord> {
  return request<ApiStartupRecoveryRecord>(`${BASE}/main/startup-recovery/decision`, {
    method: 'POST',
    body: JSON.stringify({ generation, tabId, choice }),
  });
}

export async function fetchHealth(signal?: AbortSignal): Promise<ApiHealthResponse> {
  return request<ApiHealthResponse>(`${BASE}/health`, {
    signal,
    cache: 'no-store',
  });
}

// ── Import: cbc ──

export async function fetchCbcProjects(): Promise<CbcProject[]> {
  const data = await request<{ projects: CbcProject[] }>(`${BASE}/cbc/projects`);
  return data.projects || [];
}

export async function fetchCbcSessions(projectDir: string): Promise<CbcSessionItem[]> {
  const data = await request<{ sessions: CbcSessionItem[] }>(
    `${BASE}/cbc/sessions?project_dir=${encodeURIComponent(projectDir)}`,
  );
  return data.sessions || [];
}

export async function importCbcSession(sessionId: string, projectDir: string, workspaceIds?: string[]): Promise<Session> {
  const data = await request<ApiSessionResponse>(`${BASE}/cbc/sessions/import`, {
    method: 'POST',
    body: JSON.stringify({
      session_id: sessionId,
      project_dir: projectDir,
      ...(workspaceIds !== undefined ? { workspaceIds } : {}),
    }),
  });
  if (data.error) throw new Error(data.error);
  return data;
}

// ── Import: kimi ──

export async function fetchKimiWorkspaces(): Promise<KimiWorkspace[]> {
  const data = await request<{ workspaces: KimiWorkspace[] }>(`${BASE}/kimi/workspaces`);
  return data.workspaces || [];
}

export async function fetchKimiSessions(cwd: string): Promise<KimiSessionItem[]> {
  const data = await request<{ sessions: KimiSessionItem[] }>(
    `${BASE}/kimi/sessions?cwd=${encodeURIComponent(cwd)}`,
  );
  return data.sessions || [];
}

export async function importKimiSession(sessionId: string, cwd: string, workspaceIds?: string[]): Promise<Session> {
  const data = await request<ApiSessionResponse>(`${BASE}/kimi/sessions/import`, {
    method: 'POST',
    body: JSON.stringify({
      session_id: sessionId,
      cwd,
      ...(workspaceIds !== undefined ? { workspaceIds } : {}),
    }),
  });
  if (data.error) throw new Error(data.error);
  return data;
}

// ── Import: opencode ──

export async function fetchOpencodeSessions(cwd: string): Promise<OpencodeSessionItem[]> {
  const data = await request<{ sessions: OpencodeSessionItem[] }>(
    `${BASE}/opencode/sessions?cwd=${encodeURIComponent(cwd)}`,
  );
  return data.sessions || [];
}

export async function importOpencodeSession(sessionId: string, cwd: string, workspaceIds?: string[]): Promise<Session> {
  const data = await request<ApiSessionResponse>(`${BASE}/opencode/sessions/import`, {
    method: 'POST',
    body: JSON.stringify({
      session_id: sessionId,
      cwd,
      ...(workspaceIds !== undefined ? { workspaceIds } : {}),
    }),
  });
  if (data.error) throw new Error(data.error);
  return data;
}

// ── Import: codex ──

export async function fetchCodexSessions(cwd: string): Promise<CodexSessionItem[]> {
  const query = cwd ? `?cwd=${encodeURIComponent(cwd)}` : '';
  const data = await request<{ sessions: CodexSessionItem[] }>(
    `${BASE}/adapters/codex/sessions${query}`,
    { cache: 'no-store' },
  );
  return data.sessions || [];
}

export async function importCodexSession(sessionId: string, cwd: string, workspaceIds?: string[]): Promise<Session> {
  const data = await request<ApiSessionResponse>(`${BASE}/adapters/codex/sessions/import`, {
    method: 'POST',
    body: JSON.stringify({
      session_id: sessionId,
      ...(cwd ? { cwd } : {}),
      ...(workspaceIds !== undefined ? { workspaceIds } : {}),
    }),
  });
  if (data.error) throw new Error(data.error);
  return data;
}

// ── Import: dsh (generic adapter sessions endpoints) ──

/**
 * DSH 的 sessions provider 与 codex 返回同形列表（session_id/title/workDir/…），
 * 因此复用 CodexSessionItem。空 cwd = 全部项目。
 */
export async function fetchDshSessions(cwd: string): Promise<CodexSessionItem[]> {
  const query = cwd ? `?cwd=${encodeURIComponent(cwd)}` : '';
  const data = await request<{ sessions: CodexSessionItem[] }>(
    `${BASE}/adapters/dsh/sessions${query}`,
    { cache: 'no-store' },
  );
  return data.sessions || [];
}

export async function importDshSession(sessionId: string, cwd: string, workspaceIds?: string[]): Promise<Session> {
  const data = await request<ApiSessionResponse>(`${BASE}/adapters/dsh/sessions/import`, {
    method: 'POST',
    body: JSON.stringify({
      session_id: sessionId,
      ...(cwd ? { cwd } : {}),
      ...(workspaceIds !== undefined ? { workspaceIds } : {}),
    }),
  });
  if (data.error) throw new Error(data.error);
  return data;
}

export interface AgyNativeSession {
  session_id: string;
  title: string;
  workDir: string;
  updatedAt: string;
  importBlockedReason?: string;
}

export async function fetchAgySessions(cwd: string, signal: AbortSignal) {
  const query = cwd ? `?cwd=${encodeURIComponent(cwd)}` : '';
  const data = await request<{ sessions: AgyNativeSession[]; loadSupported: boolean; error?: string }>(
    `${BASE}/adapters/agy/sessions${query}`, { cache: 'no-store', signal },
  );
  if (data.error) throw new Error(data.error);
  return data;
}

export async function importAgySession(item: AgyNativeSession, workspaceIds: string[]) {
  const data = await request<ApiSessionResponse & { omittedHistoryBlocks: number }>(
    `${BASE}/adapters/agy/sessions/import`, {
      method: 'POST',
      body: JSON.stringify({ session_id: item.session_id, cwd: item.workDir, workspaceIds }),
    },
  );
  if (data.error) throw new Error(data.error);
  return data;
}

// ── Reimport ──

export interface ReimportConflict {
  sessionId: string;
  historyRevision: number;
  count: number;
  items: { position: number; messageId?: string; source: string; reason: string; preview: string }[];
  omittedCount: number;
  confirmationToken: string;
  stale: boolean;
}

export class ReimportError extends Error {
  constructor(message: string, public code?: string, public conflict?: ReimportConflict) {
    super(message);
    this.name = 'ReimportError';
  }
}

export async function reimportSession(
  id: string,
  adapter: string,
  cliSessionId: string,
  workdir?: string,
  confirmationToken?: string,
): Promise<Session> {
  const url =
    adapter === 'kimi'
      ? `${BASE}/kimi/sessions/import`
      : adapter === 'opencode'
        ? `${BASE}/opencode/sessions/import`
        : adapter === 'cbc'
          ? `${BASE}/cbc/sessions/import`
          : `${BASE}/adapters/${encodeURIComponent(adapter)}/sessions/import`;
  const body: Record<string, string | boolean> = { session_id: cliSessionId };
  if (workdir) body.cwd = workdir;
  if (confirmationToken) Object.assign(body, { force: true, panSessionId: id, confirmationToken });
  const data = await request<ApiSessionResponse & { errorCode?: string; conflict?: ReimportConflict }>(url, {
    method: 'POST',
    body: JSON.stringify(body),
  });
  if (data.error) throw new ReimportError(data.error, data.errorCode, data.conflict);
  return data;
}

// ── File-system operations ──

export async function listFiles(
  sessionId: string,
  path: string = '',
  includeHidden: boolean = false,
): Promise<FsEntry[]> {
  const params = new URLSearchParams({ session_id: sessionId, path });
  if (includeHidden) params.set('include_hidden', 'true');
  const data = await request<ApiFsListResponse>(`${BASE}/fs/list?${params.toString()}`);
  if (data.error) throw new Error(data.error);
  return data.entries || [];
}

export async function readFile(sessionId: string, path: string): Promise<string> {
  const params = new URLSearchParams({ session_id: sessionId, path });
  const data = await request<ApiFsReadResponse>(`${BASE}/fs/read?${params.toString()}`);
  if (data.error) throw new Error(data.error);
  return data.content;
}

/** Ask the Pan server to open one Editor file with the OS default handler. */
export async function openFileExternally(sessionId: string, path: string): Promise<void> {
  const data = await request<ApiFsGenericResponse>(`${BASE}/editor/open-external`, {
    method: 'POST',
    body: JSON.stringify({ session_id: sessionId, path }),
  });
  if (data.error) throw new Error(data.error);
}

/** Ask the Pan server to reveal one Editor file in the OS file manager. */
export async function revealFileExternally(sessionId: string, path: string): Promise<void> {
  const data = await request<ApiFsGenericResponse>(`${BASE}/editor/reveal-external`, {
    method: 'POST',
    body: JSON.stringify({ session_id: sessionId, path }),
  });
  if (data.error) throw new Error(data.error);
}

export async function writeFile(
  sessionId: string,
  path: string,
  content: string,
): Promise<ApiFsWriteResponse> {
  const data = await request<ApiFsWriteResponse>(`${BASE}/fs/write`, {
    method: 'POST',
    body: JSON.stringify({ session_id: sessionId, path, content }),
  });
  if (data.error) throw new Error(data.error);
  return data;
}

export async function renameFs(
  sessionId: string,
  from: string,
  to: string,
): Promise<ApiFsGenericResponse> {
  const data = await request<ApiFsGenericResponse>(`${BASE}/fs/rename`, {
    method: 'POST',
    body: JSON.stringify({ session_id: sessionId, from, to }),
  });
  if (data.error) throw new Error(data.error);
  return data;
}

export async function deleteFs(sessionId: string, path: string): Promise<ApiFsGenericResponse> {
  const data = await request<ApiFsGenericResponse>(`${BASE}/fs/delete`, {
    method: 'POST',
    body: JSON.stringify({ session_id: sessionId, path }),
  });
  if (data.error) throw new Error(data.error);
  return data;
}

// ── Runtime issue classification schema ──

/** Read-only classification vocabulary shared with runtime issue reporting. */
export interface RuntimeIssueSchema {
  version: number;
  eventType: string;
  classification: string[];
}

export async function fetchRuntimeIssueSchema(): Promise<RuntimeIssueSchema> {
  return request<RuntimeIssueSchema>(`${BASE}/diagnostics/runtime-issues/schema`);
}

// ── App settings (config.json ui) ──

export interface PluginMessageSource {
  id: string;
  label: string;
  defaultEnabled: boolean;
  effectiveEnabled: boolean;
  /** Effective prompt-summary switch; never inherited from defaultEnabled. */
  effectiveSummaryEnabled: boolean;
}

export async function fetchPluginMessageSources(): Promise<{ sources: PluginMessageSource[] }> {
  return request(`${BASE}/plugins/message-sources`);
}

export async function fetchUiSettings(): Promise<Record<string, unknown>> {
  const data = await request<Record<string, unknown>>(`${BASE}/settings/ui`);
  return data || {};
}

export async function updateUiSettings(
  patch: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if ('errorNotificationExclusions' in patch) {
    const { lockerRequest } = await import('@/views/lockerModel');
    return lockerRequest(`${BASE}/settings/ui`, 'PUT', patch);
  }
  const data = await request<Record<string, unknown>>(`${BASE}/settings/ui`, {
    method: 'PUT',
    body: JSON.stringify(patch),
  });
  if (data.error) throw new Error(String(data.error));
  return data;
}

export async function fetchSessionLifecyclePreferences(): Promise<ApiSessionLifecyclePreferences> {
  return request<ApiSessionLifecyclePreferences>(`${BASE}/settings/session-lifecycle`);
}

export async function updateSessionLifecyclePreferences(
  preferences: ApiSessionLifecyclePreferences,
): Promise<ApiSessionLifecyclePreferences> {
  return request<ApiSessionLifecyclePreferences>(`${BASE}/settings/session-lifecycle`, {
    method: 'PUT',
    body: JSON.stringify(preferences),
  });
}

/** Read the registered Pan storage paths without enumerating directory contents. */
export async function fetchDataCatalog(): Promise<ApiDataCatalogResponse> {
  return request<ApiDataCatalogResponse>(`${BASE}/data/catalog`);
}

/** Read Data-owned retention settings and recent scan results. */
export async function fetchDataRetention(): Promise<ApiDataRetentionResponse> {
  return request<ApiDataRetentionResponse>(`${BASE}/settings/data-retention`);
}

/** Persist only Data-owned policies under config.json's data_retention key. */
export async function updateDataRetention(
  value: Pick<ApiDataRetentionResponse, 'policies'>,
): Promise<ApiDataRetentionResponse> {
  return request<ApiDataRetentionResponse>(`${BASE}/settings/data-retention`, {
    method: 'PUT',
    body: JSON.stringify(value),
  });
}

// ── Worker settings (config.json worker, hot-applied) ──

/**
 * Save worker lifecycle timeouts (seconds) to config.json and hot-apply
 * them via the backend (worker.reload_worker_config). Returns the
 * {before, after} diff in the same shape as reloadConfig('worker').
 */
export async function updateWorkerSettings(
  patch: Partial<
    Pick<ApiWorkerSettingsUpdateResponse['before'], 'timeout_sec' | 'task_timeout_sec' | 'idle_sec'>
  >,
): Promise<ApiWorkerSettingsUpdateResponse> {
  const data = await request<ApiWorkerSettingsUpdateResponse>(`${BASE}/settings/worker`, {
    method: 'PUT',
    body: JSON.stringify(patch),
  });
  if (data.error) throw new Error(data.error);
  return data;
}

// ── Scheduler (alarm-style scheduled tasks) ──

/**
 * Scheduler endpoints answer `{"ok":false,"error":{"code","message"}}`, i.e.
 * `data.error?.message`; the string form covers older bare-`error` handlers.
 */
function schedulerErrorMessage(error: SchedulerApiError): string {
  if (typeof error === 'string') return error;
  return error.message || String(error.code);
}

function throwSchedulerError(error: SchedulerApiError): never {
  throw new Error(schedulerErrorMessage(error));
}

export async function fetchScheduledTasks(): Promise<ScheduledTask[]> {
  const data = await request<ApiScheduledTasksResponse>(`${BASE}/scheduler/tasks`);
  if (data.error) throwSchedulerError(data.error);
  return data.tasks || [];
}

export async function createScheduledTask(
  input: ScheduledTaskInput,
): Promise<ScheduledTask> {
  const data = await request<ApiScheduledTaskResponse>(`${BASE}/scheduler/tasks`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
  if (data.error) throwSchedulerError(data.error);
  return data.task ?? ({ ...data } as unknown as ScheduledTask);
}

export async function updateScheduledTask(
  taskId: string,
  patch: ScheduledTaskPatch,
): Promise<ScheduledTask> {
  const data = await request<ApiScheduledTaskResponse>(
    `${BASE}/scheduler/tasks/${encodeURIComponent(taskId)}`,
    { method: 'PATCH', body: JSON.stringify(patch) },
  );
  if (data.error) throwSchedulerError(data.error);
  return data.task ?? ({ ...data } as unknown as ScheduledTask);
}

export async function deleteScheduledTask(taskId: string): Promise<ApiSchedulerActionResponse> {
  const data = await request<ApiSchedulerActionResponse>(
    `${BASE}/scheduler/tasks/${encodeURIComponent(taskId)}`,
    { method: 'DELETE' },
  );
  if (data.error) throwSchedulerError(data.error);
  return data;
}

export async function pauseScheduledTask(taskId: string): Promise<ScheduledTask> {
  const data = await request<ApiScheduledTaskResponse>(
    `${BASE}/scheduler/tasks/${encodeURIComponent(taskId)}/pause`,
    { method: 'POST' },
  );
  if (data.error) throwSchedulerError(data.error);
  return data.task ?? ({ ...data } as unknown as ScheduledTask);
}

export async function resumeScheduledTask(taskId: string): Promise<ScheduledTask> {
  const data = await request<ApiScheduledTaskResponse>(
    `${BASE}/scheduler/tasks/${encodeURIComponent(taskId)}/resume`,
    { method: 'POST' },
  );
  if (data.error) throwSchedulerError(data.error);
  return data.task ?? ({ ...data } as unknown as ScheduledTask);
}

export async function runScheduledTaskNow(taskId: string): Promise<ApiSchedulerActionResponse> {
  const data = await request<ApiSchedulerActionResponse>(
    `${BASE}/scheduler/tasks/${encodeURIComponent(taskId)}/run-now`,
    { method: 'POST' },
  );
  if (data.error) throwSchedulerError(data.error);
  return data;
}

export async function fetchTaskRuns(taskId: string, limit = 50): Promise<TaskRun[]> {
  const data = await request<ApiTaskRunsResponse>(
    `${BASE}/scheduler/tasks/${encodeURIComponent(taskId)}/runs?limit=${limit}`,
  );
  if (data.error) throwSchedulerError(data.error);
  return data.runs || [];
}

/** GET /api/scheduler/next — upcoming fire times (taskId omitted = all tasks). */
export async function fetchSchedulerNext(
  taskId: string | null,
  count = 5,
): Promise<SchedulerNextFire[]> {
  const params = new URLSearchParams({ count: String(count) });
  if (taskId) params.set('task_id', taskId);
  const data = await request<ApiSchedulerNextResponse>(`${BASE}/scheduler/next?${params.toString()}`);
  if (data.error) throwSchedulerError(data.error);
  return data.next || [];
}

export async function fetchSchedulerStatus(): Promise<SchedulerStatus> {
  const data = await request<ApiSchedulerStatusResponse>(`${BASE}/scheduler/status`);
  if (data.error) throwSchedulerError(data.error);
  return { running: data.running === true, tickSec: data.tickSec, dueScanned: data.dueScanned, lastTickAt: data.lastTickAt };
}

// ── Jobs (unified /api/jobs/*; PLAN §5) ──

interface ApiJobsResponse { ok?: boolean; jobs?: Job[]; pinMetadataStatus?: 'available' | 'unavailable'; error?: SchedulerApiError; }
interface ApiJobResponse { ok?: boolean; job?: Job; error?: SchedulerApiError; }
interface ApiJobKindsResponse { ok?: boolean; kinds?: JobKindMeta[]; error?: SchedulerApiError; }
interface ApiJobRunsResponse { ok?: boolean; runs?: JobRunRecord[]; error?: SchedulerApiError; }
interface ApiJobDeleteResponse { ok?: boolean; deleted?: boolean; jobId?: string; error?: SchedulerApiError; }

export interface CompletedJobRetentionRun {
  scannedAt: string;
  scanned: number;
  deleted: number;
  skipped: number;
  errorCount: number;
  errors: string[];
}

export interface CompletedJobRetentionSettings {
  enabled: boolean;
  days: number | null;
}

export type JobRetentionRule = 'completed' | 'failed' | 'timed_out' | 'cancelled' | 'logs';
export type JobRetentionRules = Record<JobRetentionRule, CompletedJobRetentionSettings>;

interface ApiCompletedJobRetentionResponse {
  ok?: boolean;
  settings?: CompletedJobRetentionSettings;
  rules?: JobRetentionRules;
  configValid?: boolean;
  configValidity?: Record<JobRetentionRule, boolean>;
  lastRun?: CompletedJobRetentionRun | null;
  lastRuns?: Record<JobRetentionRule, CompletedJobRetentionRun | null>;
  error?: SchedulerApiError;
}

/** GET /api/jobs/settings/completed-retention. */
export async function fetchCompletedJobRetentionSettings(): Promise<{
  settings: CompletedJobRetentionSettings;
  rules: JobRetentionRules;
  configValid: boolean;
  configValidity: Record<JobRetentionRule, boolean>;
  lastRun: CompletedJobRetentionRun | null;
  lastRuns: Record<JobRetentionRule, CompletedJobRetentionRun | null>;
}> {
  const data = await request<ApiCompletedJobRetentionResponse>(
    `${BASE}/jobs/settings/completed-retention`,
  );
  if (data.error) throwSchedulerError(data.error);
  if (!data.settings || !data.rules || !data.configValidity || !data.lastRuns) {
    throw new Error('Job retention settings missing');
  }
  return {
    settings: data.settings,
    rules: data.rules,
    configValid: data.configValid === true,
    configValidity: data.configValidity,
    lastRun: data.lastRun ?? null,
    lastRuns: data.lastRuns,
  };
}

/** PUT /api/jobs/settings/completed-retention. */
export async function updateCompletedJobRetentionSettings(
  rules: JobRetentionRules,
): Promise<{
  settings: CompletedJobRetentionSettings;
  rules: JobRetentionRules;
  configValid: boolean;
  configValidity: Record<JobRetentionRule, boolean>;
  lastRun: CompletedJobRetentionRun | null;
  lastRuns: Record<JobRetentionRule, CompletedJobRetentionRun | null>;
}> {
  const data = await request<ApiCompletedJobRetentionResponse>(
    `${BASE}/jobs/settings/completed-retention`,
    { method: 'PUT', body: JSON.stringify({ rules }) },
  );
  if (data.error) throwSchedulerError(data.error);
  if (!data.settings || !data.rules || !data.configValidity || !data.lastRuns) {
    throw new Error('Job retention settings missing');
  }
  return {
    settings: data.settings,
    rules: data.rules,
    configValid: data.configValid === true,
    configValidity: data.configValidity,
    lastRun: data.lastRun ?? null,
    lastRuns: data.lastRuns,
  };
}

/** GET /api/jobs — 全 kind 列表（客户端排序/筛选）。 */
export async function fetchJobs(
  onPinMetadataStatus?: (status: 'available' | 'unavailable') => void,
): Promise<Job[]> {
  const data = await request<ApiJobsResponse>(`${BASE}/jobs`);
  if (data.error) throwSchedulerError(data.error);
  onPinMetadataStatus?.(data.pinMetadataStatus === 'unavailable' ? 'unavailable' : 'available');
  return data.jobs || [];
}

/** GET /api/jobs/kinds — kind 元数据（中文 label + 能力位）。 */
export async function fetchJobKinds(): Promise<JobKindMeta[]> {
  const data = await request<ApiJobKindsResponse>(`${BASE}/jobs/kinds`);
  if (data.error) throwSchedulerError(data.error);
  return data.kinds || [];
}

/** GET /api/jobs/{id} — 详情（结构化 source/target 视图）。 */
export async function fetchJob(jobId: string): Promise<Job> {
  const data = await request<ApiJobResponse>(`${BASE}/jobs/${encodeURIComponent(jobId)}`);
  if (data.error) throwSchedulerError(data.error);
  if (!data.job) throw new Error('job missing in response');
  return data.job;
}

/** POST /api/jobs — creates one of the kinds advertised as creatable by /api/jobs/kinds. */
export async function createJob(input: JobCreateInput): Promise<Job> {
  const data = await request<ApiJobResponse>(`${BASE}/jobs`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
  if (data.error) throwSchedulerError(data.error);
  if (!data.job) throw new Error('job missing in response');
  return data.job;
}

/** PATCH /api/jobs/{id} — kind-specific editable fields; unsupported fields are rejected. */
export async function patchJob(jobId: string, patch: JobPatchInput): Promise<Job> {
  const data = await request<ApiJobResponse>(`${BASE}/jobs/${encodeURIComponent(jobId)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
  if (data.error) throwSchedulerError(data.error);
  if (!data.job) throw new Error('job missing in response');
  return data.job;
}

/** Unified Job API. The legacy endpoints remain available for old records. */
export async function fetchActionRegistry(): Promise<ActionRegistry> {
  return request<ActionRegistry>(`${BASE}/actions`);
}

async function protectedJobRequest<T>(path: string, method: string, body?: unknown): Promise<T> {
  const { automationRequest, AutomationError } = await import('@/stores/automationStore');
  try { return await automationRequest<T>(path, method, body); }
  catch (error) { if (error instanceof AutomationError) throw new ApiRequestError(error.status, error.message); throw error; }
}

export async function createActionJob(config: import('@/types/jobs').UnifiedJobConfig): Promise<Job> {
  const data = await protectedJobRequest<{ job?: Job; error?: SchedulerApiError }>('jobs/action-jobs', 'POST', { config });
  if (data.error) throwSchedulerError(data.error);
  if (!data.job) throw new Error('unified job missing in response');
  return fetchJob(data.job.jobId);
}

export async function updateActionJob(jobId: string, config: import('@/types/jobs').UnifiedJobConfig, expectedRevision: number): Promise<Job> {
  const data = await protectedJobRequest<{ job?: Job; error?: SchedulerApiError }>(`jobs/action-jobs/${encodeURIComponent(jobId)}`, 'PUT', { config, expectedRevision });
  if (data.error) throwSchedulerError(data.error);
  if (!data.job) throw new Error('unified job missing in response');
  return fetchJob(data.job.jobId);
}

export interface CompleteJobTemplate {
  id: string; name: string; description?: string; revision: number; usable: boolean;
  config: import('@/types/jobs').UnifiedJobConfig;
}

export async function fetchCompleteJobTemplates(): Promise<CompleteJobTemplate[]> {
  const data = await request<{ templates: CompleteJobTemplate[] }>(`${BASE}/jobs/job-templates`);
  return data.templates;
}

export async function saveCompleteJobTemplate(item: Partial<CompleteJobTemplate>, expectedRevision: number): Promise<CompleteJobTemplate> {
  const data = await protectedJobRequest<{ item: CompleteJobTemplate }>(`jobs/job-templates${item.id ? '/' + encodeURIComponent(item.id) : ''}`, item.id ? 'PUT' : 'POST', { item, expectedRevision });
  return data.item;
}

export async function instantiateCompleteJobTemplate(template: CompleteJobTemplate, idempotencyKey: string): Promise<Job> {
  const data = await protectedJobRequest<{ job: Job }>(`jobs/job-templates/${encodeURIComponent(template.id)}/instantiate`, 'POST', { expectedRevision: template.revision, idempotencyKey });
  return fetchJob(data.job.jobId);
}

export async function deleteCompleteJobTemplate(template: CompleteJobTemplate): Promise<void> {
  await protectedJobRequest(`jobs/job-templates/${encodeURIComponent(template.id)}?expectedRevision=${template.revision}`, 'DELETE');
}

export async function fetchActionJobSchema(actionId?: string): Promise<unknown> {
  return request<unknown>(`${BASE}/jobs/action-jobs/schema${actionId ? `?actionId=${encodeURIComponent(actionId)}` : ''}`);
}

export async function mutateActionJob(job: Job, operation: 'run-now' | 'cancel' | 'delete' | 'retry' | 'confirm-recovery'): Promise<void> {
  if (job.configRevision == null) throw new ApiRequestError(409, 'Missing configuration revision; reload first');
  const path = `jobs/action-jobs/${encodeURIComponent(job.jobId)}`;
  await protectedJobRequest(operation === 'delete' ? `${path}?expectedRevision=${job.configRevision}` : `${path}/${operation}`,
    operation === 'delete' ? 'DELETE' : 'POST', operation === 'delete' ? undefined : { expectedRevision: job.configRevision,
      ...(['retry','confirm-recovery'].includes(operation) ? { confirm: true } : {}) });
}

/** DELETE /api/jobs/{id}。 */
export async function deleteJob(jobId: string): Promise<void> {
  const data = await request<ApiJobDeleteResponse>(
    `${BASE}/jobs/${encodeURIComponent(jobId)}`,
    { method: 'DELETE' },
  );
  if (data.error) throwSchedulerError(data.error);
}

/** GET /api/jobs/{id}/runs?limit= — 执行历史（最新在前，limit 1..500）。 */
export async function fetchJobRuns(jobId: string, limit = 50): Promise<JobRunRecord[]> {
  const data = await request<ApiJobRunsResponse>(
    `${BASE}/jobs/${encodeURIComponent(jobId)}/runs?limit=${limit}`,
  );
  if (data.error) throwSchedulerError(data.error);
  return data.runs || [];
}

/** POST /api/jobs/{id}/run-now — manually trigger a scheduled-task action. */
export async function runJobNow(jobId: string): Promise<Job> {
  const data = await request<ApiJobResponse>(
    `${BASE}/jobs/${encodeURIComponent(jobId)}/run-now`,
    { method: 'POST' },
  );
  if (data.error) throwSchedulerError(data.error);
  if (!data.job) throw new Error('job missing in response');
  return data.job;
}

/** Persist Pan-owned presentation metadata for every Job kind/owner. */
export async function pinJob(jobId: string, pinned: boolean): Promise<Job> {
  const data = await request<ApiJobResponse>(`${BASE}/jobs/${encodeURIComponent(jobId)}/pin`, {
    method: 'PUT', body: JSON.stringify({ pinned }),
  });
  if (data.error) throwSchedulerError(data.error);
  if (!data.job) throw new Error('job missing in response');
  return data.job;
}

export interface WorkdirRetentionResult {
  candidates: Array<{ name: string; path: string; modifiedAt: string; entries: number }>;
  results: Array<{ name: string; deleted: boolean; reason?: string }>;
  scanned: number;
  deleted: number;
  skipped: number;
  skipReasons: Record<string, number>;
  error: string | null;
}

export function scanWorkdirs(days: number, names?: string[]): Promise<WorkdirRetentionResult> {
  return request(`${BASE}/settings/workdir-retention/${names ? 'delete' : 'preview'}`, {
    method: 'POST', body: JSON.stringify(names ? { days, names } : { days }),
  });
}

/** Explicit wake is separate from broadcast and uses the server's Behavior setting. */
export async function wakeSessions(sessionIds: string[], clientMessageId: string = crypto.randomUUID()): Promise<void> {
  const data = await request<{ok: boolean; results: {sessionId: string; status: string; result?: string; error?: {message?: string}}[]}>(
    `${BASE}/sessions/wake`, { method: 'POST', body: JSON.stringify({ sessionIds, clientMessageId }) },
  );
  if (!data.ok) throw new Error(data.results.filter(row => row.status !== 'queued')
    .map(row => `${row.sessionId}: ${row.result || row.error?.message || 'Wake failed'}`).join('; '));
}

/** Request cancellation through the existing process/message lifecycle, never DELETE. */
export async function cancelJob(jobId: string): Promise<void> {
  const data = await request<{ error?: { code: string; message: string } }>(`${BASE}/background-jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' });
  if (data.error) throwSchedulerError(data.error);
}

/** Original background registry records, without unified compatibility projections. */
export async function fetchLegacyJob(jobId: string): Promise<Record<string, unknown>> {
  const data = await request<Record<string, unknown> & { error?: SchedulerApiError }>(`${BASE}/background-jobs/${encodeURIComponent(jobId)}`);
  if (data.error) throwSchedulerError(data.error);
  return data;
}

/** Legacy retry creates another background-process Job; it is not an Attempt. */
export async function retryLegacyJob(jobId: string): Promise<void> {
  const data = await request<{ error?: SchedulerApiError }>(`${BASE}/background-jobs/${encodeURIComponent(jobId)}/retry`, { method: 'POST' });
  if (data.error) throwSchedulerError(data.error);
}
