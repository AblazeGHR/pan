"""No installed CLI, production registry, ledger or account is accessed."""
import copy
import threading
import os
from contextlib import contextmanager
from pathlib import Path

import pytest

from packages.cc_switch_bridge.auto_rotation import Controller
from packages.cc_switch_bridge import rotation
from packages.cc_switch_bridge.provider import Bridge, BridgeError
from test_cc_switch_bridge_gates import FakeCli


def test_hidden_current_rotation_sample(tmp_path):
    import time
    from packages.automation.quota_provider import sample
    from tests.test_quota_provider_source import injected
    _, bridge, _, _, calls, now = injected(tmp_path)
    result, snapshot = sample(bridge, {'p-a'}, lambda: now, time.monotonic() + 8, True)
    assert result['status'] == snapshot['status'] == 'known'
    assert [c[4] for c in calls if c[3:4] == ['quota']] == ['p-b']
    assert rotation.choose(snapshot, now) == {'decision': 'switch', 'provider': 'p-b', 'expected': 'p-a'}


def test_hidden_current_reconcile_and_switch_gates(tmp_path):
    import time
    from tests.test_quota_provider_source import injected
    from test_cc_switch_bridge_gates import config
    _, bridge, listing, quotas, calls, now = injected(tmp_path)
    read = bridge.runner
    switches = []
    def runner(args, json_output=True):
        if args[3:4] == ['switch']:
            switches.append(args[4])
            listing['currentProviderId'] = args[4]
            return None
        return read(args)
    bridge.runner = runner
    config(bridge, 'p-a', True, 0)
    ledger = rotation.Ledger(tmp_path / 'ledger.json', True)
    ledger.data['batches'] = [{'status': 'observed_only', 'workers': {}, 'targets': []}]
    decision = rotation.inspect_quota(ledger, bridge, lambda: now)
    assert decision == {'decision': 'switch', 'provider': 'p-b', 'expected': 'p-a'}
    rotation.reconcile(None, bridge, ledger, now=lambda: now)
    assert switches == ['p-b'] and listing['currentProviderId'] == 'p-b'
    assert ledger.data['batches'][0]['switch']['status'] == 'confirmed'
    assert not any(c[3:5] == ['quota', 'p-a'] for c in calls)
    with pytest.raises(ValueError):
        bridge.invoke('auto_switch', {'app': 'codex', 'id': 'p-a', 'expectedCurrentId': 'p-b'})
    assert switches == ['p-b']


@pytest.mark.parametrize('case', ['target_hidden', 'current_changed', 'filtered', 'unknown', 'no_target', 'exhausted'])
def test_hidden_current_never_switches_without_confirmed_target(tmp_path, case):
    from tests.test_quota_provider_source import injected
    from test_cc_switch_bridge_gates import config
    _, bridge, listing, quotas, calls, now = injected(tmp_path)
    read = bridge.runner
    switches = []
    def runner(args, json_output=True):
        if args[3:4] == ['switch']:
            switches.append(args[4])
            return None
        return read(args)
    bridge.runner = runner
    config(bridge, 'p-a', True, 0)
    if case == 'no_target':
        config(bridge, 'p-b', True, 1)
    if case == 'unknown':
        quotas['p-b']['available'] = False
    if case == 'exhausted':
        quotas['p-b']['result']['quota']['tiers'][0]['utilization'] = 100
    ledger = rotation.Ledger(tmp_path / 'ledger.json', True)
    ledger.data['batches'] = [{'status': 'observed_only', 'workers': {}, 'targets': []}]
    filters = rotation.validate_fallback({'remainingEnabled': True, 'remainingPercent': 99}) if case == 'filtered' else None
    decision = rotation.inspect_quota(ledger, bridge, lambda: now, filters)
    if case == 'target_hidden':
        assert decision['decision'] == 'switch'
        config(bridge, 'p-b', True, 1)
    elif case == 'current_changed':
        assert decision['decision'] == 'switch'
        listing['currentProviderId'] = 'other'
    elif case in ('filtered', 'exhausted'):
        assert decision['decision'] == 'wait'
    else:
        assert decision['decision'] == 'unknown'
    rotation.reconcile(None, bridge, ledger, now=lambda: now)
    assert switches == []
    if case == 'current_changed':
        assert ledger.data['batches'][0]['status'] == 'quota_recheck'
        rotation.reconcile(None, bridge, ledger, now=lambda: now)
        assert switches == []


def test_hidden_current_sample_is_strict_by_default_and_stable(tmp_path):
    import time
    from packages.automation.quota_provider import sample
    from tests.test_quota_provider_source import injected
    _, bridge, listing, _, _, now = injected(tmp_path)
    assert sample(bridge, {'p-a'}, lambda: now, time.monotonic()+8)[1]['status'] == 'unknown'
    listing['providers'][0]['category'] = 'third_party'
    assert sample(bridge, {'p-a'}, lambda: now, time.monotonic()+8, True)[1]['status'] == 'unknown'
    listing['providers'].pop(0)
    assert sample(bridge, {'p-a'}, lambda: now, time.monotonic()+8, True)[1]['status'] == 'unknown'

    _, bridge, listing, _, _, now = injected(tmp_path / 'changed')
    original = bridge.runner
    def changing(args):
        value = original(args)
        if args[3:5] == ['quota', 'p-b']:
            listing['providers'][0]['category'] = 'third_party'
        return value
    bridge.runner = changing
    assert sample(bridge, {'p-a'}, lambda: now, time.monotonic()+8, True)[1]['status'] == 'unknown'


