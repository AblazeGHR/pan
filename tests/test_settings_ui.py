"""Tests for the app-settings ``ui`` object persisted to config.json.

Covers:
- load_config() falls back to ui defaults when config.json lacks the key
  (compat with old config files that predate the ui object)
- GET /api/settings/ui returns defaults or merged (defaults + overrides)
- PUT /api/settings/ui partial-merge: updates only given fields, preserves the
  rest of config.json, and persists atomically to disk
- PUT /api/settings/ui full replacement / creates config when missing
- save_config() atomic write: no leftover tmp file, file stays valid JSON

All tests run against a tmp config via monkeypatch — the real config.json of
the running service is never touched.
"""

import asyncio
import copy
import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import packages.core.config as config
import packages.web.server as srv


def _use_temp_config(tmp_path, monkeypatch):
    """Point the config module at a temp config.json; return the path."""
    cfg_path = tmp_path / "config.json"
    monkeypatch.setattr(config, "CONFIG_FILE", cfg_path)
    return cfg_path


def _write(p, obj):
    p.write_text(json.dumps(obj), encoding="utf-8")


def _read(p):
    return json.loads(p.read_text(encoding="utf-8"))


_UI_DEFAULTS = {
    "terminalBehavior": {"autoReportByErrorType": {}, "illegalByErrorType": []},
    "autoReport": {"system": False, "ma": True, "user": False, "plugins": {},
                   "summary": {"system": False, "ma": False, "user": False, "plugins": {}}},
    "defaultGroupBy": "none",
    "showGroupBy": False,
    "showSidebarCollapseHandle": True,
    "defaultNewSessionToCurrentWorkspace": True,
    "showMetaAgent": True,
    "showTaskAgent": True,
    "showQQ": True,
    # App Settings → Behavior: user-kill error reports default off (old
    # configs without the key fall back to the same False).
    "reportWorkerKillErrors": False,
    # App Settings → Behavior: automatic Force send is opt-in per source.
    "sessionErrorBridge": True,
    "autoForceSend": {"system": False, "ma": False, "report": False},
    "notifications": {
        "codexWarningToast": True,
        "lockerUnread": {"enabled": False, "system": False, "browser": False, "qqReport": False, "qqTargets": []},
        "newError": {"enabled": False, "system": False, "browser": False, "qqReport": False, "qqTargets": []},
        "completionBridge": {
            "system": True, "browser": False, "qqReport": False,
            "qqSubscribe": False, "qqTargets": [],
        },
        # Legacy default: every Session records done unread.
        "unreadRecording": ["all"],
    },
}


# ── load_config default fallback ──

def test_load_config_falls_back_to_ui_defaults_when_key_absent(tmp_path, monkeypatch):
    p = _use_temp_config(tmp_path, monkeypatch)
    _write(p, {"port": 9999})  # old config without "ui"
    cfg = config.load_config()
    assert cfg["ui"] == _UI_DEFAULTS
    assert cfg["port"] == 9999  # untouched


def test_load_config_falls_back_to_ui_defaults_when_file_missing(tmp_path, monkeypatch):
    _use_temp_config(tmp_path, monkeypatch)
    cfg = config.load_config()
    assert cfg["ui"] == _UI_DEFAULTS


# ── GET /api/settings/ui ──

def test_get_ui_defaults_when_absent(tmp_path, monkeypatch):
    _use_temp_config(tmp_path, monkeypatch)
    r = asyncio.run(srv.api_get_settings_ui())
    assert r == {**_UI_DEFAULTS, "errorNotificationExclusions": {"enabled": False, "types": []}}


def test_get_ui_merges_partial_config(tmp_path, monkeypatch):
    p = _use_temp_config(tmp_path, monkeypatch)
    _write(p, {"ui": {"showQQ": False}})
    r = asyncio.run(srv.api_get_settings_ui())
    assert r["showQQ"] is False
    assert r["showMetaAgent"] is True
    assert r["showTaskAgent"] is True
    assert r["defaultGroupBy"] == "none"
    assert r["showGroupBy"] is False
    assert r["notifications"]["codexWarningToast"] is True


# ── PUT /api/settings/ui ──

