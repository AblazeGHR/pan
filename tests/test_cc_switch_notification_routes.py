"""Plugin grant adapter uses the same real durable source outbox as MsgBridge."""
import asyncio
import json
import time
from types import SimpleNamespace

import pytest

from packages.core import source_notifications as n
from packages.interactions.store import InteractionStore
from packages.cc_switch_bridge.runtime import SOURCE


@pytest.fixture
def env(tmp_path):
    store = InteractionStore(tmp_path / 'outbox.sqlite')
    config = {'enabled': True, 'system': True, 'browser': True, 'qqReport': True,
              'qqTargets': ['user:123@456'], 'epoch': 'grant-1'}
    n.register_source(SOURCE, lambda: config, 'CC Switch quota recovered')
    yield store, config
    n.unregister_source(SOURCE)


def stage(store, identity='cycle-1'):
    with store.db() as db:
        return n.stage(db, SOURCE, identity, '', 'synthetic account recovered')


def test_unregistered_denied_and_pending_parked_across_registration(env, monkeypatch):
    store, config = env
    n.unregister_source(SOURCE)
    assert stage(store) is False
    n.register_source(SOURCE, lambda: config, 'CC Switch quota recovered')
    assert stage(store)
    n.unregister_source(SOURCE)
    assert n._claim(store) is None
    with store.db() as db:
        assert {r[0] for r in db.execute('SELECT state FROM source_notification_attempts')} == {'pending'}
    n.register_source(SOURCE, lambda: config, 'CC Switch quota recovered')
    assert n._claim(store) is not None


def test_same_production_system_browser_and_qq_sender_no_unknown_replay(env, monkeypatch):
    store, _ = env
    from packages.core import notifications
    calls = []
    def system(title, body):
        calls.append(('system', title))
        return {'system': {'ok': True}}
    monkeypatch.setattr(notifications, 'dispatch_reminder', system)
    async def browser(event):
        calls.append(('browser', event))
        assert set(event) == {'type', 'notificationId'}
        payload = n.browser_event(store, event['notificationId'])
        assert payload['sessionId'] == '' and payload['title'] == 'Pan: CC Switch quota recovered'
    async def qq(**arguments):
        calls.append(('qq', arguments))
        assert arguments['target_type'] == 'private' and arguments['target_id'] == '123'
        assert arguments['bot_uin'] == '456'
        return {'ok': False, 'delivery': 'unknown'}
    assert stage(store)
    assert stage(store)
    async def drain():
        while await n.drain_once(qq, store, browser_sender=browser):
            pass
    asyncio.run(drain())
    asyncio.run(drain())
    assert [row[0] for row in calls].count('system') == 1
    assert [row[0] for row in calls].count('browser') == 1
    assert [row[0] for row in calls].count('qq') == 1
    with store.db() as db:
        assert {r[0] for r in db.execute('SELECT state FROM source_notification_attempts')} == {'sent', 'queued', 'unknown'}


@pytest.mark.parametrize('change', ['epoch', 'disabled', 'system', 'browser', 'qqReport', 'contacts'])
def test_changed_grant_never_leaks_old_pending(env, change):
    store, config = env
    stage(store)
    if change == 'epoch': config['epoch'] = 'new-grant'
    elif change == 'disabled': config['enabled'] = False
    elif change == 'contacts': config['qqTargets'] = []
    else: config[change] = False
    # Disabling an individual channel only cancels that channel, while the
    # other explicitly granted routes keep their independent attempts.
    if change == 'contacts': config['qqReport'] = False
    active = []
    while row := n._claim(store):
        active.append(row['target'])
    if change in ('epoch', 'disabled'):
        assert active == []
    if change == 'system': assert 'system' not in active
    if change == 'browser': assert 'browser' not in active
    if change in ('qqReport', 'contacts'): assert 'user:123@456' not in active


def test_plugin_does_not_inherit_global_or_session_routes(env, monkeypatch):
    store, config = env
    monkeypatch.setattr(n, 'settings', lambda _: {'enabled': True, 'system': True,
        'browser': True, 'qqReport': True, 'qqTargets': ['user:999'], 'epoch': 'global'})
    config['enabled'] = False
    stage(store)
    assert n._claim(store) is None
    assert n.routes('unregistered-source', '') == {}
    assert n.routes(SOURCE, 'ses_fake') == {}


class RecoveryCrash(BaseException):
    """Controlled process-loss boundary; never swallowed as a delivery error."""


def recovery_runtime(tmp_path, env, monkeypatch):
    from packages.cc_switch_bridge.runtime import PluginRuntime
    from packages.automation import quota_provider
    from packages.interactions import api
    store, config = env
    root = tmp_path / 'plugin'
    root.mkdir()
    runtime = object.__new__(PluginRuntime)
    runtime.directory = root
    runtime.controller = SimpleNamespace(bridge=SimpleNamespace(settings=SimpleNamespace(gates=lambda _: {})))
    runtime.routes = lambda: dict(config, revision=1)
    now = time.time()
    row = {'id': 'synthetic', 'status': 'known', 'queriedAt': now - 2,
           'fiveHour': {'usedPercent': 100, 'resetsAt': now + 3600},
           'week': {'usedPercent': 100, 'resetsAt': now + 7200}}
    monkeypatch.setattr(quota_provider, 'sample', lambda *args: ({'stable': True, 'providers': [row]}, {}))
    monkeypatch.setattr(api, 'get_store', lambda: InteractionStore(store.path))
    runtime.recovery_scan()
    row['queriedAt'] += 1
    row['fiveHour']['usedPercent'] = row['week']['usedPercent'] = 20
    return runtime, root / 'quota-recovery.json'


