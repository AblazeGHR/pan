"""The settings file replacement must expose failures and tolerate brief Windows readers."""
import os
import threading

import pytest

from packages.core import config


@pytest.mark.skipif(os.name != 'nt', reason='Windows file sharing semantics')
def test_config_replace_waits_for_owned_reader(tmp_path, monkeypatch):
    target = tmp_path / 'config.json'
    target.write_text('{}', encoding='utf-8')
    monkeypatch.setattr(config, 'CONFIG_FILE', target)
    attempted = threading.Event()
    original = os.replace
    errors = []

    def observed(source, destination):
        try:
            return original(source, destination)
        except PermissionError:
            attempted.set()
            raise

    monkeypatch.setattr(config.os, 'replace', observed)
    with target.open(encoding='utf-8'):
        thread = threading.Thread(target=lambda: _save(errors))
        thread.start()
        assert attempted.wait(2), 'the held Windows reader must block replacement'
    thread.join(2)
    assert not thread.is_alive()
    assert not errors
    assert config.read_config_file() == {'saved': True}


def _save(errors):
    try:
        config.save_config({'saved': True})
    except Exception as exc:
        errors.append(exc)


def test_config_replace_propagates_persistent_access_failure(tmp_path, monkeypatch):
    target = tmp_path / 'config.json'
    target.write_text('{}', encoding='utf-8')
    monkeypatch.setattr(config, 'CONFIG_FILE', target)
    calls = []

    def denied(*args):
        calls.append(args)
        exc = PermissionError('held')
        exc.winerror = 5
        raise exc

    monkeypatch.setattr(config.os, 'replace', denied)
    monkeypatch.setattr('time.sleep', lambda _: None)
    with pytest.raises(PermissionError):
        config.save_config({'saved': True})
    assert len(calls) == 11
    assert target.read_text(encoding='utf-8') == '{}'