def test_hidden_source_absence_requires_proof_and_toggle_is_not_trigger(tmp_path):
    from test_cc_switch_bridge_gates import config
    snapshot = fallback_snapshot()
    snapshot['accounts'].pop(0)
    assert rotation.choose(snapshot, 100) == {'decision': 'unknown'}
    c = controller(tmp_path)
    ledger = rotation.Ledger(tmp_path / 'empty-ledger.json', True)
    config(c.bridge, 'p-a', True, 0)
    assert rotation.inspect_quota(ledger, c.bridge, lambda: 100) == {'decision': 'none'}
    assert not ledger.data['batches']


def fallback_snapshot(remaining=40, seconds=2 * 86400 + 18 * 3600, current_used=100):
    return {'status': 'known', 'observedAt': 100, 'currentAccountId': 'a', 'accounts': [
        {'id': 'a', 'fiveHour': {'usedPercent': current_used, 'resetsAt': 1000},
         'week': {'usedPercent': current_used, 'resetsAt': 1000}},
        {'id': 'b', 'fiveHour': {'usedPercent': 10, 'resetsAt': 1000},
         'week': {'usedPercent': 100 - remaining, 'resetsAt': 100 + seconds}}]}


@pytest.mark.parametrize('patch,remaining,seconds,passes', [
    ({'remainingEnabled': True, 'remainingPercent': 40}, 40, 1000, True),
    ({'remainingEnabled': True, 'remainingPercent': 40}, 39.999, 1000, False),
    ({'remainingEnabled': True, 'remainingPercent': 40}, 40.001, 1000, True),
    ({'resetEnabled': True, 'resetDays': 2, 'resetHours': 18}, 40, 237600, True),
    ({'resetEnabled': True, 'resetDays': 2, 'resetHours': 18}, 40, 237601, False),
    ({'resetEnabled': True, 'resetDays': 2, 'resetHours': 18}, 40, 237599, True),
    ({'resetEnabled': True, 'resetHours': 1}, 40, 3600.001, False),
    ({'dailyEnabled': True, 'dailyPercent': 20}, 40, 237600, True),
    ({'dailyEnabled': True, 'dailyPercent': 20}, 39.999, 237600, False),
    ({'dailyEnabled': True, 'dailyPercent': 20}, 40.001, 237600, True),
    ({'dailyEnabled': True, 'dailyPercent': 100}, 0.001, 86399.999, True),
    ({'dailyEnabled': True, 'dailyPercent': 100}, 0.001, 86400, False),
])
def test_fallback_independent_rules_and_exact_boundaries(patch, remaining, seconds, passes):
    filters = {**rotation.fallback_defaults(), **patch}
    decision = rotation.choose(fallback_snapshot(remaining, seconds), 100, fallback_filters=filters)
    if passes:
        assert decision == {'decision': 'switch', 'provider': 'b', 'expected': 'a'}
    else:
        assert decision == {'decision': 'wait', 'reason': 'fallback_filtered', 'until': 400}


def test_fallback_defaults_and_and_do_not_override_current_or_quota_validity():
    snapshot = fallback_snapshot()
    assert rotation.choose(snapshot, 100)['provider'] == 'b'
    filters = rotation.validate_fallback({'remainingEnabled': True, 'remainingPercent': 40,
        'resetEnabled': True, 'resetDays': 2, 'resetHours': 18,
        'dailyEnabled': True, 'dailyPercent': 20})
    assert rotation.choose(snapshot, 100, fallback_filters=filters)['provider'] == 'b'
    for patch in ({'remainingPercent': 41}, {'resetHours': 17}, {'dailyPercent': 21}):
        assert rotation.choose(snapshot, 100, fallback_filters={**filters, **patch})['reason'] == 'fallback_filtered'
    # Disabled thresholds have no effect, including out-of-range old draft values.
    off = rotation.validate_fallback({'remainingPercent': 900, 'resetDays': -1, 'dailyPercent': 900})
    assert rotation.choose(snapshot, 100, fallback_filters=off)['provider'] == 'b'
    assert rotation.choose(fallback_snapshot(current_used=10), 100,
                           fallback_filters={**filters, 'remainingPercent': 100})['decision'] == 'current'
    assert rotation.choose(snapshot, 401, fallback_filters=filters)['decision'] == 'unknown'
    snapshot['accounts'][1]['week']['usedPercent'] = 100
    # Exhaustion still picks the earliest account recovery: A at 1000 + 300,
    # rather than the much later B weekly reset used in the filter examples.
    assert rotation.choose(snapshot, 100, fallback_filters=filters) == {'decision': 'wait', 'until': 1300}


@pytest.mark.parametrize('patch', [
    {'remainingEnabled': 1}, {'dailyPercent': float('nan')}, {'resetDays': float('inf')},
    {'remainingEnabled': True, 'remainingPercent': 101},
    {'dailyEnabled': True, 'dailyPercent': -1},
    {'resetEnabled': True, 'resetDays': 1.5}, {'resetEnabled': True, 'resetHours': 24},
    {'resetEnabled': True, 'resetDays': -1}, {'unexpected': True},
])
def test_invalid_fallback_is_atomic(tmp_path, patch):
    c = controller(tmp_path)
    with pytest.raises(ValueError):
        c.configure_fallback({'expectedRevision': 0, 'filters': patch})
    assert not c.path.exists() and c.owner is None


