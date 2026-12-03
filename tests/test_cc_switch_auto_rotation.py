"""No installed CLI, production registry, ledger or account is accessed."""
import copy
import threading

import pytest

from packages.cc_switch_bridge.auto_rotation import Controller
from packages.cc_switch_bridge import rotation
from packages.cc_switch_bridge.provider import Bridge, BridgeError
from test_cc_switch_bridge_gates import FakeCli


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


def test_priority_write_keeps_gate_and_revision(tmp_path):
    b = Bridge(tmp_path, FakeCli())
    args = {'app': 'codex', 'id': 'p-b', 'nonManualDisabled': True, 'priority': 9, 'expectedRevision': 0}
    b.invoke('panel_config', args)
    assert b.settings.priorities('codex')['p-b'] == 9
    assert b.settings.gated('codex', 'p-b')
    with pytest.raises(BridgeError):
        b.invoke('auto_switch', {'app': 'codex', 'id': 'p-b', 'expectedCurrentId': 'p-a'})
    args.update(expectedRevision=1, nonManualDisabled=False)
    args.pop('priority')
    b.invoke('panel_config', args)
    assert b.settings.priorities('codex')['p-b'] == 9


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
    o = RecoveryObserver(path)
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
    o = RecoveryObserver(path)
    notices = o.observe(sample(106, 10, 10), 106)
    assert len(notices) == 1
    assert set(notices[0]['cycle']) == {'fiveHour', 'week'}
    assert o.observe(sample(106, 10, 10), 106) == []
    # Reobservation of the same observed cycle cannot send it a second time.
    o.observe(sample(107, 100, 100), 107)
    assert o.observe(sample(108, 10, 10), 108) == []
    calls = []
    o.admit(lambda notice: calls.append(notice['id']) or True)
    RecoveryObserver(path).admit(lambda notice: calls.append(notice['id']) or True)
    assert calls == [notices[0]['id']]


@pytest.mark.parametrize('five,week', [(100, 20), (20, 100)])
def test_single_window_recovery_and_changed_catalog(tmp_path, five, week):
    from packages.cc_switch_bridge.recovery import RecoveryObserver
    o = RecoveryObserver(tmp_path / 'recovery.json')
    row = {'id': 'a', 'status': 'known', 'queriedAt': 100,
           'fiveHour': {'usedPercent': five, 'resetsAt': 200},
           'week': {'usedPercent': week, 'resetsAt': 300}}
    assert o.observe({'stable': True, 'providers': [row]}, 100) == []
    row['queriedAt'] = 101
    row['fiveHour']['usedPercent'] = row['week']['usedPercent'] = 20
    assert o.observe({'stable': False, 'providers': [row]}, 101) == []
    assert len(o.observe({'stable': True, 'providers': [row]}, 101)) == 1
