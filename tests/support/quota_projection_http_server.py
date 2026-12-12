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
from packages.automation.quota_policy import Runtime
from packages.automation.service import Service
from tests.test_quota_policy import Fake

DATA = Path(os.environ['PAN_E2E_DATA_ROOT']).resolve()
diagnostic = {'ticks': 0, 'stage': 'startup', 'errors': [], 'queries': 0}


def checkpoint(policy=None):
    if policy is not None:
        from packages.core import background_jobs
        diagnostic['closed'] = policy.closed
        diagnostic['jobs'] = [{
            'purpose': row.get('quotaPolicy', {}).get('purpose'), 'status': row.get('status'),
            'enabled': row.get('enabled'), 'result': row.get('quotaResult'),
            'schedule': [{key: entry.get(key) for key in ('kind', 'enabled', 'nextFireAt')}
                         for entry in row.get('schedule', [])]}
            for row in background_jobs.list_jobs(policy.root)]
    target = DATA / 'quota-fixture-diagnostic.json'
    temporary = target.with_suffix('.json.tmp')
    temporary.write_text(json.dumps(diagnostic, indent=2), encoding='utf8')
    temporary.replace(target)


original_tick = Runtime.tick_jobs
async def observed_tick(policy):
    diagnostic.update(ticks=diagnostic['ticks'] + 1, stage='tick-enter')
    checkpoint(policy)
    try:
        result = await original_tick(policy)
    except BaseException as exc:
        diagnostic.update(stage='tick-error', lastException=type(exc).__name__)
        checkpoint(policy)
        raise
    diagnostic['stage'] = 'tick-return'
    checkpoint(policy)
    return result
Runtime.tick_jobs = observed_tick

original_diagnostic = Service.diagnostic
def observed_diagnostic(service, phase, error, event_id=None):
    diagnostic['errors'] = (diagnostic['errors'] + [{'phase': phase,
        'type': type(error).__name__, 'code': getattr(error, 'code', None)}])[-10:]
    checkpoint(service.quota_policy)
    return original_diagnostic(service, phase, error, event_id)
Service.diagnostic = observed_diagnostic


class ProjectionSource(Fake):
    def __init__(self, store):
        super().__init__(time.time())
        self.store = store

    async def query(self):
        # A known synthetic account admits the original monitor95. Subsequent
        # unavailable reads exercise source unknown polling and once completion.
        self.fail = 'monitor95' in self.store.read()['jobs']
        diagnostic.update(queries=diagnostic['queries'] + 1, providerUnavailable=self.fail)
        checkpoint()
        return await super().query()

    async def perform(self, command, key):
        raise AssertionError('Read-only projection must never cause a business effect')


quota_host.production = lambda store, worker, root: ProjectionSource(store)
runpy.run_path(str(ROOT / 'tests/support/automation_http_server.py'), run_name='__main__')