def test_fallback_compatibility_concurrent_persistence_and_no_rotation(tmp_path):
    c = controller(tmp_path)
    assert c.read()['fallbackFilters'] == rotation.fallback_defaults()
    c.configure({'enabled': True, 'expectedRevision': 0, 'mode': 'new'})
    path = c.ledger_path(c.read())
    original = path.read_bytes()
    generation = c.read()['generation']
    # Simulate an old saved configuration with no filter fields.
    old = c.read()
    del old['fallbackFilters']
    c._write(old)
    assert c.status()['fallbackFilters'] == rotation.fallback_defaults()
    barrier = threading.Barrier(3)
    results = []
    def save(percent):
        barrier.wait()
        try:
            results.append(c.configure_fallback({'expectedRevision': 1,
                'filters': {'remainingEnabled': True, 'remainingPercent': percent}}))
        except BridgeError as exc:
            results.append(exc.code)
    threads = [threading.Thread(target=save, args=(n,)) for n in (30, 40)]
    for thread in threads: thread.start()
    barrier.wait()
    for thread in threads: thread.join(5)
    assert sum(isinstance(r, dict) for r in results) == 1
    assert 'settings_conflict' in results
    assert c.read()['revision'] == 2 and c.read()['enabled']
    assert c.read()['generation'] == generation and path.read_bytes() == original
    assert c.api.reads == []
    c._release()
    restarted = controller(tmp_path)
    assert restarted.read()['fallbackFilters'] == c.read()['fallbackFilters']
    assert restarted.read()['generation'] == generation


def test_filtered_empty_retains_pending_waits_and_recovers(tmp_path, monkeypatch):
    from packages.automation import quota_provider
    c = controller(tmp_path)
    ledger = rotation.Ledger(tmp_path / 'synthetic-ledger.json', True)
    ledger.data.update(pending={'original': {'identity': 'retained'}},
                       batches=[{'status': 'observed_only', 'id': 'original'}])
    calls = []
    clock = [100]
    def sample(*args):
        calls.append('sample')
        snapshot = fallback_snapshot()
        snapshot['observedAt'] = clock[0]
        return {}, snapshot
    monkeypatch.setattr(quota_provider, 'sample', sample)
    filters = rotation.validate_fallback({'remainingEnabled': True, 'remainingPercent': 41})
    assert rotation.inspect_quota(ledger, c.bridge, lambda: clock[0], filters)['reason'] == 'fallback_filtered'
    rotation.reconcile(c.api, c.bridge, ledger, now=lambda: clock[0])
    pending = copy.deepcopy(ledger.data['pending'])
    for clock[0] in (101, 110, 399):
        assert rotation.inspect_quota(ledger, c.bridge, lambda: clock[0], filters)['decision'] == 'wait'
    assert calls == ['sample']
    assert ledger.data['pending'] == pending and not ledger.data['batches'][0].get('switch')
    # Restart from disk; relaxing the rule bypasses the filtered wait on the
    # next normal scan, without resetting a generation or replaying an effect.
    ledger = rotation.Ledger(ledger.path, True)
    decision = rotation.inspect_quota(ledger, c.bridge, lambda: clock[0], rotation.fallback_defaults())
    assert decision['provider'] == 'b' and len(calls) == 2
    assert ledger.data['pending'] == pending
    # Unchanged rules also re-evaluate after their bounded wait expires.
    clock[0] = 400
    rotation.inspect_quota(ledger, c.bridge, lambda: clock[0], filters)
    clock[0] = 700
    assert rotation.inspect_quota(ledger, c.bridge, lambda: clock[0], filters)['reason'] == 'fallback_filtered'
    assert len(calls) == 4


def test_filter_wait_time_recovery_disabled_candidates_and_unknown_switch(tmp_path, monkeypatch):
    from packages.automation import quota_provider
    c = controller(tmp_path)
    ledger = rotation.Ledger(tmp_path / 'synthetic-ledger.json', True)
    ledger.data['batches'] = [{'status': 'observed_only'}]
    c.bridge.invoke('panel_config', {'app': 'codex', 'id': 'p-c', 'nonManualDisabled': True,
                                    'expectedRevision': 0})
    snapshot = fallback_snapshot(seconds=3900)
    # Gate and ordering settings remain inputs to the existing sampling path;
    # no disabled account may enter the quota sample.
    c.bridge.invoke('panel_order', {'app': 'codex', 'expectedRevision': 1,
                                   'ids': ['p-c', 'p-b', 'p-a']})
    snapshots = []
    def sample(bridge, disabled, now, deadline, allow_hidden_current):
        assert disabled == {'p-c'}
        snapshots.append(now())
        return {}, {**snapshot, 'observedAt': now()}
    monkeypatch.setattr(quota_provider, 'sample', sample)
    filters = rotation.validate_fallback({'resetEnabled': True, 'resetHours': 1})
    assert rotation.inspect_quota(ledger, c.bridge, lambda: 100, filters)['reason'] == 'fallback_filtered'
    assert rotation.inspect_quota(ledger, c.bridge, lambda: 399, filters)['decision'] == 'wait'
    assert rotation.inspect_quota(ledger, c.bridge, lambda: 400, filters)['provider'] == 'b'
    assert snapshots == [100, 400]
    # An unconfirmed original switch still requires a current-account quota
    # review, even if a newly qualified fallback becomes selectable.
    ledger.data['batches'][0].update(status='quota_recheck', quotaReviewRequired=True,
                                   switch={'status': 'unknown', 'to': 'b'})
    rotation.inspect_quota(ledger, c.bridge, lambda: 401, filters)
    rotation.reconcile(c.api, c.bridge, ledger, now=lambda: 401)
    assert ledger.data['batches'][0]['status'] == 'quota_recheck'
    assert ledger.data['batches'][0]['switch'] == {'status': 'unknown', 'to': 'b'}


