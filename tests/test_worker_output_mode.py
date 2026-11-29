"""Execution-mode resolution and the legacy ``outputMode`` write guard.

Oneshot worker execution is retired. Every Worker is a stream Worker, so:

- ``resolve_execution_mode`` always resolves to ``"stream"``; a persisted
  ``adapter_config.output_mode == "oneshot"`` (old Session / template) is
  tolerated and coerced without any data migration;
- ``server._apply_output_mode`` still rejects the retired value (a new Session
  can not select it) but no longer persists an execution mode.

Covered here:
- resolve_execution_mode (adapter ``execution_modes`` + legacy ``output_mode``)
- a legacy Session actually executing through the stream consumer and saving
- the API validation helper in server.py (_apply_output_mode)
"""

import asyncio
import json

import pytest

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from packages.core import worker
from packages.core import session as _sess
from packages.core.adapters import resolve_execution_mode, get_adapter
from packages.core.adapters.resolution import available_execution_modes


class _FakeAdapter:
    """Minimal adapter stub carrying only execution_modes."""

    def __init__(self, modes):
        self.name = "fake"
        self.execution_modes = modes


def _cleanup():
    worker.workers.clear()
    _sess._cache.clear()
    worker.set_broadcaster(None)


def _session(**adapter_config):
    s = _sess.Session(id="ses_test", name="test", model="test-model")
    s.adapter_config = dict(adapter_config)
    return s


# ── _mcp_configured ──


def test_mcp_configured_true_when_servers_nonempty():
    s = _session(mcp_servers=[{"name": "pan"}])
    assert worker._mcp_configured(s) is True


def test_mcp_configured_false_when_no_servers():
    s = _session(mcp_servers=[])
    assert worker._mcp_configured(s) is False


def test_mcp_configured_false_when_missing():
    s = _session()
    assert worker._mcp_configured(s) is False


def test_mcp_configured_ignores_mcp_enabled():
    """mcp_enabled 已废弃：即使 false，servers 非空仍视为启用。"""
    s = _session(mcp_enabled=False, mcp_servers=[{"name": "pan"}])
    assert worker._mcp_configured(s) is True


# ── resolve_execution_mode: stream is the only resolvable mode ──


def test_no_servers_unset_goes_stream():
    s = _session()
    assert resolve_execution_mode(get_adapter("cbc"), s) == "stream"


def test_mcp_without_output_mode_goes_stream():
    """MCP configured, output_mode unset -> stream."""
    s = _session(mcp_servers=[{"name": "pan"}])
    assert resolve_execution_mode(get_adapter("cbc"), s) == "stream"


@pytest.mark.parametrize("name", ["cbc", "claude", "kimi", "opencode", "codex", "dsh"])
def test_historical_oneshot_configuration_resolves_to_stream(name):
    """旧 Session / 模板残留 output_mode="oneshot" 继续可加载并走 stream。"""
    s = _session(output_mode="oneshot")
    assert resolve_execution_mode(get_adapter(name), s) == "stream"


def test_historical_oneshot_with_mcp_resolves_to_stream():
    s = _session(mcp_servers=[{"name": "pan"}], output_mode="oneshot")
    assert resolve_execution_mode(get_adapter("cbc"), s) == "stream"


def test_stream_output_mode_stays_stream():
    s = _session(mcp_servers=[{"name": "pan"}], output_mode="stream")
    assert resolve_execution_mode(get_adapter("cbc"), s) == "stream"
    assert resolve_execution_mode(get_adapter("cbc"), _session(output_mode="stream")) == "stream"


def test_long_system_prompt_stays_stream():
    prompt = "系统提示\n" + ("instruction 😀\n" * 1000)
    for name in ("cbc", "claude"):
        s = _session(output_mode="oneshot")
        s.adapter = name
        s.system_prompt = prompt
        assert resolve_execution_mode(get_adapter(name), s) == "stream"


def test_invalid_output_mode_clamps_to_stream():
    s = _session(mcp_servers=[{"name": "pan"}], output_mode="bogus")
    assert resolve_execution_mode(get_adapter("cbc"), s) == "stream"


def test_adapters_only_offer_stream():
    for name in ("cbc", "claude", "kimi", "opencode", "codex", "dsh"):
        assert available_execution_modes(get_adapter(name)) == ["stream"]


def test_retired_oneshot_is_never_offered_even_if_declared():
    """第三方 adapter 仍声明退役模式时也不进入可选值，且无法承载 Worker。"""
    fake = _FakeAdapter(["stream", "oneshot"])
    assert available_execution_modes(fake) == ["stream"]
    assert resolve_execution_mode(fake, _session(output_mode="oneshot")) == "stream"

    only_retired = _FakeAdapter(["oneshot"])
    assert available_execution_modes(only_retired) == []
    with pytest.raises(ValueError):
        resolve_execution_mode(only_retired, _session())


