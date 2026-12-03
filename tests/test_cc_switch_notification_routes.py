"""Plugin grant adapter uses the same real durable source outbox as MsgBridge."""
import asyncio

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
