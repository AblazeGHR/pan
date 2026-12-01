"""Direct fixture extension of the existing transfer HTTP lifecycle harness."""
import asyncio
import json
import os
from pathlib import Path
import runpy
import sys
import time

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))
from tests.support import isolated_http_server

original_main = isolated_http_server.main


def main():
    # The reused transfer launcher has already isolated every store/home and
    # fenced provider spawning before it calls this entry.
    from packages.core import session, workspace
    from packages.core.adapters import CbcAdapter, CodexAdapter, KimiAdapter, ClaudeAdapter, OpencodeAdapter, DshAdapter
    root = Path(os.environ['PAN_E2E_DATA_ROOT']).resolve()
    for adapter in (CbcAdapter, CodexAdapter, KimiAdapter, ClaudeAdapter, OpencodeAdapter, DshAdapter):
        adapter.supported_models = property(lambda _: ['isolated-test-model'])
    CodexAdapter.default_model = property(lambda _: 'isolated-test-model')
    CodexAdapter._cached_models = ['isolated-test-model']
    CodexAdapter._models_cached_at = time.monotonic()
    CodexAdapter._models_ttl = 3600
    CodexAdapter.model_efforts = {'isolated-test-model': []}
    workdir = root / 'workdir'
    workdir.mkdir()
    source = workspace.create('Transfer Source')
    anchor = workspace.create('Menu Anchor')
    row = session.create('TransferSource', adapter='codex', workdir=str(workdir), model='isolated-test-model')
    row.workspace_ids = [source.id]
    row.unread_done_generation = 1
    row.unread_done_count = 1
    session.save(row)
    import packages.web.server as server
    port = int(sys.argv[sys.argv.index('--port') + 1])

    @server.app.get('/__test/transfer-identity')
    async def identity():
        return {'checkout': str(ROOT), 'runtime': str(root), 'pid': os.getpid(), 'port': port,
                'sourceId': source.id, 'anchorId': anchor.id}

    # Delay before the real commit handler, allowing unrelated frontend reads
    # and mutations during an outstanding commit. No response is mocked.
    class SlowCommit:
        def __init__(self, app):
            self.app = app

        async def __call__(self, scope, receive, send):
            if scope.get('path') == '/api/workspace-transfer/commit' and (root / 'slow-commit').exists():
                (root / 'commit-entered').touch()
                deadline = time.monotonic() + 25
                while not (root / 'commit-release').exists():
                    if time.monotonic() > deadline:
                        raise TimeoutError('Owned commit barrier timeout')
                    await asyncio.sleep(.025)
            await self.app(scope, receive, send)
    server.app.add_middleware(SlowCommit)
    original_main()


isolated_http_server.main = main
runpy.run_path(str(ROOT / 'tests/support/workspace_transfer_http_server.py'), run_name='__main__')
