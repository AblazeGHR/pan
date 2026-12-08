"""Trusted host adapter for the plugin. Pan operation boundaries stay in Pan."""
import asyncio
from contextlib import asynccontextmanager
import json
import re
import time
from urllib.parse import parse_qs, urlsplit
import uuid

from .auto_rotation import Controller
from .provider import BridgeError
from .recovery import RecoveryObserver
from .rotation import Pan, Ledger, Uncertain, ledger_lock

SOURCE = 'plugin/cc-switch-bridge/quota-recovery'


class LocalPan(Pan):
    def __init__(self, server, loop):
        self.server, self.loop = server, loop

    def request(self, method, path, body=None):
        return asyncio.run_coroutine_threadsafe(self.dispatch(method, path, body or {}), self.loop).result()

    async def dispatch(self, method, path, body):
        server = self.server
        parsed = urlsplit(path)
        route = parsed.path
        query = parse_qs(parsed.query)
        if method == 'GET' and route == '/api/automation/events':
            svc = server.app.state.automation
            return await svc.engine.io(svc.events.page, int(query['after'][0]), int(query['limit'][0]))
        if method == 'GET' and route == '/api/list':
            return await server.api_list()
        if method == 'GET' and route == '/api/sessions':
            sessions = await server._store_read(server.sess.list_all, load_history=False)
            return {'sessions': [{'id': s.id, 'adapter': s.adapter} for s in sessions]}
        if method == 'POST' and route == '/api/sessions/wake':
            ids = body.get('sessionIds')
            if not isinstance(ids, list) or len(ids) != 1:
                raise Uncertain('invalid continuation target')
            sid = ids[0]
        else:
            match = re.fullmatch(r'/api/sessions/([^/]+)(/worker/delayed-restart)?', route)
            if not match:
                raise Uncertain('unsupported plugin operation')
            sid = match[1]
        target = await server._store_read(server._summary_session_get, sid)
        if target is None or target.adapter != 'codex':
            if method == 'GET' and route == f'/api/sessions/{sid}':
                # An authoritative missing/replaced Session is stale admission
                # evidence, as on the HTTP path. Let correlate retire only this
                # pending issue; raising here aborts all later issues and quota
                # inspection. Store failures still propagate, and effects plus
                # their receipt reads retain the unavailable-target guard.
                return {'id': sid, 'adapter': target.adapter if target else None}
            raise Uncertain('rotation target unavailable')
        if route == '/api/sessions/wake' and method == 'POST':
            # Same-incident validation remains at the existing Wake write boundary.
            return await server.api_sessions_wake(body)
        if route.endswith('/worker/delayed-restart'):
            if method == 'POST':
                return await server.api_delayed_restart(sid, existing_worker_only=True)
            if method == 'GET':
                return await server.api_delayed_restart_state(sid)
        if method == 'GET':
            return await server.api_get_session(sid, historyLimit=1)
        raise Uncertain('unsupported plugin operation')


def external_owners(jobs):
    """Read-only evidence. Unknown active rotation jobs are conflicts too."""
    found = []
    for job in jobs:
        if job.get('status') in {'completed', 'failed', 'cancelled'}:
            continue
        text = ' '.join(str(v) for v in job.get('argv', []))
        name = str(job.get('name', '')).lower()
        if ('codex_limit_rotate.py' in text or 'codex_auto_rotate' in text
                or any(legacy_launcher(value) for value in job.get('argv', []))
                or 'codex' in name and ('rotat' in name or '轮换' in name)):
            found.append(job.get('jobId'))
    return found


def legacy_launcher(value):
    """Known owned launcher family, independently of display name/cwd.

    Do not open a launcher or infer its target from cwd. Another profile's
    launcher can still target the same installed CLI/account domain; its active
    registry fact therefore blocks until an administrator reconciles it.
    """
    if not isinstance(value, str):
        return False
    path = value.replace('\\', '/').strip('\"\'').lower()
    return re.search(r'(?:^|/)\.workflow/practical-rotation-event-continuation-\d{8}/'
                     r'run-codex-watcher-(?:clean|restart)-[a-z0-9-]+\.ps1$', path) is not None