def test_filters_preserve_eligible_priority_sorting():
    snapshot = fallback_snapshot()
    for pid, remaining in [('c', 39), ('d', 40)]:
        row = copy.deepcopy(snapshot['accounts'][1])
        row['id'] = pid
        row['week']['usedPercent'] = 100 - remaining
        snapshot['accounts'].append(row)
    filters = rotation.validate_fallback({'remainingEnabled': True, 'remainingPercent': 40})
    assert rotation.choose(snapshot, 100, {'c': 100, 'd': 5}, filters)['provider'] == 'd'
    assert rotation.choose(snapshot, 100, {'b': 5, 'd': 5}, filters)['provider'] == 'b'


class Events:
    def __init__(self):
        self.tail = 10
        self.reads = []

    def events(self, cursor):
        self.reads.append(cursor)
        return {'events': [{'seq': n, 'event': {'type': 'other'}}
                           for n in range(cursor + 1, self.tail + 1)], 'nextAfter': self.tail}


def controller(path, api=None, jobs=lambda: []):
    api = api or Events()
    return Controller(path, api, lambda: api.tail, jobs, bridge=Bridge(path, FakeCli()))


def test_local_missing_session_does_not_block_later_issue_or_quota(tmp_path, monkeypatch):
    """Use the real host adapter, controller and ledger, with synthetic host IO."""
    import asyncio
    from types import SimpleNamespace
    from packages.cc_switch_bridge.runtime import LocalPan
    from packages.automation import quota_provider
    from test_codex_limit_rotate_script import issue, detail

    missing = issue('a-missing')
    missing['payload']['correlation']['sessionId'] = 'gone'
    missing['system']['sessionId'] = 'gone'
    live = issue('z-live')
    reads, samples = [], []

    async def scenario():
        def get_session(sid):
            reads.append(sid)
            return SimpleNamespace(adapter='codex') if sid == 's1' else None

        async def store_read(fn, *args, **kwargs):
            return fn(*args, **kwargs)

        async def api_get_session(sid, **kwargs):
            assert sid == 's1' and kwargs == {'historyLimit': 1}
            return detail(live)

        async def api_list():
            return {'workers': []}

        class LocalEvents(LocalPan):
            def events(self, cursor):
                return {'events': [], 'nextAfter': cursor}

        server = SimpleNamespace(_summary_session_get=get_session, _store_read=store_read,
            api_get_session=api_get_session, api_list=api_list,
            sess=SimpleNamespace(list_all=lambda **kwargs: []))
        api = LocalEvents(server, asyncio.get_running_loop())
        c = Controller(tmp_path, api, lambda: 0, lambda: [], bridge=Bridge(tmp_path, FakeCli()))
        c.configure({'enabled': True, 'mode': 'new', 'expectedRevision': 0})
        path = c.ledger_path(c.read())
        ledger = rotation.Ledger(path, True)
        ledger.data['pending'] = {e['id']: rotation.valid_issue(e) for e in (missing, live)}
        ledger.save()

        def sample(*args):
            samples.append('sample')
            return {}, {'status': 'unknown'}

        monkeypatch.setattr(quota_provider, 'sample', sample)
        try:
            await asyncio.to_thread(c.scan)
            saved = rotation.Ledger(path, False).data
            assert saved['pending'] == {}
            assert saved['seen']['a-missing']['outcome'] == 'stale'
            assert saved['seen']['z-live']['outcome'] == 'matched'
            assert samples == ['sample']
            assert len(saved['batches']) == 1
            batch = saved['batches'][0]
            assert batch['inventoryPending'] is False and batch['workers'] == {}
            assert batch['targets'][0]['trigger']['issueId'] == 'z-live'
            assert batch['quotaDecision'] == {'decision': 'unknown'}
            assert batch['status'] == 'observed_only'
            assert not batch.get('switch') and not batch['targets'][0].get('continuation')
            # Settled admission cannot duplicate the target on the next scan.
            await asyncio.to_thread(c.scan)
            assert len(rotation.Ledger(path, False).data['batches']) == 1
        finally:
            c._release()

    asyncio.run(scenario())
    assert reads[0:2] == ['gone', 's1']


@pytest.mark.parametrize('adapter', [None, 'other'])
def test_local_unavailable_session_read_is_stale_but_effects_stay_denied(adapter):
    import asyncio
    from types import SimpleNamespace
    from packages.cc_switch_bridge.runtime import LocalPan

    async def scenario():
        async def store_read(fn, *args):
            return fn(*args)
        target = SimpleNamespace(adapter=adapter) if adapter else None
        server = SimpleNamespace(_store_read=store_read,
            _summary_session_get=lambda sid: target)
        api = LocalPan(server, asyncio.get_running_loop())
        result = await api.dispatch('GET', '/api/sessions/gone?historyLimit=1', {})
        assert result == {'id': 'gone', 'adapter': adapter}
        assert rotation.correlate({'correlation': {'sessionId': 'gone'}}, result) == 'stale'
        for method, path, body in [
            ('POST', '/api/sessions/wake', {'sessionIds': ['gone']}),
            ('POST', '/api/sessions/gone/worker/delayed-restart', {}),
            ('GET', '/api/sessions/gone/worker/delayed-restart', {}),
        ]:
            with pytest.raises(rotation.Uncertain, match='unavailable'):
                await api.dispatch(method, path, body)
    asyncio.run(scenario())


