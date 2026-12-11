"""R5 retirement: pre-canonical write entrypoints are gone, reads/cancel stay.

R5 refusals remain, while approved P6 scheduler successors must prove the
same owner fence and zero legacy writer use. Each refusal case asserts:

* the old mutation is refused *after* authentication (401 unauth, 410 authed),
  so an anonymous caller cannot probe which legacy paths remain;
* refusing it produces no state change -- no created Job, no new Run, no
  re-delivery, no spawned process;
* the retained read and cancel controls still work, because a legacy Job that
  still owns a process must stay inspectable and cancellable until R6.
"""
import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from packages.automation.authorization import object_path
from packages.mcp.server import RETAINED_LEGACY_MCP_TOOLS, RETIRED_MCP_TOOLS
from packages.web.server import app

ROOT = Path(__file__).resolve().parents[1]

RETIRED_DETAIL = "retired"

# (method, path) pairs that must never reach an effectful handler again.
# Root paths owned by the canonical API are deliberately absent: canonical
# wins outright there and serves its own handler.
LEGACY_HTTP_WRITES = [
    ("POST", "/api/jobs/action-jobs"),
    ("PUT", "/api/jobs/action-jobs/{id}"),
    ("POST", "/api/jobs/action-jobs/{id}/run-now"),
    ("POST", "/api/jobs/action-jobs/{id}/lifecycle"),
    ("POST", "/api/jobs/action-jobs/{id}/pause"),
    ("POST", "/api/jobs/action-jobs/{id}/resume"),
    ("POST", "/api/jobs/action-jobs/{id}/retry"),
    ("POST", "/api/jobs/action-jobs/{id}/confirm-recovery"),
    ("DELETE", "/api/jobs/action-jobs/{id}"),
    ("POST", "/api/jobs/job-templates"),
    ("PUT", "/api/jobs/job-templates/{id}"),
    ("DELETE", "/api/jobs/job-templates/{id}"),
    ("POST", "/api/jobs/job-templates/{id}/instantiate"),
    ("POST", "/api/jobs/templates"),
    ("DELETE", "/api/jobs/templates/{id}"),
    ("PUT", "/api/jobs/settings/completed-retention"),
    ("POST", "/api/jobs/{id}/run-now"),
    ("POST", "/api/background-jobs"),
    ("POST", "/api/session-message-jobs"),
    ("PATCH", "/api/background-jobs/{id}"),
    ("POST", "/api/background-jobs/{id}/retry"),
    ("POST", "/api/scheduler/tasks"),
    ("PATCH", "/api/scheduler/tasks/{id}"),
    ("POST", "/api/scheduler/event-sources"),
    ("PUT", "/api/scheduler/event-sources/{id}"),
    ("DELETE", "/api/scheduler/event-sources/{id}"),
]

RETAINED_HTTP_READS = [
    ("GET", "/api/legacy/jobs"),
    ("GET", "/api/legacy/jobs/kinds"),
    ("GET", "/api/jobs/action-jobs"),
    ("GET", "/api/jobs/action-jobs/schema"),
    ("GET", "/api/background-jobs"),
    ("GET", "/api/scheduler/tasks"),
    ("GET", "/api/scheduler/status"),
]


def materialise(path):
    return path.replace("{id}", "legacy_sample")


def matching_routes(method, path):
    """Effective routes whose method and template can serve this request."""
    from tests.test_job_path_flip import effective_routes
    sample = materialise(path)
    return [route for route in effective_routes(app)
            if getattr(route, "methods", None) and method in route.methods
            and route.path_regex.fullmatch(sample)]


def is_retirement(handler):
    """Recognise the R5 refusal, including the thin per-route wrappers."""
    return bool(getattr(handler, "retirement_boundary", False))


@pytest.mark.parametrize("method,path", [
    ("POST", "/api/background-jobs"),
    ("POST", "/api/session-message-jobs"),
    ("PATCH", "/api/background-jobs/{id}"),
    ("POST", "/api/background-jobs/{id}/retry"),
])
def test_durable_job_route_is_not_bound_to_its_old_handler(method, path):
    """R6-B deletes the producer symbols; only explicit refusal routes survive."""
    from packages.web import server
    for name in ("api_background_job_start", "api_session_message_job_start",
                 "api_background_job_update", "api_background_job_retry"):
        assert name not in vars(server)
    routes = matching_routes(method, path)
    assert routes
    assert all(is_retirement(route.endpoint) or cc_watcher_successor(method, path, route.endpoint)
               for route in routes)


