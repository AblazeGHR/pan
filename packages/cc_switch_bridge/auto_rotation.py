"""Plugin-owned durable rotation control. No browser, account or Core state owner.

The host supplies the established Pan operations and authoritative event tip.
All configuration transitions and scans serialize on the same owner fence.
"""
from contextlib import ExitStack, contextmanager
import asyncio
import copy
import json
import os
from pathlib import Path
import threading
import uuid

from . import rotation
from .provider import Bridge, BridgeError


@contextmanager
def legacy_owner(profile_root):
    """Interoperate with the published launcher's FileShare.None fence.

    Hold the exact existing filename; never truncate, unlink or replace it.
    Opening an active .NET exclusive handle fails, and our retained handle
    prevents a later exclusive launcher open. No script/hash exit is assumed.
    """
    path = Path(profile_root) / '.workflow' / 'practical-script-api-20261123' / 'codex-watcher.lock'
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open('a+b') as stream:
        if os.name == 'nt':
            import msvcrt
            stream.seek(0)
            msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(stream.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            yield
        finally:
            if os.name == 'nt':
                stream.seek(0)
                msvcrt.locking(stream.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(stream.fileno(), fcntl.LOCK_UN)


class Controller:
    def __init__(self, directory, api, tip, external_jobs, *, bridge=None, legacy_root=None):
        self.directory = Path(directory)
        self.path = self.directory / 'auto-rotation.json'
        self.api, self.tip, self.external_jobs = api, tip, external_jobs
        self.bridge = bridge or Bridge(directory)
        self.legacy_root = legacy_root
        self.mutex = threading.RLock()
        self.owner = None
        self.error = None
        self.task = None

    def read(self):
        if not self.path.exists():
            return {'version': 1, 'revision': 0, 'enabled': False, 'generation': None,
                    'fallbackFilters': rotation.fallback_defaults()}
        value = json.loads(self.path.read_text(encoding='utf-8'))
        generation = value.get('generation')
        if (value.get('version') != 1 or type(value.get('revision')) is not int
                or type(value.get('enabled')) is not bool
                or generation is not None and (not isinstance(generation, str)
                    or len(generation) != 32 or any(c not in '0123456789abcdef' for c in generation))):
            raise BridgeError('rotation_state_invalid', '自动轮换状态无法读取，请保留原文件核对')
        value['fallbackFilters'] = rotation.validate_fallback(value.get('fallbackFilters', {}))
        return value

    def ledger_path(self, state):
        return self.directory / ('rotation-' + state['generation'] + '.json')

    def status(self):
        with self.mutex:
            state = self.read()
            result = copy.deepcopy(state)
            result.update(ownerActive=self.owner is not None, lastError=self.error,
                          ledgerState='absent', ledger=None)
            if state['generation'] and self.ledger_path(state).is_file():
                result['ledgerState'] = 'retained'
                result['ledger'] = rotation.preflight_ledger(rotation.Ledger(self.ledger_path(state), False).data)
            return result

    def _claim(self):
        if self.owner is None:
            owner = ExitStack()
            try:
                # Fixed global order: legacy fence -> plugin owner -> ledger.
                # Retain both owner handles across scans and until disable/drain.
                if self.legacy_root is not None:
                    owner.enter_context(legacy_owner(self.legacy_root))
                owner.enter_context(rotation.ledger_lock(self.directory / '.rotation-owner', True))
            except OSError as exc:
                owner.close()
                raise BridgeError('rotation_owner_busy', '已有轮换 owner；未启动第二个 watcher') from exc
            self.owner = owner

    def _release(self):
        if self.owner:
            self.owner.close()
            self.owner = None

    def _check_external(self):
        # The host returns identities only; never stop, modify or replay a Job.
        if self.external_jobs():
            raise BridgeError('rotation_external_owner', '检测到外部轮换 Job；请先由管理员核对并停用外部 owner')

    def configure(self, arguments):
        if set(arguments) - {'enabled', 'mode', 'expectedRevision'}:
            raise ValueError('未知自动轮换设置')
        if type(arguments.get('enabled')) is not bool or type(arguments.get('expectedRevision')) is not int:
            raise ValueError('需要启停状态和设置版本')
        with self.mutex:
            previous_owner = self.owner
            self._claim()
            try:
                return self._configure_owned(arguments)
            finally:
                if previous_owner is None and not self.read()['enabled']:
                    self._release()

    def _configure_owned(self, arguments):
        with self.mutex:
            state = self.read()
            if arguments['expectedRevision'] != state['revision']:
                raise BridgeError('settings_conflict', '设置已变化，请刷新后核对')
            enabled = arguments['enabled']
            if enabled == state['enabled']:
                if not enabled:
                    self._release()
                return self.status()
            if enabled:
                mode = arguments.get('mode')
                if mode not in ('resume', 'new'):
                    raise ValueError('开启前请选择接续账本或从新事件开始')
                if mode == 'resume' and (not state['generation'] or not self.ledger_path(state).is_file()):
                    raise BridgeError('rotation_no_ledger', '首次暂无账本，请选择从新事件开始')
                self._claim()
                try:
                    self._check_external()
                    if mode == 'new':
                        cursor = self.tip()
                        if type(cursor) is not int or cursor < 0:
                            raise rotation.Uncertain('authoritative event tip unavailable')
                        state['generation'] = uuid.uuid4().hex
                        ledger = rotation.Ledger(self.ledger_path(state), True)
                        ledger.data['cursor'] = cursor
                        ledger.save()
                    state['mode'] = mode
                    state['enabled'] = True
                    state['revision'] += 1
                    self._write(state)
                except BaseException:
                    self._release()
                    raise
            else:
                # In-flight scan finishes under mutex before disabled is committed.
                # Thus the returned revision acknowledges the exact stopped cursor.
                state['enabled'] = False
                state['revision'] += 1
                self._write(state)
                self._release()
            self.error = None
            return self.status()

    def _write(self, state):
        # Reuse the fsync+replace writer without assuming a rotation ledger shape.
        ledger = object.__new__(rotation.Ledger)
        ledger.path, ledger.execute = self.path, True
        ledger.data = state
        ledger.save()

    def configure_fallback(self, arguments):
        if set(arguments) != {'filters', 'expectedRevision'} or type(arguments.get('expectedRevision')) is not int:
            raise ValueError('需要筛选设置和设置版本')
        filters = rotation.validate_fallback(arguments['filters'])
        with self.mutex:
            previous_owner = self.owner
            self._claim()
            try:
                state = self.read()
                if arguments['expectedRevision'] != state['revision']:
                    raise BridgeError('settings_conflict', '设置已变化，请刷新后核对')
                state['fallbackFilters'] = filters
                state['revision'] += 1
                self._write(state)
            finally:
                if previous_owner is None:
                    self._release()
            return self.status()

    def scan(self):
        with self.mutex:
            state = self.read()
            if not state['enabled']:
                self._release()
                return
            self._claim()
            self._check_external()
            with rotation.ledger_lock(self.ledger_path(state), True):
                ledger = rotation.Ledger(self.ledger_path(state), True)
                rotation.observe(self.api, ledger)
                if ledger.data['batches']:
                    rotation.inspect_quota(ledger, self.bridge, fallback_filters=state['fallbackFilters'])
                    rotation.reconcile(self.api, self.bridge, ledger)
            self.error = None

    async def start(self, interval=10):
        if self.task is not None:
            return
        async def pump():
            while True:
                try:
                    # Drain a scan on shutdown; never release owner while IO continues.
                    from packages.plugins.lifecycle import io
                    await io(self.scan)
                except Exception as exc:
                    self.error = getattr(exc, 'code', type(exc).__name__)
                await asyncio.sleep(interval)
        self.task = asyncio.create_task(pump(), name='cc-switch-auto-rotation')

    async def close(self):
        if self.task:
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)
            self.task = None
        with self.mutex:
            self._release()