def test_local_session_store_failure_is_not_a_missing_session():
    import asyncio
    from types import SimpleNamespace
    from packages.cc_switch_bridge.runtime import LocalPan

    async def scenario():
        async def store_read(fn, *args):
            raise OSError('synthetic store failure')
        server = SimpleNamespace(_store_read=store_read, _summary_session_get=lambda sid: None)
        api = LocalPan(server, asyncio.get_running_loop())
        with pytest.raises(OSError, match='synthetic store failure'):
            await api.dispatch('GET', '/api/sessions/gone', {})
    asyncio.run(scenario())


def test_disabled_first_start_and_explicit_baseline(tmp_path):
    c = controller(tmp_path)
    assert c.status()['ledgerState'] == 'absent'
    c.scan()
    assert c.api.reads == []
    assert c.configure({'enabled': False, 'expectedRevision': 0})['ownerActive'] is False
    for mode in (None, 'resume'):
        with pytest.raises(ValueError):
            c.configure({'enabled': True, 'expectedRevision': 0, 'mode': mode})
    state = c.configure({'enabled': True, 'expectedRevision': 0, 'mode': 'new'})
    assert state['ledger']['cursor'] == 10
    c.scan()
    assert c.api.reads == [10]
    c._release()


def test_restart_resume_retains_unknown_pending_waiting_and_disabled_events(tmp_path):
    c = controller(tmp_path)
    c.configure({'enabled': True, 'mode': 'new', 'expectedRevision': 0})
    path = c.ledger_path(c.read())
    ledger = rotation.Ledger(path, True)
    # Exact opaque unresolved evidence survives disable/restart. Scan behavior
    # for these states is covered by the original rotation contract suite.
    ledger.data.update(pending={'p': {'original': 'identity'}}, seen={'x': {'outcome': 'unknown'}},
                       batches=[{'status': 'unknown', 'switch': {'status': 'unknown'}}])
    ledger.save()
    original = copy.deepcopy(ledger.data)
    c.configure({'enabled': False, 'expectedRevision': 1})
    c.api.tail = 15
    restarted = controller(tmp_path, c.api)
    status = restarted.configure({'enabled': True, 'mode': 'resume', 'expectedRevision': 2})
    assert rotation.Ledger(path, False).data == original
    assert status['generation'] == c.read()['generation']
    restarted._release()


def test_new_generation_does_not_mix_old_batches(tmp_path):
    c = controller(tmp_path)
    first = c.configure({'enabled': True, 'mode': 'new', 'expectedRevision': 0})
    old = c.ledger_path(c.read())
    before = old.read_bytes()
    c.configure({'enabled': False, 'expectedRevision': 1})
    c.api.tail = 20
    new = c.configure({'enabled': True, 'mode': 'new', 'expectedRevision': 2})
    assert first['generation'] != new['generation']
    assert new['ledger']['cursor'] == 20 and new['ledger']['batchCount'] == 0
    assert old.read_bytes() == before
    c._release()


def test_external_owner_rejected_without_state_change(tmp_path):
    c = controller(tmp_path, jobs=lambda: ['external-job'])
    with pytest.raises(BridgeError, match='外部'):
        c.configure({'enabled': True, 'mode': 'new', 'expectedRevision': 0})
    assert not c.path.exists() and c.owner is None


def test_tip_failure_keeps_disabled_revision_and_existing_evidence(tmp_path):
    c = controller(tmp_path)
    c.configure({'enabled': True, 'mode': 'new', 'expectedRevision': 0})
    c.configure({'enabled': False, 'expectedRevision': 1})
    before = c.path.read_bytes()
    ledgers = {p.name: p.read_bytes() for p in tmp_path.glob('rotation-*.json')}
    c.tip = lambda: None
    with pytest.raises(rotation.Uncertain):
        c.configure({'enabled': True, 'mode': 'new', 'expectedRevision': 2})
    assert c.path.read_bytes() == before
    assert {p.name: p.read_bytes() for p in tmp_path.glob('rotation-*.json')} == ledgers
    assert c.owner is None


def test_registry_conflict_recognizes_legacy_launcher_but_not_terminal_jobs():
    from packages.cc_switch_bridge.runtime import external_owners
    jobs = [
        {'jobId': 'legacy', 'status': 'running', 'name': 'Codex rotation watcher', 'argv': ['powershell', 'launcher.ps1']},
        {'jobId': 'script', 'status': 'starting', 'argv': ['python', 'scripts/codex_limit_rotate.py']},
        {'jobId': 'old', 'status': 'completed', 'argv': ['python', 'scripts/codex_limit_rotate.py']},
        {'jobId': 'other', 'status': 'running', 'argv': ['python', 'unrelated.py']},
    ]
    assert external_owners(jobs) == ['legacy', 'script']


