"""Failed HTTP fixture admission must retire its owned process tree."""
import json
import socket

import psutil
import pytest

from tests import test_real_queue_http_e2e as real


@pytest.mark.parametrize('diagnostic_failure', [None, 'collect', 'write', 'log-read', 'cleanup'])
def test_failed_readiness_cleans_owned_server_and_child(tmp_path, monkeypatch, diagnostic_failure):
    launcher = tmp_path / 'owned_startup.py'
    launcher.write_text('''import json,os,subprocess,sys,time
from pathlib import Path
root=Path(sys.argv[sys.argv.index('--data-root')+1])
if '--owned-child' in sys.argv:
    time.sleep(60)
else:
    child=subprocess.Popen([sys.executable,__file__,*sys.argv[1:],'--owned-child'],
        creationflags=0x08000000 if os.name=='nt' else 0)
    (root/'owned-pids.json').write_text(json.dumps({'parent':os.getpid(),'child':child.pid}))
    time.sleep(60)
''', encoding='utf-8')
    with socket.socket() as reservation:
        reservation.bind(('127.0.0.1', 0))
        port = reservation.getsockname()[1]
    assert port not in {8767, 8768}
    monkeypatch.setattr(real, 'PORT', port)
    monkeypatch.setattr(real, 'SERVER_LAUNCHER', launcher)
    runtime = real._PanRuntime(tmp_path / 'profile')
    marker = runtime.data_root / 'owned-pids.json'
    original = real._wait_for
    captured = []

    def fail_readiness(predicate, *, timeout, label):
        if label != 'isolated FastAPI readiness':
            return original(predicate, timeout=timeout, label=label)
        original(marker.exists, timeout=5, label='owned startup child ready')
        parent = psutil.Process(runtime.process.pid)
        for process in [parent, *parent.children(recursive=True)]:
            captured.append((process, process.create_time()))
        raise AssertionError('injected readiness failure')

    monkeypatch.setattr(real, '_wait_for', fail_readiness)
    if diagnostic_failure == 'collect':
        def fail_collect():
            raise RuntimeError('injected diagnostic collection failure')
        monkeypatch.setattr(runtime, '_startup_diagnostic', fail_collect)
    elif diagnostic_failure in ('write', 'log-read'):
        from pathlib import Path
        original_write, original_read = Path.write_text, Path.read_text
        def fail_write(path, *args, **kwargs):
            if path == runtime.data_root / 'startup-diagnostic.json':
                raise OSError('injected diagnostic write failure')
            return original_write(path, *args, **kwargs)
        def fail_read(path, *args, **kwargs):
            if path == runtime.data_root / 'pan.log':
                raise OSError('injected diagnostic log-read failure')
            return original_read(path, *args, **kwargs)
        monkeypatch.setattr(Path, 'write_text' if diagnostic_failure == 'write' else 'read_text',
                            fail_write if diagnostic_failure == 'write' else fail_read)
    elif diagnostic_failure == 'cleanup':
        original_stop = runtime.stop
        def failed_cleanup_receipt():
            original_stop()
            raise RuntimeError('injected cleanup receipt failure')
        monkeypatch.setattr(runtime, 'stop', failed_cleanup_receipt)
    try:
        expected = ExceptionGroup if diagnostic_failure else AssertionError
        message = 'Isolated startup, diagnostic or owned cleanup failed' if diagnostic_failure else 'isolated server failed to start'
        with pytest.raises(expected, match=message) as failure:
            runtime.start()
        if diagnostic_failure:
            assert str(failure.value.exceptions[0]) == 'injected readiness failure'
            assert len(failure.value.exceptions) == 2
            assert 'injected' in str(failure.value.exceptions[1])
            assert failure.value.__cause__ is failure.value.exceptions[0]
        assert runtime.process is None, 'Failed admission must not leave a live server handle'
        if diagnostic_failure not in ('collect', 'write'):
            diagnostic = json.loads((runtime.data_root / 'startup-diagnostic.json').read_text(encoding='utf-8'))
            assert diagnostic['popenPid'] == captured[0][0].pid
            assert diagnostic['ownedProcesses']
        _, remaining = psutil.wait_procs([p for p, _ in captured], timeout=5)
        assert not remaining, [(p.pid, p.status()) for p in remaining]
        assert real._port_is_free(port)
    finally:
        for process, created in reversed(captured):
            try:
                if process.create_time() == created and str(launcher) in ' '.join(process.cmdline()):
                    process.kill()
            except psutil.NoSuchProcess:
                pass
        psutil.wait_procs([p for p, _ in captured], timeout=5)


def test_readiness_retains_only_fixed_refusal_fields(tmp_path, monkeypatch):
    import httpx
    runtime = real._PanRuntime(tmp_path / 'profile')
    def refused(*args, **kwargs):
        return httpx.Response(503, json={'ok': False, 'error': {
            'code': 'runtime_ownership_unverified', 'reason': 'legacy_leases_unverified',
            'message': 'SYNTHETIC PRIVATE BODY', 'credential': 'SYNTHETIC TOKEN'}})
    monkeypatch.setattr(real.httpx, 'get', refused)
    assert runtime._health_ok() is False
    diagnostic = runtime._startup_diagnostic()
    assert diagnostic['health'] == {'status': 503, 'code': 'runtime_ownership_unverified',
                                    'reason': 'legacy_leases_unverified'}
    assert 'SYNTHETIC' not in json.dumps(diagnostic)


@pytest.mark.parametrize('status', [200, 503])
@pytest.mark.parametrize('body', [None, [], 'scalar', {'error': []}])
def test_readiness_nonobject_json_keeps_http_status(tmp_path, monkeypatch, status, body):
    import httpx
    runtime = real._PanRuntime(tmp_path / 'profile')
    monkeypatch.setattr(real.httpx, 'get', lambda *args, **kwargs:
                        httpx.Response(status, content=json.dumps(body), headers={'Content-Type': 'application/json'}))
    assert runtime._health_ok() is (status == 200)
    assert runtime._last_health == {'status': status}
