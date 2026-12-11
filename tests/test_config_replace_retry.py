"""Owned Windows reader regression from practical e70680c6."""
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

    def save():
        try:
            config.save_config({'saved': True})
        except Exception as exc:
            errors.append(exc)

    monkeypatch.setattr(config.os, 'replace', observed)
    thread = threading.Thread(target=save)
    try:
        with target.open(encoding='utf-8'):
            thread.start()
            assert attempted.wait(2), 'the held Windows reader must block replacement'
    finally:
        thread.join(2)
    assert not thread.is_alive()
    assert not errors
    assert config.read_config_file() == {'saved': True}