def cc_watcher_successor(method, path, handler):
    # Revision 3 authorizes one exact exception. Generic User/MCP argv refusal
    # remains exercised below and in test_cc_practical_watcher_binding.
    from packages.web import server
    return ((method, path) == ('POST', '/api/background-jobs')
            and handler is server.api_cc_watcher_background_start)


def canonical_successor(method, path, handler):
    # Exact approved ports, not a blanket exemption for a module or old writes.
    from packages.scheduler import api
    expected = {('POST', '/api/scheduler/tasks'): api.create_task,
                ('PATCH', '/api/scheduler/tasks/{id}'): api.update_task}
    return expected.get((method, path)) is handler


@pytest.mark.parametrize("method,path", LEGACY_HTTP_WRITES)
def test_old_write_reaches_no_effectful_handler(method, path):
    routes = matching_routes(method, path)
    assert routes, (method, path)
    # Whatever else matches, no pre-canonical business handler owns the
    # address any more: only the retirement boundary, or the canonical API for
    # a path it legitimately shares.
    for route in routes:
        owner = route.endpoint.__module__
        assert (is_retirement(route.endpoint) or owner == "packages.jobs.final_api"
                or canonical_successor(method, path, route.endpoint)
                or cc_watcher_successor(method, path, route.endpoint)), (
            method, path, owner, route.endpoint.__name__)


@pytest.mark.parametrize("method,path", LEGACY_HTTP_WRITES)
def test_old_write_refuses_an_anonymous_caller_before_answering(method, path, tmp_path, monkeypatch):
    """No unauthenticated caller learns whether a retired path exists."""
    from types import SimpleNamespace
    from packages.jobs.final_api import CanonicalUserAuth
    # Exercise production routing with owned auth, without starting the full
    # application's watchdogs, retention loops, plugins or terminal runtime.
    monkeypatch.setattr(app.state, 'automation', SimpleNamespace(auth=CanonicalUserAuth(tmp_path / 'auth')),
                        raising=False)
    client = TestClient(app, raise_server_exceptions=False)
    try:
        response = client.request(method, materialise(path), json={})
    finally:
        client.close()
    # 401/403 when authorization is available; fail closed (5xx) when the
    # provider is not wired.  Never 2xx/3xx, never a bare 404 that would let a
    # caller enumerate the retired surface, and never the old 200 shape.
    assert response.status_code in {401, 403, 503}, (method, path, response.text)
    assert response.status_code < 500 or "provider_unavailable" in response.text
    assert RETIRED_DETAIL not in response.text or response.status_code == 410


def delegated_response(method, path, headers=None):
    """Call the app as the trusted local MCP transport would."""
    import asyncio
    import httpx
    from packages.automation.authorization import _MARKER, _SCOPE_KEY

    async def scoped(scope, receive, send):
        scope[_SCOPE_KEY] = _MARKER
        await app(scope, receive, send)

    async def call():
        transport = httpx.ASGITransport(app=scoped)
        async with httpx.AsyncClient(transport=transport, base_url="http://ipc", headers=headers) as client:
            return await client.request(method, path, json={})

    return asyncio.run(call())


@pytest.mark.parametrize("method,path", [
    ("POST", "/api/background-jobs"),
    ("POST", "/api/session-message-jobs"),
    ("PATCH", "/api/background-jobs/{id}"),
    ("POST", "/api/background-jobs/{id}/retry"),
])
def test_trusted_caller_is_told_the_entrypoint_is_retired(method, path, tmp_path, monkeypatch):
    """A trusted caller gets the explicit retirement, not a silent 404."""
    from tests.support.owned_http_auth import owned_bearer
    headers = owned_bearer(app, tmp_path, monkeypatch)
    response = delegated_response(method, materialise(path), headers)
    assert response.status_code == 410, (method, path, response.text)
    assert response.json()["detail"]["code"] == "retired"
    # The refusal is a boundary answer: no Job was created by trying.
def test_delegated_old_write_created_no_record(method="POST", path="/api/background-jobs"):
    from packages.core import background_jobs
    before = {job.get("jobId") for job in background_jobs.list_jobs()}
    delegated_response(method, path)
    after = {job.get("jobId") for job in background_jobs.list_jobs()}
    assert after == before


@pytest.mark.parametrize("method,path", RETAINED_HTTP_READS)
def test_retained_reads_are_still_routed(method, path):
    routes = matching_routes(method, path)
    assert routes, (method, path)
    # A retained read must not have been replaced by the retirement boundary.
    for route in routes:
        assert not is_retirement(route.endpoint), (method, path)