@pytest.mark.parametrize('variant', ['clean', 'restart'])
def test_actual_legacy_launcher_identity_without_display_name(variant):
    from packages.cc_switch_bridge.runtime import external_owners
    record = {'jobId': 'synthetic-legacy', 'status': 'running',
        'name': 'Codex 换号 watcher · 续跑' if variant == 'clean' else 'renamed',
        'cwd': 'D:/unrelated-profile',
        'argv': ['powershell.exe', '-NoProfile', '-File',
            f'D:/project/Pan/.workflow/practical-rotation-event-continuation-20261202/run-codex-watcher-{variant}-20261202-191834-854.ps1']}
    assert external_owners([record]) == ['synthetic-legacy']


@pytest.mark.parametrize('path', [
    'E:/other-profile/.workflow/practical-rotation-event-continuation-20261202/run-codex-watcher-clean-20261202-191834-854.ps1',
    r'D:\project\Pan\.workflow\practical-rotation-event-continuation-20261202\run-codex-watcher-restart-20261202-191834-854.ps1',
])
def test_legacy_launcher_cross_profile_and_separator_boundaries(path):
    from packages.cc_switch_bridge.runtime import external_owners
    record = {'jobId': 'other-profile', 'name': 'unrelated display', 'cwd': 'Z:/not-the-target',
              'argv': ['powershell', '-File', path], 'status': 'starting'}
    assert external_owners([record]) == ['other-profile']
    record['status'] = 'completed'
    assert external_owners([record]) == []


@pytest.mark.parametrize('path', [
    'D:/project/Pan/.workflow/unrelated/run-codex-watcher-clean-20261202.ps1',
    'D:/project/Pan/.workflow/practical-rotation-event-continuation-20261202/report-clean-20261202.ps1',
    'D:/project/Pan/docs/run-codex-watcher-clean-20261202.ps1',
    'D:/project/Pan/.workflow/practical-rotation-event-continuation-20261202/run-codex-watcher-clean-20261202.ps1.bak',
])
def test_non_watcher_argv_negative_controls(path):
    from packages.cc_switch_bridge.runtime import external_owners
    assert external_owners([{'jobId': 'not-watcher', 'status': 'running',
                            'name': 'report', 'argv': ['powershell', path]}]) == []


@contextmanager
def old_launcher_fence(root):
    """Owned exact FileShare.None equivalent; never a real launcher or path."""
    from packages.cc_switch_bridge.auto_rotation import legacy_owner
    if os.name != 'nt':
        with legacy_owner(root):
            yield
        return
    import ctypes
    from ctypes import wintypes
    path = Path(root) / '.workflow/practical-script-api-20261123/codex-watcher.lock'
    path.parent.mkdir(parents=True, exist_ok=True)
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.CreateFileW.argtypes = (wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD,
        wintypes.LPVOID, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE)
    kernel.CreateFileW.restype = wintypes.HANDLE
    kernel.CloseHandle.argtypes = (wintypes.HANDLE,)
    kernel.CloseHandle.restype = wintypes.BOOL
    handle = kernel.CreateFileW(str(path), 0xC0000000, 0, None, 4, 0x80, None)
    if handle == wintypes.HANDLE(-1).value:
        raise OSError(ctypes.get_last_error(), 'owned legacy fence busy')
    try:
        yield
    finally:
        assert kernel.CloseHandle(handle)


def test_legacy_fence_blocks_enable_and_does_not_change_old_evidence(tmp_path):
    c = controller(tmp_path / 'data/plugins/cc-switch-bridge')
    c.legacy_root = tmp_path
    path = tmp_path / '.workflow/practical-script-api-20261123/codex-watcher.lock'
    path.parent.mkdir(parents=True)
    path.write_bytes(b'synthetic legacy owner evidence')
    with old_launcher_fence(tmp_path):
        with pytest.raises(BridgeError, match='owner'):
            c.configure({'enabled': True, 'mode': 'new', 'expectedRevision': 0})
        assert c.owner is None and not c.path.exists()
        # The old handle is still held after refusal. A second open is refused.
        with pytest.raises(OSError):
            with old_launcher_fence(tmp_path): pass
    assert path.read_bytes() == b'synthetic legacy owner evidence'


def test_plugin_holds_legacy_fence_between_scans_and_releases_on_disable(tmp_path):
    c = controller(tmp_path / 'data/plugins/cc-switch-bridge')
    c.legacy_root = tmp_path
    c.configure({'enabled': True, 'mode': 'new', 'expectedRevision': 0})
    try:
        for _ in range(2):
            with pytest.raises(OSError):
                with old_launcher_fence(tmp_path): pass
            c.scan()
        c.configure({'enabled': False, 'expectedRevision': 1})
        with old_launcher_fence(tmp_path):
            with pytest.raises(BridgeError, match='owner'):
                c.configure({'enabled': True, 'mode': 'resume', 'expectedRevision': 2})
    finally:
        c._release()


def test_different_profile_fence_does_not_lock_other_profile_files(tmp_path):
    one, two = tmp_path / 'one', tmp_path / 'two'
    c = controller(one / 'data/plugins/cc-switch-bridge')
    c.legacy_root = one
    with old_launcher_fence(two):
        c.configure({'enabled': True, 'mode': 'new', 'expectedRevision': 0})
        c._release()


def test_new_owner_conflict_releases_legacy_fence_in_reverse_order(tmp_path):
    directory = tmp_path / 'data/plugins/cc-switch-bridge'
    c = controller(directory)
    c.legacy_root = tmp_path
    with rotation.cli_owner(directory, True):
        with pytest.raises(BridgeError, match='owner'):
            c.configure({'enabled': True, 'mode': 'new', 'expectedRevision': 0})
        assert c.owner is None
        with old_launcher_fence(tmp_path): pass


