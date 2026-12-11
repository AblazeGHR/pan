"""Existing QQ MCP and Job contracts through projections, using an owned fake HTTP upstream."""
import asyncio
import json
import os
import sys
import threading
from contextlib import asynccontextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

import pytest
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

from packages.core import session as sess
from packages.core.manifest_loader import REPO_ROOT, load_manifests
from packages.plugins.catalog import Catalog
from packages.plugins.ipc import Bridge
from packages.plugins.runtime import Runtime
from packages.web import server as srv
from tests.job_retirement_native_fixture import h as canonical_h  # noqa: F401


@pytest.fixture
def upstream(monkeypatch):
    # Every subprocess must reach only this owned loopback recorder. Inherited
    # proxy URLs otherwise make httpx initialize unrelated SOCKS transports.
    for name in ('HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY',
                 'http_proxy', 'https_proxy', 'all_proxy'):
        monkeypatch.delenv(name, raising=False)
    calls = []
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def reply(self, body):
            parsed = urlsplit(self.path)
            calls.append((self.command, parsed.path, body))
            result = {"ok": True, "message_id": "fixture-message", "received": body, "path": parsed.path}
            raw = json.dumps(result).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self):
            self.reply({k: v[0] for k, v in parse_qs(urlsplit(self.path).query).items()})

        def do_POST(self):
            self.reply(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    endpoint = f"http://127.0.0.1:{server.server_port}"
    monkeypatch.setenv("PAN_QQ_API_URL", endpoint)
    monkeypatch.setenv("PAN_API_URL", endpoint)
    yield calls
    server.shutdown()
    server.server_close()
    thread.join(3)


@pytest.mark.parametrize("mode", ["standalone", "pan_native", "gateway"])
def test_all_seven_qq_tools_keep_legacy_wire_contract(mode, upstream, tmp_path, monkeypatch):
    async def run():
        manifest = load_manifests(["manifest.json", "packages/mcp/manifest.json"])
        catalog = Catalog(manifest)
        binding = {"plugin_id": "qq", "enabled": True, "mode": mode}
        session = sess.Session(id="ses_qq_fixture", name="QQ fixture", adapter_config={"plugin_bindings": [binding]})
        runtime = Runtime(lambda: manifest, lambda sid: session if sid == session.id else None)
        # bind/unbind now cross the private Core IPC gate. The upstream is
        # still the owned wire recorder, reached through the real permit layer.
        from fastapi import FastAPI, Request
        from packages.web.machine_ipc import bind
        import httpx
        app = FastAPI()
        async def upstream_core(request: Request):
            async with httpx.AsyncClient(trust_env=False) as client:
                result = await client.post(os.environ['PAN_API_URL'] + request.url.path,
                                           json=await request.json())
                result.raise_for_status()
                return result.json()
        for route in ('/api/qq/subscribe','/api/qq/unsubscribe'):
            app.add_api_route(route,upstream_core,methods=['POST'])
        bind(runtime,app,lambda sid: session if sid == session.id else None)
        denied = await runtime.handle({'operation':'core_http','session_id':session.id,
            'method':'POST','path':'/api/qq/subscribe','body':{'sessionId':session.id}})
        assert denied['ok'] is False and denied['error']['code'] == 403
        assert upstream == []
        session.adapter_config['plugin_bindings'].append({'plugin_id':'pan','mode':'standalone','enabled':True})
        bridge = Bridge(runtime, tmp_path)
        monkeypatch.setenv('PAN_PLUGIN_IPC', bridge.address)
        physical = catalog.compile([binding])[0]
        from packages.core.adapters.mcp import build_mcp_servers
        session.adapter_config["mcp_servers"] = [physical]
        entry = next(iter(build_mcp_servers(session).values()))
        try:
            async with stdio_client(StdioServerParameters(command=entry["command"], args=entry["args"], cwd=entry["cwd"],
                env={**os.environ, **entry.get("env", {}), "PAN_PLUGIN_IPC": bridge.address})) as streams:
                async with ClientSession(*streams) as client:
                    await client.initialize()
                    names = {t.name for t in (await client.list_tools()).tools}
                    assert len(names) == (2 if mode == "gateway" else 7)
                    assert "session_create" not in names
                    async def call(export, arguments):
                        name = "qq_" + export if mode == "standalone" else "pan_qq_" + export
                        if mode == "gateway":
                            result = await client.call_tool("api_call", {"name": "qq." + export, "arguments": arguments})
                        else:
                            result = await client.call_tool(name, arguments)
                        assert result.isError is False, result
                        # Existing QQ MCP returns JSON text on SDK versions
                        # without inferred structured output. Preserve that wire
                        # shape rather than inventing a new output schema.
                        return result.structuredContent or json.loads(next(c.text for c in result.content if c.type == "text"))
                    common = {"target_type": "private", "target_id": "123456", "bot_uin": "999999"}
                    sent = await call("send_message", {**common, "text": "isolated fixture"})
                    assert not sent.get("error"), sent
                    assert sent["message_id"] == "fixture-message"
                    await call("send_file", {**common, "file_path": "D:/gateway/test-fixture.txt", "name": "fixture.txt"})
                    await call("read_conversation", {"target_id": "123456", "bot_uin": "999999"})
                    await call("list_contacts", {})
                    await call("read_inbox", {"target_id": "123456", "bot_uin": "999999", "consume": True})
                    bound = await call("bind", {"target_type": "user", "target_id": "123456", "bot_uin": "999999"})
                    assert not bound.get("error"), bound
                    unbound = await call("unbind", {"target_type": "user", "target_id": "123456", "bot_uin": "999999"})
                    assert not unbound.get("error"), unbound
            assert [path for _, path, _ in upstream] == ["/api/qq/send", "/api/qq/send_file", "/api/qq/history",
                "/api/qq/recent_contacts", "/api/qq/inbox", "/api/qq/subscribe", "/api/qq/unsubscribe"]
            assert upstream[0][2] == {**common, "text": "isolated fixture"}
            assert upstream[1][2]["file_path"] == "D:/gateway/test-fixture.txt"
            assert upstream[2][2]["limit"] == "30"
            assert upstream[4][2]["consume"] == "1"
            assert upstream[5][2]["sessionId"] == session.id
            assert upstream[6][2]["sessionId"] == session.id
        finally:
            await bridge.close()
    asyncio.run(run())


def test_qq_job_and_outbox_continue_when_session_tools_are_disabled(upstream, monkeypatch, canonical_h):
    from packages.core import background_jobs, qq_reports
    async def run():
        session = sess.create(name="qq-background", adapter="codex", adapter_config={
            "plugin_bindings": [{"plugin_id": "qq", "enabled": False, "mode": "gateway"}], "mcp_servers": []})
        session.qq_report_targets = {"user:123456@999999"}
        session.qq_report_outbox = {"old-attempt": {"state": "attempted", "target": "user:123456@999999", "text": "never replay"},
                                   "queued-before-upgrade": {"state": "pending", "target": "user:123456@999999", "text": "pending report"}}
        sess.save(session)
        monkeypatch.setattr(srv, "_qq_plugin_client", None)
        try:
            from tests.test_retirement_rev6_parity import qq_job
            from tests.test_job_final_http_service import enabled, launch
            h = canonical_h
            srv._bind_qq_channel_provider(h.service)
            h.service._install_product_actions()
            value = qq_job(h, '999999')
            value['steps'][0]['arguments']['text']['value'] = 'scheduled QQ'
            job = enabled(h, value)
            original = launch(h, job)
            await h.service.dispatch_once()
            settled = h.service.final.get(job['id'])
            assert settled['runs'][original['runId']]['state'] == 'completed'
            assert len(settled['attempts']) == len(settled['effects']) == 1
            receipt = settled['effects'][0]['receipt']
            assert receipt['receipt']['message_id'] == 'fixture-message'
            assert receipt['effectKey']['runId'] == original['runId']
            await h.service.dispatch_once()
            assert h.service.final.get(job['id']) == settled
            qq_reports.start(srv._send_scheduled_qq, [session])
            await asyncio.gather(*list(qq_reports._tasks.values()))
            assert session.qq_report_outbox["old-attempt"]["state"] == "attempted"
            assert session.qq_report_outbox["queued-before-upgrade"]["state"] == "sent"
            qq_reports.start(srv._send_scheduled_qq, [session])
            if qq_reports._tasks:
                await asyncio.gather(*list(qq_reports._tasks.values()))
            assert [body["text"] for _, _, body in upstream] == ["scheduled QQ", "pending report"]
        finally:
            await qq_reports.stop()
            if srv._qq_plugin_client:
                await srv._qq_plugin_client.aclose()
    asyncio.run(run())