# ── legacy Session executes through the stream consumer and saves normally ──


class _FakeStdin:
    def __init__(self) -> None:
        self.writes: list[bytes] = []

    def write(self, data: bytes) -> None:
        self.writes.append(data)

    async def drain(self) -> None:
        return None


class _FakeStdout:
    def __init__(self, chunks: list[bytes]) -> None:
        self._chunks = list(chunks)
        self._blocked = asyncio.Event()

    async def read(self, _size: int) -> bytes:
        if self._chunks:
            return self._chunks.pop(0)
        await self._blocked.wait()
        return b""


class _FakeStreamProcess:
    returncode = None
    pid = 4242

    def __init__(self, chunks: list[bytes]) -> None:
        self.stdin = _FakeStdin()
        self.stdout = _FakeStdout(chunks)


def _line(event: dict) -> bytes:
    return (json.dumps(event, ensure_ascii=False) + "\n").encode("utf-8")


def test_legacy_oneshot_session_runs_as_stream_and_saves_unchanged(monkeypatch):
    """A Session persisted with output_mode=oneshot loads, runs and saves.

    The provider hand-off must be the stream stdin write (no per-task process),
    the turn must reach a normal terminal result, and the historical key must be
    left untouched on the normal save path (no data migration).
    """
    worker.workers.clear()
    _sess._cache.clear()
    worker.set_broadcaster(None)
    s = _sess.Session(id="ses_legacy_oneshot", name="legacy", adapter="cbc",
                      model="test-model",
                      adapter_config={"output_mode": "oneshot"})
    _sess._cache[s.id] = s
    adapter = get_adapter("cbc")
    adapter.enrich_after_result = lambda session: None
    proc = _FakeStreamProcess([
        _line({"type": "system", "subtype": "init", "session_id": "legacy-cli"}),
        _line({"type": "assistant",
               "message": {"content": [{"type": "text", "text": "legacy ok"}]}}),
        _line({"type": "result", "is_error": False, "result": "legacy ok"}),
    ])
    w = worker.Worker(
        worker_id="worker-legacy",
        session_id=s.id,
        adapter=adapter,
        process=proc,
        pending_signal=asyncio.Queue(),
        _task_done=asyncio.Event(),
    )
    worker.workers[w.worker_id] = w

    async def fake_save(_session) -> None:
        return None

    async def run() -> None:
        monkeypatch.setattr(_sess, "save_async", fake_save)
        monkeypatch.setattr(worker, "_DEFAULTS_INITIALIZED", True)
        reader = asyncio.create_task(worker._read_stdout(w))
        await worker._consumer_stream(w, "legacy prompt", "user", s)
        # The provider was driven through stdin (stream), not a spawned process.
        assert proc.stdin.writes and b"legacy prompt" in proc.stdin.writes[0]
        assert s.last_result["status"] == "done"
        assert s.last_result["result"] == "legacy ok"
        reader.cancel()
        await asyncio.gather(reader, return_exceptions=True)

    try:
        asyncio.run(run())
    finally:
        worker.workers.clear()
        _sess._cache.clear()
        worker.set_broadcaster(None)

    assert resolve_execution_mode(get_adapter("cbc"), s) == "stream"
    assert s.adapter_config["output_mode"] == "oneshot"


# ── _apply_output_mode (server.py helper): reject the retired value, store nothing ──


def _apply(mode):
    from packages.web import server as srv
    s = _sess.Session(id="ses_test", name="test", model="test-model")
    srv._apply_output_mode(s, mode)
    return s.adapter_config.get("output_mode")


def test_apply_output_mode_stream_is_accepted_without_persisting():
    """兼容值为 stream，但执行模式不再是可配置项 → 不落盘。"""
    assert _apply("stream") is None


@pytest.mark.parametrize("mode", ["oneshot", "bogus", "STREAM"])
def test_apply_output_mode_rejects_retired_and_unknown_values(mode):
    from packages.web import server as srv
    s = _sess.Session(id="ses_test", name="test", model="test-model")
    with pytest.raises(ValueError) as exc:
        srv._apply_output_mode(s, mode)
    assert "outputMode" in str(exc.value)


def test_apply_output_mode_clear_and_auto_are_no_ops():
    for mode in (None, "", "auto"):
        assert _apply(mode) is None


def test_apply_output_mode_keeps_legacy_persisted_value():
    """清空/自动不重写历史数据：旧 output_mode 留在原处由解析层收敛。"""
    from packages.web import server as srv
    s = _sess.Session(id="ses_test", name="test", model="test-model")
    s.adapter_config["output_mode"] = "oneshot"
    for mode in (None, "", "auto"):
        srv._apply_output_mode(s, mode)
    assert s.adapter_config["output_mode"] == "oneshot"
    assert resolve_execution_mode(get_adapter("cbc"), s) == "stream"