class PluginRuntime:
    def __init__(self, server, host, directory):
        self.server, self.host, self.directory = server, host, directory
        self.api = LocalPan(server, asyncio.get_running_loop())
        self.controller = Controller(directory, self.api, self.tip, self.external_jobs,
                                     legacy_root=server.DATA_DIR.parent)
        self.routes_path = directory / 'recovery-routes.json'
        self.task = None
        self.recovery_error = None

    def tip(self):
        events = self.server.app.state.automation.events
        with events.connection() as db:
            row = db.execute("SELECT seq FROM sqlite_sequence WHERE name='events'").fetchone()
            return row[0] if row else 0

    def external_jobs(self):
        # This is a query only. No reconcile/cancel/start of an external Job.
        return external_owners(self.server.background_jobs.list_jobs())

    def routes(self):
        if self.routes_path.exists():
            value = json.loads(self.routes_path.read_text(encoding='utf-8'))
        else:
            value = {'revision': 0, 'epoch': '', 'enabled': False}
        from packages.core.source_notifications import normalize
        return dict(normalize({k: v for k, v in value.items() if k != 'revision'}, strict=True),
                    revision=value['revision'])

    def save_routes(self, arguments):
        from packages.core.source_notifications import normalize
        with ledger_lock(self.directory / '.recovery-control', True):
            current = self.routes()
            if arguments['expectedRevision'] != current['revision']:
                raise BridgeError('settings_conflict', '提醒设置已变化，请刷新后核对')
            value = normalize(arguments['settings'], strict=True)
            value.update(revision=current['revision'] + 1, epoch=uuid.uuid4().hex)
            ledger = object.__new__(Ledger)
            ledger.path, ledger.execute, ledger.data = self.routes_path, True, value
            ledger.save()
            return self.routes()

    def recovery_scan(self):
        from packages.core import source_notifications
        from packages.interactions.api import get_store
        from packages.automation.quota_provider import sample
        with ledger_lock(self.directory / '.recovery-control', True):
            routes = self.routes()
            if not routes['enabled']:
                return
            bridge = self.controller.bridge
            disabled = {pid for pid, flag in bridge.settings.gates('codex').items() if flag}
            result, _ = sample(bridge, disabled, time.time, time.monotonic() + 30)
            observer = RecoveryObserver(self.directory / 'quota-recovery.json', epoch=routes['epoch'])
            # Authorization epoch binds pending admission to the original user grant.
            observer.observe(result, time.time())
            def admit(notice):
                if notice.get('epoch') != self.routes()['epoch']:
                    return 'retired'  # Never grant old evidence a new route.
                with get_store().db() as db:
                    return source_notifications.stage(db, SOURCE, notice['id'], '',
                        f"CC Switch: 账号 {notice['accountId']} 的两额度窗口已实测可用")
            observer.admit(admit)
        self.recovery_error = None

    async def status(self, arguments):
        from packages.plugins.lifecycle import io
        result = await io(self.controller.status)
        result.update(recovery=await io(self.routes), recoveryError=self.recovery_error)
        return result

    async def configure(self, arguments):
        from packages.plugins.lifecycle import io
        await io(self.controller.configure, arguments)
        return await self.status({})

    async def configure_routes(self, arguments):
        from packages.plugins.lifecycle import io
        await io(self.save_routes, arguments)
        return await self.status({})

    async def configure_fallback(self, arguments):
        from packages.plugins.lifecycle import io
        await io(self.controller.configure_fallback, arguments)
        return await self.status({})

    async def start(self):
        from packages.core import source_notifications
        source_notifications.register_source(SOURCE, lambda: {k: v for k, v in self.routes().items() if k != 'revision'}, 'CC Switch quota recovered')
        for action, callback in (('rotation_status', self.status), ('rotation_config', self.configure),
                                 ('fallback_config', self.configure_fallback),
                                 ('recovery_config', self.configure_routes)):
            self.host.local_executors[('cc-switch-bridge', 'accounts', 'cc-switch-bridge.' + action)] = callback
        await self.controller.start()
        async def pump():
            from packages.plugins.lifecycle import io
            while True:
                try:
                    await io(self.recovery_scan)
                except Exception as exc:
                    self.recovery_error = getattr(exc, 'code', type(exc).__name__)
                await asyncio.sleep(30)
        self.task = asyncio.create_task(pump(), name='cc-switch-quota-recovery')

    async def close(self):
        if self.task:
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)
        await self.controller.close()
        from packages.core import source_notifications
        source_notifications.unregister_source(SOURCE)
        for key in list(self.host.local_executors):
            if key[:2] == ('cc-switch-bridge', 'accounts'):
                del self.host.local_executors[key]


@asynccontextmanager
async def lifespan(server):
    from packages.plugins.catalog import Catalog
    from packages.plugins.data import plugin_data_dir
    host = server.app.state.plugin_panels
    if 'cc-switch-bridge' not in Catalog(host.get_manifest()).plugins:
        yield None
        return
    runtime = PluginRuntime(server, host, plugin_data_dir(host.data_root, 'cc-switch-bridge', 1))
    await runtime.start()
    try:
        yield runtime
    finally:
        await runtime.close()
