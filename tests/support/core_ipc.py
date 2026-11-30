"""Owned trusted stdio fixture for pre-existing transport/terminal regressions."""
import sys
import asyncio
import threading
from contextlib import asynccontextmanager
from packages.core.manifest_loader import ManifestConfig, McpServer
from packages.core.session import Session
from packages.plugins.runtime import Runtime
from packages.plugins.ipc import Bridge
from packages.web.machine_ipc import bind


def core_bridge(app, root, sid='caller', caller=None):
    manifest = ManifestConfig(mcp_servers=[McpServer('pan', command=sys.executable,
                                                   args=['-m', 'packages.mcp.server'])])
    caller = caller or Session(id=sid, name='Owned IPC fixture')
    caller.adapter_config['plugin_bindings'] = [{'plugin_id': 'pan', 'mode': 'standalone', 'enabled': True}]
    from packages.core import session
    def get_session(value):
        return caller if value == caller.id else session.get(value, load_history=False)
    runtime = Runtime(lambda: manifest, get_session)
    bind(runtime, app, get_session)
    return Bridge(runtime, root)


@asynccontextmanager
async def connected_core_bridge(app, root, monkeypatch, caller=None):
    """Real IPC on an independent loop for synchronous in-process MCP calls."""
    loop = asyncio.new_event_loop()
    def serve():
        asyncio.set_event_loop(loop)
        try:
            loop.run_forever()
        finally:
            loop.close()
    thread = threading.Thread(target=serve, name='owned-core-ipc', daemon=True)
    thread.start()
    async def open_bridge():
        return core_bridge(app, root, caller=caller)
    bridge = None
    try:
        bridge = await asyncio.wrap_future(asyncio.run_coroutine_threadsafe(open_bridge(), loop))
        with monkeypatch.context() as connection:
            connection.setenv('PAN_PLUGIN_IPC', bridge.address)
            connection.setenv('PAN_AGENT_SESSION_ID', caller.id if caller else 'caller')
            yield bridge
    finally:
        try:
            if bridge is not None:
                await asyncio.wrap_future(asyncio.run_coroutine_threadsafe(bridge.close(), loop))
        finally:
            loop.call_soon_threadsafe(loop.stop)
            await asyncio.to_thread(thread.join, 5)
            assert not thread.is_alive(), 'Owned IPC server did not retire'