def test_put_ui_partial_merge_persists(tmp_path, monkeypatch):
    p = _use_temp_config(tmp_path, monkeypatch)
    _write(p, {"port": 1234, "ui": {"showQQ": True}})
    r = asyncio.run(
        srv.api_put_settings_ui({"showQQ": False, "defaultGroupBy": "manager"})
    )
    assert r["showQQ"] is False
    assert r["defaultGroupBy"] == "manager"
    assert r["showMetaAgent"] is True  # untouched default preserved

    # Persisted on disk: only the ui key changed, other keys intact.
    on_disk = _read(p)
    assert on_disk["port"] == 1234
    assert on_disk["ui"]["showQQ"] is False
    assert on_disk["ui"]["defaultGroupBy"] == "manager"

    # A fresh load reflects the persisted values.
    r2 = asyncio.run(srv.api_get_settings_ui())
    assert r2["showQQ"] is False


def test_put_ui_notification_setting_persists(tmp_path, monkeypatch):
    p = _use_temp_config(tmp_path, monkeypatch)
    r = asyncio.run(
        srv.api_put_settings_ui({"notifications": {"codexWarningToast": False}})
    )
    assert r["notifications"]["codexWarningToast"] is False
    assert _read(p)["ui"]["notifications"]["codexWarningToast"] is False


def test_put_default_new_session_workspace_setting_persists(tmp_path, monkeypatch):
    p = _use_temp_config(tmp_path, monkeypatch)
    _write(p, {"port": 1234, "ui": {"showQQ": True}})

    response = asyncio.run(srv.api_put_settings_ui({
        "defaultNewSessionToCurrentWorkspace": False,
    }))

    assert response["defaultNewSessionToCurrentWorkspace"] is False
    assert _read(p)["port"] == 1234
    assert _read(p)["ui"]["defaultNewSessionToCurrentWorkspace"] is False
    assert _read(p)["ui"]["showQQ"] is True
    assert asyncio.run(srv.api_get_settings_ui())["defaultNewSessionToCurrentWorkspace"] is False


def test_put_ui_report_worker_kill_errors_persists(tmp_path, monkeypatch):
    """Behavior 开关可持久化，且旧配置缺省为关闭。"""
    p = _use_temp_config(tmp_path, monkeypatch)
    _write(p, {"port": 1234})  # old config without the key

    # Absent key → default off.
    assert asyncio.run(srv.api_get_settings_ui())["reportWorkerKillErrors"] is False

    r = asyncio.run(srv.api_put_settings_ui({"reportWorkerKillErrors": True}))
    assert r["reportWorkerKillErrors"] is True
    assert _read(p)["ui"]["reportWorkerKillErrors"] is True
    assert _read(p)["port"] == 1234  # untouched
    assert asyncio.run(srv.api_get_settings_ui())["reportWorkerKillErrors"] is True


def test_put_ui_auto_force_send_defaults_off_and_persists(tmp_path, monkeypatch):
    """Three independent Behavior switches default off and round-trip."""
    p = _use_temp_config(tmp_path, monkeypatch)
    _write(p, {"port": 1234})  # old config without the key

    assert asyncio.run(srv.api_get_settings_ui())["autoForceSend"] == {
        "system": False, "ma": False, "report": False,
    }

    r = asyncio.run(srv.api_put_settings_ui({
        "autoForceSend": {"ma": True, "report": True},
    }))
    assert r["autoForceSend"] == {"system": False, "ma": True, "report": True}
    assert _read(p)["ui"]["autoForceSend"] == {
        "system": False, "ma": True, "report": True,
    }
    assert _read(p)["port"] == 1234  # untouched
    # Refresh path: a fresh GET reflects the persisted values.
    assert asyncio.run(srv.api_get_settings_ui())["autoForceSend"] == {
        "system": False, "ma": True, "report": True,
    }

    r = asyncio.run(srv.api_put_settings_ui({
        "autoForceSend": {"system": True, "ma": False},
    }))
    assert r["autoForceSend"] == {"system": True, "ma": False, "report": True}


def test_put_ui_auto_force_send_rejects_invalid_shapes(tmp_path, monkeypatch):
    p = _use_temp_config(tmp_path, monkeypatch)
    _write(p, {"port": 1234})

    for invalid in (
        {"ma": "yes"},
        {"ma": 1},
        {"unknown": True},
        {"system": None},
        [],
        "on",
    ):
        with pytest.raises(srv.HTTPException) as excinfo:
            asyncio.run(srv.api_put_settings_ui({"autoForceSend": invalid}))
        assert excinfo.value.status_code == 422
    # Nothing was partially written.
    assert _read(p) == {"port": 1234}