def test_legacy_job_appears_after_enable_no_scan_effect(tmp_path):
    from packages.cc_switch_bridge.runtime import external_owners
    jobs = []
    c = controller(tmp_path / 'data/plugins/cc-switch-bridge', jobs=lambda: external_owners(jobs))
    c.legacy_root = tmp_path
    c.configure({'enabled': True, 'mode': 'new', 'expectedRevision': 0})
    before = c.ledger_path(c.read()).read_bytes()
    jobs.append({'jobId': 'other-profile', 'status': 'running', 'name': 'renamed', 'argv': [
        'E:/other/.workflow/practical-rotation-event-continuation-20261202/run-codex-watcher-clean-20261202-191834-854.ps1']})
    try:
        with pytest.raises(BridgeError, match='外部'):
            c.scan()
        assert c.api.reads == []
        assert c.ledger_path(c.read()).read_bytes() == before
        with pytest.raises(OSError):
            with old_launcher_fence(tmp_path): pass
        c.configure({'enabled': False, 'expectedRevision': 1})
        with old_launcher_fence(tmp_path): pass
    finally:
        c._release()


def test_replicas_and_stale_revision_fail_closed(tmp_path):
    c = controller(tmp_path)
    c.configure({'enabled': True, 'mode': 'new', 'expectedRevision': 0})
    other = controller(tmp_path)
    with pytest.raises(BridgeError, match='owner'):
        other.scan()
    with pytest.raises(BridgeError, match='变化'):
        c.configure({'enabled': False, 'expectedRevision': 0})
    c._release()


def test_disable_waits_for_scan_and_acknowledges_cursor(tmp_path, monkeypatch):
    c = controller(tmp_path)
    c.configure({'enabled': True, 'mode': 'new', 'expectedRevision': 0})
    entered, release, stopped = threading.Event(), threading.Event(), threading.Event()
    original = rotation.observe
    def observe(api, ledger):
        entered.set()
        assert release.wait(5)
        return original(api, ledger)
    monkeypatch.setattr(rotation, 'observe', observe)
    c.api.tail = 12
    scan = threading.Thread(target=c.scan)
    scan.start()
    assert entered.wait(5)
    def disable():
        c.configure({'enabled': False, 'expectedRevision': 1})
        stopped.set()
    stop = threading.Thread(target=disable)
    stop.start()
    assert not stopped.wait(.05)
    release.set()
    scan.join(5); stop.join(5)
    assert stopped.is_set()
    assert c.status()['ledger']['cursor'] == 12
    assert c.owner is None


def test_priority_preserves_ties_current_and_wait_contract():
    def row(pid, used, reset):
        return {'id': pid, 'fiveHour': {'usedPercent': used, 'resetsAt': reset},
                'week': {'usedPercent': 50, 'resetsAt': reset + 100}}
    snapshot = {'status': 'known', 'observedAt': 100, 'currentAccountId': 'a',
                'accounts': [row('a', 100, 200), row('b', 20, 250), row('c', 30, 300)]}
    assert rotation.choose(snapshot, 100)['provider'] == 'b'
    assert rotation.choose(snapshot, 100, {'b': 5, 'c': 5})['provider'] == 'b'
    assert rotation.choose(snapshot, 100, {'c': 6})['provider'] == 'c'
    snapshot['accounts'][0]['fiveHour']['usedPercent'] = 10
    assert rotation.choose(snapshot, 100, {'c': 100})['decision'] == 'current'
    for account in snapshot['accounts']:
        account['fiveHour']['usedPercent'] = account['week']['usedPercent'] = 100
    assert rotation.choose(snapshot, 100, {'c': 100}) == {'decision': 'wait', 'until': 600}


def test_saved_rotation_order_decides_the_next_switch_and_keeps_current():
    def row(pid, used, reset):
        return {'id': pid, 'fiveHour': {'usedPercent': used, 'resetsAt': reset},
                'week': {'usedPercent': 50, 'resetsAt': reset + 100}}
    snapshot = {'status': 'known', 'observedAt': 100, 'currentAccountId': 'a',
                'accounts': [row('a', 100, 200), row('b', 20, 250), row('c', 30, 300)]}
    # The Panel order saved through the bridge is the only input the rotation
    # needs; no per-profile priority number is typed anywhere.
    import tempfile
    with tempfile.TemporaryDirectory() as directory:
        bridge = Bridge(directory, FakeCli(['a', 'b', 'c']))
        bridge.invoke('panel_order', {'app': 'codex', 'expectedRevision': 0,
                                      'ids': ['c', 'b', 'a']})
        priorities = bridge.settings.priorities('codex')
        assert rotation.choose(snapshot, 100, priorities)['provider'] == 'c'
        # A still-usable current account stays selected even when the saved
        # order ranks another usable account above it.
        assert rotation.choose({**snapshot, 'accounts': [row('a', 10, 200),
            row('b', 20, 250), row('c', 30, 300)]}, 100, priorities)['decision'] == 'current'


