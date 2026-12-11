"""Owned lifecycle launcher with all provider discovery and plugin coordination fenced."""
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
root = Path(os.environ['PAN_E2E_DATA_ROOT']).resolve()
for name in ('HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR',
             'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'KIMI_HOME', 'OPENCODE_CONFIG_DIR',
             'CODEBUDDY_HOME', 'CBC_HOME', 'CODEBUDDY_CONFIG_DIR', 'TMP', 'TEMP'):
    target = root / 'isolated-homes' / name.lower()
    target.mkdir(parents=True, exist_ok=True)
    os.environ[name] = str(target)
for name in ('OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'KIMI_API_KEY', 'CODEBUDDY_API_KEY', 'OPENROUTER_API_KEY'):
    os.environ.pop(name, None)
os.environ['PAN_BACKGROUND_JOBS_DIR'] = str(root / 'background_jobs')
os.environ['PAN_SCHEDULER_DIR'] = str(root / 'scheduler')
os.environ['PAN_TERMINALS_DIR'] = str(root / 'terminals')
from packages.core import session, workspace, config
from packages.core import workspace_transfer
session.SESSION_DIR = root / 'sessions'
workspace.WORKSPACE_DIR = root / 'workspaces'
workspace.clear_cache()
config.CONFIG_FILE = root / 'config.json'

# Opt-in, owned-file barriers exercise the real commit route and real lifespan.
# They are never installed unless this isolated fixture explicitly enables them.
if (root / 'enable-transfer-barriers').exists():
    import time
    original_write = workspace_transfer._write_bytes
    original_atomic_json = workspace_transfer._atomic_json
    original_drain = workspace_transfer.wait_session_saves
    def wait_release(name):
        (root / (name + '-entered')).touch()
        deadline = time.monotonic() + 20
        while not (root / (name + '-release')).exists():
            if time.monotonic() >= deadline:
                raise TimeoutError('isolated transfer barrier timed out')
            time.sleep(.01)
    def held_write(path, value):
        if (root / 'hold-transfer-write').exists() and not (root / 'transfer-write-entered').exists():
            cold = root / 'evict-unrelated-session'
            if cold.exists():
                session._cache.pop(cold.read_text(encoding='ascii').strip(), None)
            wait_release('transfer-write')
        if ((root / 'hold-new-session-write').exists() and path.parent == session.SESSION_DIR
                and not (root / 'new-session-write-entered').exists()):
            (root / 'new-session-id').write_text(path.stem, encoding='ascii')
            wait_release('new-session-write')
        result = original_write(path, value)
        if (root / 'crash-after-first-write').exists():
            os._exit(71)
        return result
    def crash_after_decision(path, value):
        result = original_atomic_json(path, value)
        if (root / 'crash-after-decision').exists() and path == workspace_transfer._journal_path() and value.get('state') == 'committed':
            os._exit(72)
        return result
    def held_drain(ids, timeout=10.0):
        pending_history = root / 'append-live-history'
        if pending_history.exists() and not (root / 'live-history-appended').exists():
            sid = pending_history.read_text(encoding='ascii').strip()
            live = session.get(sid)
            assert live is not None
            live.history.append({'role': 'user', 'content': 'isolated unsaved history'})
            (root / 'live-history-appended').touch()
        if (root / 'hold-transfer-drain').exists():
            wait_release('transfer-drain')
        return original_drain(ids, timeout)
    workspace_transfer._write_bytes = held_write
    workspace_transfer._atomic_json = crash_after_decision
    workspace_transfer.wait_session_saves = held_drain
from packages.core.adapters import CbcAdapter, CodexAdapter, KimiAdapter, ClaudeAdapter, OpencodeAdapter, DshAdapter

def prohibited(*args, **kwargs):
    (root / 'forbidden-discovery').write_text('called', encoding='utf-8')
    raise AssertionError('provider discovery prohibited in isolated fixture')

for adapter in (CbcAdapter, CodexAdapter, KimiAdapter, ClaudeAdapter, OpencodeAdapter, DshAdapter):
    adapter.supported_models = property(prohibited)
if (root / 'enable-transfer-barriers').exists():
    # Serialization can ask for an inherited default; provide a static fixture
    # while retaining the fail-fast dynamic discovery property above.
    CodexAdapter.default_model = property(lambda _self: 'isolated-test-model')
CodexAdapter.model_efforts = property(prohibited)
import subprocess
class ProhibitedPopen(subprocess.Popen):
    # Preserve Popen's type/subscription contract for Windows MCP annotations;
    # every actual process construction still fails before any OS effect.
    def __init__(self, *args, **kwargs):
        prohibited(*args, **kwargs)
subprocess.Popen = ProhibitedPopen
from packages.core import inbox_service
async def no_inbox_recovery(*args, **kwargs):
    return None
inbox_service.recover = no_inbox_recovery
inbox_service.reconcile_sources = prohibited
from packages.plugins.runtime import Runtime
async def no_plugin_events(*args, **kwargs):
    return None
Runtime.bind_events = no_plugin_events
from packages.qq import gateway_plugins
gateway_plugins.auto_start = lambda *_: None
from tests.support.isolated_http_server import main
main()
