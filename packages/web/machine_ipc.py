"""Existing same-user plugin IPC -> explicitly scoped Core operations.

There is no HTTP machine token and no network-accessible credential exchange.
Session IDs select a principal only after the original OS-local IPC boundary.
"""
import re
from urllib.parse import parse_qs, unquote, urlsplit

import httpx

from packages.plugins.lifecycle import io
from packages.core.agent_control import actor

_MARKER = object()
_SCOPE = 'pan.core.machine-ipc'

METADATA = {
    '/api/adapters', '/api/models', '/api/model-catalog',
    '/api/automation/system-fields', '/api/cbc/projects', '/api/kimi/workspaces',
    '/api/cbc/sessions', '/api/kimi/sessions', '/api/codex/sessions',
    '/api/claude/sessions', '/api/opencode/sessions', '/api/codex/quota',
}
SESSION = re.compile(r'/api/sessions/([a-zA-Z0-9_-]+)(?:/(?:managers|messages/[^/]+|usage|workspaces|handoff|reminders(?:/[^/]+)?|worker/(?:kill|delayed-restart)))?')
SELF = re.compile(r'/api/(?:self-queue/(?:read|consume|report-status|report-consume)|terminal-tools/[a-z_-]+|(?:reminding-card|locker-message|interaction-card)-tools/[a-z_-]+)')
CONTROL = {'/api/spawn', '/api/task', '/api/assign', '/api/send', '/api/notify',
           '/api/claim', '/api/unclaim', '/api/readonly', '/api/report-subscribe',
           '/api/report-unsubscribe', '/api/notifications/send', '/api/sessions/broadcast',
           '/api/sessions/batch-delete', '/api/qq/subscribe', '/api/qq/unsubscribe',
           '/api/wechat/subscribe', '/api/wechat/unsubscribe'}


class RemoteScope:
    """All-Session coordinator scope, explicitly without a Session identity."""
    id = None
    restrict_to_managed = False
    can_claim_unmanaged = False
    managed = ()


def remote_permit(method, path, body, get_session):
    from packages.automation.authorization import object_path
    if not isinstance(method, str) or not isinstance(path, str) or not isinstance(body, dict):
        return False
    try:
        route = urlsplit(path).path
    except ValueError:
        return False
    if (object_path(path) or SELF.fullmatch(route) or route in {
            '/api/claim', '/api/unclaim', '/api/readonly', '/api/report-subscribe',
            '/api/report-unsubscribe', '/api/notifications/send',
            '/api/qq/subscribe', '/api/qq/unsubscribe', '/api/wechat/subscribe',
            '/api/wechat/unsubscribe'} or '/reminders' in route or route.endswith('/managers')
            or route.startswith(('/api/agent-inbox/', '/api/interaction-cards/'))):
        return False
    if any(key in body for key in ('managerId', 'creatorSessionId', 'sourceSessionId', 'callerSessionId')):
        return False
    return permit(RemoteScope(), method, path, body, get_session)


def trusted(scope):
    return scope.get(_SCOPE) is _MARKER


def denied():
    return {'ok': False, 'error': {'code': 'permission_denied', 'message': 'Outside bound Core IPC scope'}}


def session_allowed(caller, target):
    return (isinstance(target, str) and bool(target) and
            (target == caller.id or not caller.restrict_to_managed or target in caller.managed))


def targets(body, query):
    result = []
    for key in ('sessionId', 'targetSessionId', 'targetSessionIds', 'sessionIds', 'ownerSessionId'):
        value = body.get(key)
        if value is not None:
            result.extend(value if isinstance(value, list) else [value])
        result.extend(query.get(key, []))
    return result


def control_blocked(method, path, body, get_session):
    """Readonly fence on the existing Agent transport's reachable mutations.

    This does not grant access or change the transport allowlist. Resolve
    implicit targets (reimport, scheduled records, Worker IDs) as well as IDs
    in the body/path; source/role labels never decide whether this is an Agent.
    """
    if method in {'GET', 'HEAD'}:
        return False
    parsed = urlsplit(path)
    route = parsed.path
    # Generic commands retain their existing Grant/lifecycle contract. A target
    # here is routing/notification metadata, not a direct Session control call.
    # Native Session-message Jobs still use their original source validation.
    if (route == '/api/background-jobs' or route.startswith('/api/background-jobs/')
            or route == '/api/scheduler/tasks' or route.startswith('/api/scheduler/tasks/')):
        return False
    ids = targets(body, parse_qs(parsed.query))
    if isinstance(body.get('session_id'), str) and not route.endswith('/import'):
        ids.append(body['session_id'])
    match = SESSION.fullmatch(route)
    if match:
        ids.append(match[1])
    # Handoff modifies both source and existing destination.
    for key in ('targetSessionId', 'sourceSessionId'):
        if route.endswith('/handoff') and body.get(key):
            ids.append(body[key])
    if body.get('workerId'):
        from packages.core import worker
        w = worker.workers.get(body['workerId'])
        if w:
            ids.append(w.session_id)
    imported = re.fullmatch(r'/api/(?:adapters/)?(cbc|kimi|codex|claude|opencode)/(?:sessions/)?import', route)
    if imported:
        from packages.core import session
        adapter = imported[1]
        ids.extend(s.id for s in session.list_all(load_history=False)
                   if s.adapter == adapter and s.cli_session_id == body.get('session_id'))
    scheduled = re.fullmatch(r'/api/scheduler/tasks/([^/]+)(?:/(?:pause|resume|run-now))?', route)
    if scheduled:
        from packages.scheduler import store
        ids.extend(targets(store.get_task(scheduled[1]) or {}, {}))
    job = re.fullmatch(r'/api/background-jobs/(job_[a-zA-Z0-9_-]+)(?:/(?:cancel|retry))?', route)
    if job:
        from packages.core import background_jobs
        ids.extend(targets(background_jobs.get(job[1]) or {}, {}))
    return any((s := get_session(sid)) is not None and s.readonly_session
               for sid in ids if isinstance(sid, str))


