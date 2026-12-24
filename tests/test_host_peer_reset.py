"""Owned host's exact Proactor peer-reset close tail; no real service."""
import asyncio
from asyncio.base_events import Server as AsyncioServer
import inspect
import socket
from types import SimpleNamespace
import types
import pytest
from asyncio.proactor_events import _ProactorBasePipeTransport
from packages.core.host_server import PanServer, _finish_reset_transport


def _transport(server=None):
    calls = []

    class Socket:
        def fileno(self): return 1
        def shutdown(self, _): raise ConnectionResetError('peer reset')
        def close(self): calls.append('socket.close')

    transport = object.__new__(_ProactorBasePipeTransport)
    transport._sock = Socket()
    transport._server = server
    transport._protocol = SimpleNamespace(connection_lost=lambda exc: calls.append('protocol.lost'))
    transport._closing = True
    transport._called_connection_lost = False
    transport._read_fut = transport._write_fut = None
    transport._pending_write = 0
    transport._buffer = None
    return transport, calls


def _reset_context(transport, exc):
    # Native socket.shutdown does not contribute a Python frame. Strip only
    # the stand-in Socket.shutdown frame and keep the actual bound callback.
    trace = exc.__traceback__.tb_next
    assert trace.tb_next.tb_frame.f_code.co_name == 'shutdown' and trace.tb_next.tb_next is None
    exc.__traceback__ = types.TracebackType(None, trace.tb_frame, trace.tb_lasti, trace.tb_lineno)
    return {'exception': exc, 'handle': SimpleNamespace(_callback=transport._call_connection_lost)}


@pytest.fixture
def interrupted_close(monkeypatch):
    def old_close(self, exc):
        if self._called_connection_lost:
            return
        self._protocol.connection_lost(exc)
        # Model only the old callback's interrupted path, independent of how
        # the installed CPython handles a reset and which detach API it uses.
        self._sock.shutdown(socket.SHUT_RDWR)

    monkeypatch.setattr(_ProactorBasePipeTransport, '_call_connection_lost', old_close)


def broken_close(legacy_detach=False):
    transport, calls = _transport()

    class Server:
        def _detach(self, detached):
            assert detached is transport
            calls.append('server.detach')

    class LegacyServer:
        def _detach(self): calls.append('server.detach')

    transport._server = LegacyServer() if legacy_detach else Server()
    try:
        transport._call_connection_lost(None)
    except ConnectionResetError as exc:
        return transport, _reset_context(transport, exc), calls
    pytest.fail('fixture did not interrupt the close callback')


@pytest.mark.parametrize('legacy_detach', [False, True])
def test_reset_close_detaches_once_and_preserves_original_protocol_callback(interrupted_close, legacy_detach):
    transport, context, calls = broken_close(legacy_detach)
    assert calls == ['protocol.lost'] and transport._server is not None
    assert _finish_reset_transport(context, [transport._server])
    assert calls == ['protocol.lost', 'socket.close', 'server.detach']
    assert transport._called_connection_lost and transport._sock is transport._server is None
    assert not _finish_reset_transport(context, [])
    transport._call_connection_lost(None)
    assert calls == ['protocol.lost', 'socket.close', 'server.detach']


@pytest.mark.parametrize('boundary', ['foreign', 'write', 'read', 'not-closing', 'other-error'])
def test_reset_close_does_not_touch_other_ownership_or_io(interrupted_close, boundary):
    transport, context, calls = broken_close()
    servers = [transport._server]
    if boundary == 'foreign': servers = [object()]
    elif boundary == 'write': transport._write_fut = object()
    elif boundary == 'read': transport._read_fut = object()
    elif boundary == 'not-closing': transport._closing = False
    else: context['exception'] = OSError('other')
    assert not _finish_reset_transport(context, servers)
    assert calls == ['protocol.lost']
    # Finish this synthetic transport explicitly, avoiding destructor warnings.
    transport._sock.close()
    transport._sock = None


@pytest.mark.skipif(not hasattr(asyncio, 'ProactorEventLoop'), reason='requires the Windows Proactor loop')
def test_installed_proactor_reset_releases_real_asyncio_server(record_property):
    async def scenario():
        loop = asyncio.get_running_loop()
        server = AsyncioServer(loop, [], asyncio.Protocol, None, 1, None)
        transport, calls = _transport(server)
        # Use the installed server's actual ownership bookkeeping on both
        # versions without binding any listener or depending on reset timing.
        if inspect.signature(server._attach).parameters:
            server._attach(transport)
        else:
            server._attach()
        try:
            try:
                transport._call_connection_lost(None)
            except ConnectionResetError as exc:
                assert calls == ['protocol.lost']
                assert _finish_reset_transport(_reset_context(transport, exc), [server])
                record_property('close_path', 'pan-fallback')
            else:
                record_property('close_path', 'stdlib')
            assert transport._called_connection_lost and transport._sock is transport._server is None
            transport._call_connection_lost(None)
            assert calls == ['protocol.lost', 'socket.close']
        finally:
            server.close()
        await asyncio.wait_for(server.wait_closed(), timeout=2)

    with asyncio.Runner(loop_factory=asyncio.ProactorEventLoop) as runner:
        runner.run(scenario())


def test_host_handler_chains_and_restores_previous_handler():
    loop = asyncio.new_event_loop()
    seen = []
    previous = lambda loop, context: seen.append(context)
    loop.set_exception_handler(previous)
    host = object.__new__(PanServer)
    host.servers = []
    try:
        with host._reset_cleanup(loop):
            context = {'message': 'unrelated'}
            loop.call_exception_handler(context)
            assert seen == [context]
        assert loop.get_exception_handler() is previous
    finally:
        loop.close()
