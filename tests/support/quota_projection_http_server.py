"""Owned synthetic quota boundary; source policy/scheduler/API remain real."""
import json
import os
from pathlib import Path
import runpy
import sys
import time

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from packages.automation import quota_host
from tests.test_quota_policy import Fake


class ProjectionSource(Fake):
    def __init__(self, store):
        super().__init__(time.time())
        self.store = store

    async def query(self):
        # A known synthetic account admits the original monitor95. Subsequent
        # unavailable reads exercise source unknown polling and once completion.
        self.fail = 'monitor95' in self.store.read()['jobs']
        return await super().query()

    async def perform(self, command, key):
        raise AssertionError('Read-only projection must never cause a business effect')


quota_host.production = lambda store, worker, root: ProjectionSource(store)
runpy.run_path(str(ROOT / 'tests/support/automation_http_server.py'), run_name='__main__')