def readonly_denied():
    from packages.core.worker import READONLY_SESSION_ERROR
    return {'ok': False, 'error': {'code': 'readonly_session', 'message': READONLY_SESSION_ERROR}}


def permit(caller, method, path, body, get_session):
    parsed = urlsplit(path)
    route = parsed.path
    if unquote(route) != route:
        # MCP quotes durable pan: IDs. Permit that canonical GET segment only;
        # encoded slashes, traversal, percent escapes and other routes stay denied.
        message = re.fullmatch(r'/api/sessions/([a-zA-Z0-9_-]+)/messages/(pan%3A[^/]+)', route)
        if method != 'GET' or message is None:
            return False
        from packages.core.session import is_pan_message_id
        if not is_pan_message_id(unquote(message[2])):
            return False
        route = unquote(route)
    if (parsed.scheme or parsed.netloc or parsed.fragment or not path.startswith('/api/')
            or any(p in {'.', '..'} for p in route.split('/'))):
        return False
    query = parse_qs(parsed.query)
    if method not in {'GET', 'POST', 'PUT', 'PATCH', 'DELETE'} or not isinstance(body, dict):
        return False
    if any(key in body and body[key] != caller.id for key in
           ('managerId', 'creatorSessionId', 'sourceSessionId', 'callerSessionId')):
        return False
    if any(not session_allowed(caller, target) for target in targets(body, query)):
        # Claim has its own existing server owner fence; only allow a caller
        # with the original canClaimUnmanaged capability to attempt it.
        if route != '/api/claim' or not caller.can_claim_unmanaged:
            return False
        target = get_session(body.get('sessionId', ''))
        if target is not None and target.managed_by not in (None, '', caller.id):
            return False
    match = SESSION.fullmatch(route)
    if match:
        if not session_allowed(caller, match[1]):
            return False
        # MCP does not offer browser queue/permissions endpoints. In particular
        # a raw transport call cannot rewrite its caller's capability flags.
        if method == 'PATCH' and any(key in body for key in ('panAccess', 'managed', 'managedBy', 'restrictToManaged')):
            return False
        return True
    if SELF.fullmatch(route):
        return method == 'POST'
    if route in CONTROL:
        return method == 'POST'
    if route in METADATA or route in {'/api/sessions', '/api/list'}:
        return method == 'GET' or route == '/api/sessions' and method == 'POST'
    if route == '/api/history/search':
        return method == 'GET' and len(query.get('sessionId', [])) == 1
    if re.fullmatch(r'/api/workspaces(?:/[a-zA-Z0-9_-]+)?', route):
        return method in {'GET', 'POST', 'DELETE'}
    if re.fullmatch(r'/api/(?:cbc|kimi|codex|claude|opencode)/import', route):
        return method == 'POST'
    if re.fullmatch(r'/api/agent-inbox/(?:list|read|consume|subscribe|unsubscribe|mode|backlog|recover)', route):
        return method == 'POST'
    if re.fullmatch(r'/api/interaction-cards/[^/]+(?:/receipt)?', route):
        return method == 'GET' and len(query.get('ownerSessionId', [])) == 1
    if route in {'/api/background-jobs', '/api/session-message-jobs'}:
        return method == 'GET' or method == 'POST' and bool(targets(body, query))
    if route == '/api/scheduler/tasks':
        return method == 'GET' or method == 'POST' and bool(targets(body, query))
    scheduled = re.fullmatch(r'/api/scheduler/tasks/([^/]+)(?:/(?:pause|resume|run-now|runs))?', route)
    if scheduled:
        from packages.scheduler import store
        record = store.get_task(scheduled[1])
        return (record is None and method == 'GET' or record is not None
                and bool(targets(record, {}))
                and all(session_allowed(caller, sid) for sid in targets(record, {})))
    job = re.fullmatch(r'/api/background-jobs/(job_[a-zA-Z0-9_-]+)(?:/(?:cancel|retry))?', route)
    if job:
        from packages.core import background_jobs
        record = background_jobs.get(job[1])
        if record is None:
            return method == 'GET'
        owned = targets(record, {})
        return bool(owned) and all(session_allowed(caller, sid) for sid in owned)
    return False