def test_gate_write_keeps_rotation_order_and_refuses_a_priority_field(tmp_path):
    b = Bridge(tmp_path, FakeCli())
    b.invoke('panel_order', {'app': 'codex', 'expectedRevision': 0,
                             'ids': ['p-b', 'p-a', 'p-c']})
    priorities = b.settings.priorities('codex')
    b.invoke('panel_config', {'app': 'codex', 'id': 'p-b', 'nonManualDisabled': True,
                              'expectedRevision': 1})
    # A gate write never moves rotation order; only the full-order operation does.
    assert b.settings.priorities('codex') == priorities
    assert b.settings.gated('codex', 'p-b')
    with pytest.raises(BridgeError):
        b.invoke('auto_switch', {'app': 'codex', 'id': 'p-b', 'expectedCurrentId': 'p-a'})
    with pytest.raises(ValueError, match='未知设置参数'):
        b.invoke('panel_config', {'app': 'codex', 'id': 'p-b', 'nonManualDisabled': False,
                                  'expectedRevision': 2, 'priority': 9})
    b.invoke('panel_config', {'app': 'codex', 'id': 'p-b', 'nonManualDisabled': False,
                              'expectedRevision': 2})
    assert b.settings.priorities('codex') == priorities


def test_other_replica_cannot_acknowledge_disable(tmp_path):
    owner = controller(tmp_path)
    owner.configure({'enabled': True, 'mode': 'new', 'expectedRevision': 0})
    other = controller(tmp_path)
    with pytest.raises(BridgeError, match='owner'):
        other.configure({'enabled': False, 'expectedRevision': 1})
    assert owner.read()['enabled']
    owner._release()


def test_legacy_cli_and_plugin_share_owner_across_distinct_ledgers(tmp_path):
    c = controller(tmp_path)
    c.configure({'enabled': True, 'mode': 'new', 'expectedRevision': 0})
    with pytest.raises(OSError):
        with rotation.cli_owner(tmp_path, True):
            pytest.fail('second owner admitted')
    c._release()
    # An enabled plugin remains authoritative between service lifetimes too.
    with pytest.raises(rotation.Uncertain, match='enabled'):
        with rotation.cli_owner(tmp_path, True):
            pytest.fail('external owner admitted while plugin enabled')
    c.configure({'enabled': False, 'expectedRevision': 1})
    with rotation.cli_owner(tmp_path, True):
        with pytest.raises(BridgeError, match='owner'):
            c.configure({'enabled': True, 'mode': 'resume', 'expectedRevision': 2})


def test_disabled_events_consumed_on_resume(tmp_path):
    c = controller(tmp_path)
    first = c.configure({'enabled': True, 'mode': 'new', 'expectedRevision': 0})
    c.configure({'enabled': False, 'expectedRevision': 1})
    c.api.tail = 18
    resumed = controller(tmp_path, c.api)
    resumed.configure({'enabled': True, 'mode': 'resume', 'expectedRevision': 2})
    resumed.scan()
    assert c.api.reads == [10]
    assert resumed.status()['ledger']['cursor'] == 18
    assert resumed.read()['generation'] == first['generation']
    resumed._release()


def test_recovery_requires_both_fresh_windows_and_deduplicates_restart(tmp_path):
    from packages.cc_switch_bridge.recovery import RecoveryObserver
    path = tmp_path / 'recovery.json'
    o = RecoveryObserver(path, epoch='grant-1')
    def sample(at, five, week, **patch):
        row = {'id': 'a', 'status': 'known', 'queriedAt': at,
               'fiveHour': {'usedPercent': five, 'resetsAt': 1000},
               'week': {'usedPercent': week, 'resetsAt': 2000}}
        row.update(patch)
        return {'stable': True, 'providers': [row]}
    assert o.observe(sample(100, 10, 10), 100) == []
    assert o.observe(sample(101, 100, 100), 101) == []
    assert o.observe(sample(102, 10, 100), 102) == []
    assert o.observe(sample(103, 10, 10, status='unknown'), 103) == []
    assert o.observe(sample(104, 10, 10), 500) == []
    assert o.observe(sample(105, 10, 10), 3000) == []
    o = RecoveryObserver(path, epoch='grant-1')
    notices = o.observe(sample(106, 10, 10), 106)
    assert len(notices) == 1
    assert set(notices[0]['cycle']) == {'fiveHour', 'week'}
    assert o.observe(sample(106, 10, 10), 106) == []
    # Reobservation of the same observed cycle cannot send it a second time.
    o.observe(sample(107, 100, 100), 107)
    assert o.observe(sample(108, 10, 10), 108) == []
    calls = []
    o.admit(lambda notice: calls.append(notice['id']) or True)
    RecoveryObserver(path, epoch='grant-1').admit(lambda notice: calls.append(notice['id']) or True)
    assert calls == [notices[0]['id']]


@pytest.mark.parametrize('five,week', [(100, 20), (20, 100)])
def test_single_window_recovery_and_changed_catalog(tmp_path, five, week):
    from packages.cc_switch_bridge.recovery import RecoveryObserver
    o = RecoveryObserver(tmp_path / 'recovery.json', epoch='grant-1')
    row = {'id': 'a', 'status': 'known', 'queriedAt': 100,
           'fiveHour': {'usedPercent': five, 'resetsAt': 200},
           'week': {'usedPercent': week, 'resetsAt': 300}}
    assert o.observe({'stable': True, 'providers': [row]}, 100) == []
    row['queriedAt'] = 101
    row['fiveHour']['usedPercent'] = row['week']['usedPercent'] = 20
    assert o.observe({'stable': False, 'providers': [row]}, 101) == []
    assert len(o.observe({'stable': True, 'providers': [row]}, 101)) == 1