def test_put_ui_full_replacement(tmp_path, monkeypatch):
    p = _use_temp_config(tmp_path, monkeypatch)
    _write(
        p,
        {
            "ui": {
                "defaultGroupBy": "workdir",
                "showMetaAgent": False,
                "showTaskAgent": False,
                "showQQ": False,
            }
        },
    )
    full = copy.deepcopy(_UI_DEFAULTS)
    r = asyncio.run(srv.api_put_settings_ui(full))
    # Explicit saves rotate the existing notification authorization fences.
    expected = copy.deepcopy(full)
    epoch = r['sessionErrorBridgeEpoch']
    assert len(epoch) == 32 and int(epoch, 16) >= 0
    expected['sessionErrorBridgeEpoch'] = epoch
    for source in ('lockerUnread', 'newError'):
        epoch = r['notifications'][source]['epoch']
        assert len(epoch) == 32 and int(epoch, 16) >= 0
        expected['notifications'][source]['epoch'] = epoch
    assert r == expected
    assert _read(p)["ui"] == expected


def test_put_ui_creates_config_when_missing(tmp_path, monkeypatch):
    p = _use_temp_config(tmp_path, monkeypatch)
    assert not p.exists()
    r = asyncio.run(srv.api_put_settings_ui({"showQQ": False}))
    assert r["showQQ"] is False
    assert r["showMetaAgent"] is True  # defaults filled in
    assert p.exists()
    assert _read(p)["ui"]["showQQ"] is False


def test_put_ui_unknown_keys_kept_forward_compat(tmp_path, monkeypatch):
    p = _use_temp_config(tmp_path, monkeypatch)
    r = asyncio.run(srv.api_put_settings_ui({"futureField": "x"}))
    assert r["futureField"] == "x"
    assert _read(p)["ui"]["futureField"] == "x"


def test_put_ui_shortcuts_round_trip_stable_ids_and_explicit_clear(tmp_path, monkeypatch):
    """Shortcut bindings are keyed by stable action ids, not array positions.

    A ``null`` value is an intentional "cleared" override and must survive the
    round trip; a later PUT replaces the whole shortcuts object, matching the
    frontend's full-map write.
    """
    p = _use_temp_config(tmp_path, monkeypatch)
    shortcuts = {
        "app.toggleSidebar": "Mod+Shift+B",
        "panel:builtin:chat": "Mod+1",
        "panel:plugin:alpha/one": None,
        "queue.lockAll": "Mod+Shift+L",
        "composer.send": "Enter",
        "composer.newline": "Shift+Enter",
        "composer.steer": "Mod+4",
    }
    response = asyncio.run(srv.api_put_settings_ui({"shortcuts": shortcuts}))
    assert response["shortcuts"] == shortcuts
    assert _read(p)["ui"]["shortcuts"] == shortcuts
    assert asyncio.run(srv.api_get_settings_ui())["shortcuts"] == shortcuts

    replacement = {"session.toggleNotification": "Mod+Shift+N"}
    response = asyncio.run(srv.api_put_settings_ui({"shortcuts": replacement}))
    assert response["shortcuts"] == replacement
    assert _read(p)["ui"]["shortcuts"] == replacement
    assert _read(p)["ui"]["showQQ"] is True  # unrelated default untouched


# ── save_config atomicity ──

def test_save_config_atomic_no_tmp_leftover_and_valid_json(tmp_path, monkeypatch):
    p = _use_temp_config(tmp_path, monkeypatch)
    _write(p, {"ui": {"showQQ": True}, "port": 1})
    config.save_config({"ui": {"showQQ": False}, "port": 1})
    # tmp file is moved away by os.replace (no leftover)
    assert not p.with_suffix(".json.tmp").exists()
    # file remains valid JSON and carries the new value
    data = json.loads(p.read_text(encoding="utf-8"))
    assert data["ui"]["showQQ"] is False
    assert data["port"] == 1


def test_read_config_file_handles_missing_and_corrupt(tmp_path, monkeypatch):
    p = _use_temp_config(tmp_path, monkeypatch)
    assert config.read_config_file() == {}
    _write(p, {"port": 1})
    assert config.read_config_file() == {"port": 1}
    p.write_text("{ not json", encoding="utf-8")
    assert config.read_config_file() == {}
