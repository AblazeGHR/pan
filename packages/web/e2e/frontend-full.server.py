"""Full frontend acceptance server, disposable data and fake CLI only."""
import importlib.util
import asyncio
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))
spec = importlib.util.spec_from_file_location('browser_fixture', Path(__file__).with_name('server.py'))
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)
assert fixture.PORT == 8765, 'use only the isolated full-chain test port'

from packages.core.adapters.cbc.adapter import CbcAdapter
from packages.core.adapters.claude.adapter import ClaudeAdapter
from packages.core.adapters.codex.adapter import CodexAdapter
from packages.core.adapters.cbc import adapter as cbc_module
from packages.core import session as sessions
from packages.core import worker as worker_module

# Let actual WS deltas overtake the initial authoritative snapshot, as can
# happen while its history read waits on I/O. No frames or identities are
# manufactured and the transport keeps its real delivery cursor ordering.
if os.environ.get('PAN_E2E_TRANSCRIPT_REFRESH') == '1':
    from packages.web import server as refresh_server
    _send_refresh_snapshot = refresh_server._send_resync_snapshot

    async def _delayed_refresh_snapshot(*args, **kwargs):
        await asyncio.sleep(float(os.environ.get('PAN_E2E_REFRESH_SNAPSHOT_DELAY', '0')))
        return await _send_refresh_snapshot(*args, **kwargs)

    refresh_server._send_resync_snapshot = _delayed_refresh_snapshot

CLI = str(ROOT / 'tests/support/frontend_stream_cli.py')
if os.environ.get('PAN_E2E_TRANSCRIPT_REFRESH') == '1':
    # Only the disposable transcript harness opts in. Exercise normal login,
    # including WS Cookie authentication, without changing product auth.
    from packages.automation.auth import UserAuth
    UserAuth(fixture.RUNTIME / 'automation').initialize('transcript-fixture-password-20261215')
CbcAdapter._resolve_cbc_argv = lambda self: [sys.executable, '-u', CLI]
ClaudeAdapter._resolve_claude_argv = lambda self: [sys.executable, '-u', CLI, '--claude']
CodexAdapter.base_args = lambda self: [sys.executable, '-u', CLI, '--codex']
cbc_module.MCP_CONFIG_DIR = fixture.RUNTIME / 'mcp-configs'

_reserve_queue_unit = worker_module._reserve_queue_unit
_CRASH_RECOVERY_LABEL = 'crash-recovery-history-idempotency'


async def _reserve_with_crash_gate(worker, session, items, text, expected_revisions=None):
    history_added = await _reserve_queue_unit(
        worker, session, items, text, expected_revisions=expected_revisions)
    is_target = any(
        _CRASH_RECOVERY_LABEL in str(item.get('text') or '')
        for item in items
    )
    marker = fixture.RUNTIME / 'handoff-reservation-paused-once'
    if is_target and not marker.exists():
        # _reserve_queue_unit has durably reserved the queue item; history is
        # written only after hand-off. The provider callback has not started.
        # The browser harness kills this Pan process at that exact boundary.
        marker.write_text('reserved', encoding='utf-8')
        release = fixture.RUNTIME / 'release-handoff-reservation'
        while not release.exists():
            await asyncio.sleep(.01)
    return history_added


worker_module._reserve_queue_unit = _reserve_with_crash_gate

_queue_item_backoff = worker_module._queue_item_backoff


def _fast_crash_fixture_retry(item, reason, *, immediate=False):
    if _CRASH_RECOVERY_LABEL in str(item.get('text') or ''):
        return _queue_item_backoff(item, reason, immediate=True)
    return _queue_item_backoff(item, reason, immediate=immediate)


worker_module._queue_item_backoff = _fast_crash_fixture_retry
# Keep the same service watchdog path while making its restart probe fast in
# this disposable fixture. Production defaults remain untouched.
worker_module._GLOBAL_WATCHDOG_TICK_SEC = .5

def seed():
    from fastapi import Body
    from packages.web import server

    @server.app.post('/__e2e/notice')
    async def notice(payload: dict = Body(...)):
        return await worker_module.enqueue_notice(
            payload['sessionId'], payload['text'],
            source='automation' if payload.get('noticeKind') else 'agent',
            source_session_id=payload.get('sourceSessionId') if not payload.get('noticeKind') else None,
            notice_kind=payload.get('noticeKind'),
            notice_status='done',
            job_id='e2e-job-notice' if payload.get('noticeKind') else None,
        )

    fixture.SESSION_DIR.mkdir(parents=True, exist_ok=True)
    # Cold restart must reopen the identical files, never reseed/replace them.
    if list(fixture.SESSION_DIR.glob('*.json')):
        return
    for name, adapter, count in [
        ('E2E-A', 'codex', 420), ('E2E-B', 'cbc', 120),
        ('E2E-C', 'claude', 80), ('E2E-LONG', 'codex', 5000),
    ]:
        history = [{'role': 'user' if i % 2 == 0 else 'assistant', 'content': f'{name}-history-{i:05d}'} for i in range(count)]
        workdir = fixture.RUNTIME / 'workdirs' / name
        workdir.mkdir(parents=True, exist_ok=True)
        s = sessions.create(name, adapter=adapter, workdir=str(workdir), history=history)
        s.mcp_servers = []
        s.model = 'deterministic-fixture'
        sessions.save(s)

fixture._seed_sessions = seed
fixture.main()