def _core_response(response, method, path):
    if response.status_code < 400:
        return response.json()
    result = {'ok': False, 'error': {'code': response.status_code, 'message': 'Core IPC operation rejected'}}
    if method == 'GET' and urlsplit(path).path == '/api/history/search' and response.status_code == 409:
        try:
            detail = response.json().get('detail')
        except (ValueError, AttributeError):
            detail = None
        if isinstance(detail, dict) and detail.get('code') == 'history_search_cursor_expired':
            result['detail'] = {
                'code': 'history_search_cursor_expired',
                'message': 'Search results changed or the cursor is invalid or expired; start a new search.',
            }
    return result


def bind(runtime, app, get_session):
    async def remote(token, method, path, body):
        from packages.core.config import load_config
        from packages.remote.mcp_gateway import AccessGuard, validate_config
        import jwt
        settings = (await io(load_config)).get('mcp_remote') or {}
        try:
            issuer, audience, _ = validate_config(settings)
            if not isinstance(token, str) or not token:
                return denied()
            # Revalidate against this Core's policy on every invocation, including
            # expiry. The gateway cannot choose the Core issuer/audience or scope.
            await io(AccessGuard(None, issuer, audience).verify, token)
        except (KeyError, TypeError, ValueError, OSError, jwt.PyJWTError):
            return denied()
        body = {} if body is None else body
        if not await io(remote_permit, method, path, body, get_session):
            return denied()
        if await io(control_blocked, method, path, body, get_session):
            return readonly_denied()
        async def transport(scope, receive, send):
            scope[_SCOPE] = _MARKER
            with actor('agent'):
                await app(scope, receive, send)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=transport),
                                     base_url='http://ipc', trust_env=False, follow_redirects=False) as client:
            response = await client.request(method, path, json=body if method != 'GET' else None)
        return _core_response(response, method, path)
    runtime.remote_http = remote

    async def cli(method, path, body, instance=None):
        if (method, path) not in {
            ('GET', '/api/main/identity'), ('POST', '/api/main/exit'),
            ('POST', '/api/main/restart'), ('POST', '/api/main/console'),
            ('POST', '/api/internal/main/shutdown'),
        }:
            return denied()
        headers = {}
        if isinstance(instance, dict):
            headers = {'X-Pan-Expected-Pid': str(instance.get('pid')),
                       'X-Pan-Expected-Created-At': str(instance.get('createdAt'))}
        async def transport(scope, receive, send):
            scope[_SCOPE] = _MARKER
            await app(scope, receive, send)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=transport, client=('127.0.0.1', 0)),
                                     base_url='http://ipc', trust_env=False, follow_redirects=False) as client:
            response = await client.request(method, path, json=body if method != 'GET' else None, headers=headers)
        if response.status_code >= 400:
            return {'ok': False, 'error': {'code': response.status_code, 'message': 'Lifecycle IPC rejected'}}
        return response.json()
    runtime.cli_http = cli

    async def call(sid, method, path, body):
        caller = await io(get_session, sid)
        if caller is None or not isinstance(path, str):
            return denied()
        body = {} if body is None else body
        if not await io(permit, caller, method, path, body, get_session):
            return denied()
        if await io(control_blocked, method, path, body, get_session):
            return readonly_denied()
        headers = {'X-Pan-Queue-Caller': caller.id, 'X-Pan-Terminal-Caller': caller.id}
        async def transport(scope, receive, send):
            scope[_SCOPE] = _MARKER
            with actor('agent'):
                await app(scope, receive, send)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=transport, client=('127.0.0.1', 0)),
                                     base_url='http://ipc', trust_env=False, follow_redirects=False) as client:
            response = await client.request(method, path, json=body if method != 'GET' else None, headers=headers)
        result = _core_response(response, method, path)
        if caller.restrict_to_managed and isinstance(result, dict):
            for key in ('sessions', 'workers'):
                if isinstance(result.get(key), list):
                    result[key] = [item for item in result[key] if isinstance(item, dict)
                                   and session_allowed(caller, item.get('sessionId', item.get('id')))]
            if isinstance(result.get('jobs'), list):
                result['jobs'] = [job for job in result['jobs'] if targets(job, {})
                                  and all(session_allowed(caller, sid) for sid in targets(job, {}))]
            if isinstance(result.get('tasks'), list):
                result['tasks'] = [item for item in result['tasks'] if targets(item, {})
                                   and all(session_allowed(caller, sid) for sid in targets(item, {}))]
        return result
    runtime.core_http = call