def test_recovery_crash_after_first_atomic_observation_restarts_into_outbox_once(env, tmp_path, monkeypatch):
    from packages.cc_switch_bridge.rotation import Ledger
    runtime, path = recovery_runtime(tmp_path, env, monkeypatch)
    original = Ledger.save
    def committed_then_crashed(ledger):
        original(ledger)
        if ledger.path == path and any(v['state'] == 'pending' for v in ledger.data.get('notices', {}).values()):
            raise RecoveryCrash()
    with monkeypatch.context() as fault:
        fault.setattr(Ledger, 'save', committed_then_crashed)
        with pytest.raises(RecoveryCrash):
            runtime.recovery_scan()
    persisted = json.loads(path.read_text(encoding='utf-8'))
    assert persisted['accounts']['synthetic']['blocked'] == {}
    assert len(persisted['notices']) == 1
    assert next(iter(persisted['notices'].values()))['epoch'] == env[1]['epoch']
    runtime.recovery_scan()  # Reopens actual file and real durable outbox.
    runtime.recovery_scan()
    with env[0].db() as db:
        assert db.execute('SELECT count(*) FROM source_notification_events WHERE source=?', (SOURCE,)).fetchone()[0] == 1
        assert db.execute('SELECT count(*) FROM source_notification_attempts WHERE source=?', (SOURCE,)).fetchone()[0] == 3
    notice = next(iter(json.loads(path.read_text(encoding='utf-8'))['notices'].values()))
    assert notice['epoch'] == env[1]['epoch'] and notice['state'] == 'admitted'


@pytest.mark.parametrize('change', ['disabled_then_reenabled', 'reconfigured', 'legacy_epochless'])
def test_crashed_pending_never_inherits_replacement_or_missing_grant(env, tmp_path, monkeypatch, change):
    from packages.cc_switch_bridge.rotation import Ledger
    runtime, path = recovery_runtime(tmp_path, env, monkeypatch)
    original = Ledger.save
    def commit_pending(ledger):
        original(ledger)
        if ledger.path == path and ledger.data.get('notices'):
            raise RecoveryCrash()
    with monkeypatch.context() as fault:
        fault.setattr(Ledger, 'save', commit_pending)
        with pytest.raises(RecoveryCrash): runtime.recovery_scan()
    if change == 'legacy_epochless':
        value = json.loads(path.read_text(encoding='utf-8'))
        for notice in value['notices'].values(): notice.pop('epoch')
        path.write_text(json.dumps(value), encoding='utf-8')
    else:
        env[1]['epoch'] = 'replacement-grant'
        if change == 'disabled_then_reenabled':
            env[1]['enabled'] = False
            runtime.recovery_scan()
            assert next(iter(json.loads(path.read_text(encoding='utf-8'))['notices'].values()))['state'] == 'pending'
            env[1].update(enabled=True, epoch='reenabled-grant')
    runtime.recovery_scan()
    runtime.recovery_scan()
    with env[0].db() as db:
        assert db.execute('SELECT count(*) FROM source_notification_events WHERE source=?', (SOURCE,)).fetchone()[0] == 0
    notice = next(iter(json.loads(path.read_text(encoding='utf-8'))['notices'].values()))
    assert notice['state'] == 'retired'
    assert notice.get('epoch') != env[1]['epoch']


def test_outbox_committed_before_local_ack_crash_reuses_original_identity(env, tmp_path, monkeypatch):
    from packages.cc_switch_bridge.rotation import Ledger
    runtime, path = recovery_runtime(tmp_path, env, monkeypatch)
    original = Ledger.save
    def crash_before_local_ack(ledger):
        if ledger.path == path and any(v['state'] == 'admitted' for v in ledger.data.get('notices', {}).values()):
            raise RecoveryCrash()
        original(ledger)
    with monkeypatch.context() as fault:
        fault.setattr(Ledger, 'save', crash_before_local_ack)
        with pytest.raises(RecoveryCrash): runtime.recovery_scan()
    pending = next(iter(json.loads(path.read_text(encoding='utf-8'))['notices'].values()))
    assert pending['state'] == 'pending' and pending['epoch'] == env[1]['epoch']
    store = env[0]
    claims = []
    while row := n._claim(store): claims.append((row['identity'], row['target']))
    assert len(claims) == 3 and {key for key, _ in claims} == {pending['id']}
    # Claimed attempts represent possible external effects. Re-admission must
    # preserve them, rather than resetting/reissuing any target after restart.
    runtime.recovery_scan()
    runtime.recovery_scan()
    assert n._claim(store) is None
    with store.db() as db:
        events = db.execute('SELECT identity FROM source_notification_events WHERE source=?', (SOURCE,)).fetchall()
        attempts = db.execute('SELECT identity,target,state FROM source_notification_attempts WHERE source=?', (SOURCE,)).fetchall()
    assert [r['identity'] for r in events] == [pending['id']]
    assert {(r['identity'], r['target']) for r in attempts} == set(claims)
    assert {r['state'] for r in attempts} == {'attempted'}
    acknowledged = next(iter(json.loads(path.read_text(encoding='utf-8'))['notices'].values()))
    assert acknowledged['id'] == pending['id'] and acknowledged['state'] == 'admitted'