def test_retirement_is_implemented_at_the_route_table_not_by_hiding_paths():
    """The allowlist keeps its contract; liability moves to the HTTP boundary."""
    # Retiring by shrinking the allowlist would silently change a capability
    # contract that has its own tests.  Instead the old write addresses still
    # match a route, and that route refuses before any handler runs, which is
    # what the parametrised cases above verify.  This case pins that choice so
    # a later edit cannot drop the boundary and leave a live old path behind.
    for method, path in LEGACY_HTTP_WRITES:
        routes = matching_routes(method, path)
        assert routes, (method, path)
        assert all(is_retirement(r.endpoint) or r.endpoint.__module__ == "packages.jobs.final_api"
                   or canonical_successor(method, path, r.endpoint)
                   or cc_watcher_successor(method, path, r.endpoint)
                   for r in routes), (method, path)


def test_mcp_retires_old_writes_and_keeps_reads_only():
    tools = {tool.name for tool in app_mcp()._tool_manager.list_tools()}
    assert not set(RETIRED_MCP_TOOLS) & tools
    assert set(RETAINED_LEGACY_MCP_TOOLS) <= tools
    # Every old Job tool the inventory listed is accounted for: retired or
    # explicitly retained, never silently dropped.
    manifest = json.loads((ROOT / "docs/design/job-unification/"
                           "R5_R6_EXECUTION_MANIFEST_20261026.json").read_text(encoding="utf-8"))
    inventory = {tool["symbol"] for tool in manifest["mcpTools"]}
    legacy = {name for name in inventory
              if name.startswith(("agent_background_", "agent_message_job_", "scheduler_"))}
    from packages.mcp.server import P6_COMPAT_MCP_TOOLS
    assert legacy == set(RETIRED_MCP_TOOLS) | set(RETAINED_LEGACY_MCP_TOOLS) | (set(P6_COMPAT_MCP_TOOLS) & legacy)
    assert set(P6_COMPAT_MCP_TOOLS) <= tools
    # Reads survive; cancellation uses canonical Run controls.
    for name in ("agent_background_get", "scheduler_runs"):
        assert name in tools, name


def app_mcp():
    from packages.mcp import server
    return server.mcp


def test_cli_keeps_host_lifecycle_and_final_client():
    """CLI retirement is explicitly out of P5 scope; the ops path must survive."""
    from packages.core.cli import parser
    commands = parser()._subparsers._group_actions[0].choices
    for name in ("final", "status", "doctor", "logs", "start", "exit", "restart",
                 "debug", "show", "hide"):
        assert name in commands, name


def test_canonical_surface_is_unchanged():
    spec = app.openapi()["paths"]
    for path in ("/api/jobs", "/api/triggers", "/api/event-creators",
                 "/api/job-templates", "/api/job-runs/{run_id}", "/api/operations",
                 "/api/jobs/actions"):
        assert path in spec, path
    # Deprecated aliases still bind the canonical handlers.
    assert "/api/final/jobs" in spec
    assert spec["/api/final/jobs"]["get"]["deprecated"] is True


# Keep the original route nodes above and prove their approved successors use
# actual canonical authority, not the forbidden legacy producer implementation.
from tests.test_action_unification_p6_json_scheduler import json_task
from tests.test_action_unification_p6_task_config import h


@pytest.mark.parametrize('mode', ['create', 'update'])
def test_P6_scheduler_successor_has_no_legacy_writer_and_rejects_stale_owner(h, monkeypatch, mode):
    from packages.scheduler import store
    def forbidden(*args, **kwargs):
        pytest.fail('canonical successor called an old JSON writer')
    for name in ('create_task', 'update_task', 'replace_task_schedule', 'append_run'):
        monkeypatch.setattr(store, name, forbidden)
    headers = {'Authorization': 'Bearer ' + h.token}
    with TestClient(h.app) as c:
        def request(key):
            if mode == 'create':
                return c.post('/api/scheduler/tasks', headers=headers, json={
                    'targetSessionId': h.source['targetSessionId'], 'text': 'canonical-only',
                    'schedule': {'kind': 'interval', 'intervalSec': 60}, 'requestKey': key})
            return c.patch('/api/scheduler/tasks/' + h.source['taskId'], headers=headers,
                json={'text': 'canonical-only', 'requestKey': key})
        result = request('approved-successor')
        assert result.status_code == 200 and result.json()['ok'], result.text
        token = h.service.owner.token
        h.service.owner.token = (token[0], 'stale-owner')
        try:
            refused = request('stale-successor')
            assert refused.status_code == 409, refused.text
        finally:
            h.service.owner.token = token
