"""Observed account recovery cycles; elapsed time alone never implies recovery."""
import hashlib
import json
import math

from .rotation import Ledger, MAX_AGE


class RecoveryObserver:
    def __init__(self, path, *, epoch):
        if not isinstance(epoch, str) or not epoch:
            raise ValueError('Recovery observation requires an explicit authorization epoch')
        self.epoch = epoch
        self.ledger = Ledger(path, True)
        self.ledger.data.setdefault('accounts', {})
        self.ledger.data.setdefault('notices', {})
        if self.ledger.data.get('authorizationEpoch') != epoch:
            self.ledger.data['authorizationEpoch'] = epoch
            self.ledger.data['accounts'] = {}

    def observe(self, sample, now):
        # A changed catalog invalidates all rows from that read, including any
        # earlier successful quota reads. Unknown/stale samples retain evidence.
        if not isinstance(sample, dict) or sample.get('stable') is not True:
            return []
        emitted = []
        for row in sample.get('providers', []):
            if not self._fresh(row, now):
                continue
            pid = row['id']
            account = self.ledger.data['accounts'].setdefault(pid, {'at': -1, 'blocked': {}})
            if row['queriedAt'] <= account['at']:
                continue
            account['at'] = row['queriedAt']
            blocked = {key: row[key]['resetsAt'] for key in ('fiveHour', 'week')
                       if row[key]['usedPercent'] >= 100}
            if blocked:
                # Keep both originally observed blocked windows, even when one
                # recovers first. Repeated samples of a cycle don't add identities.
                account['blocked'].update(blocked)
                continue
            if not account['blocked']:
                continue  # Initial availability has no observed recovery cycle.
            cycle = account['blocked']
            identity = hashlib.sha256(json.dumps([pid, cycle], sort_keys=True).encode()).hexdigest()
            account['blocked'] = {}
            if identity not in self.ledger.data['notices']:
                notice = {'id': identity, 'accountId': pid, 'cycle': cycle,
                          'observedAt': row['queriedAt'], 'state': 'pending', 'epoch': self.epoch}
                self.ledger.data['notices'][identity] = notice
                emitted.append(notice)
        # This first fsync+replace commits the observation, cleared blocked cycle,
        # notice identity and original grant together. No caller may backfill a
        # grant after persistence: a crash there would turn pending into lost work.
        self.ledger.save()
        return emitted

    @staticmethod
    def _fresh(row, now):
        if not isinstance(row, dict) or row.get('status') != 'known' or not isinstance(row.get('id'), str):
            return False
        at = row.get('queriedAt')
        if type(at) not in (int, float) or not math.isfinite(at) or not 0 <= now - at <= MAX_AGE:
            return False
        for key in ('fiveHour', 'week'):
            window = row.get(key)
            if not isinstance(window, dict):
                return False
            used, reset = window.get('usedPercent'), window.get('resetsAt')
            if (type(used) not in (int, float) or not math.isfinite(used) or not 0 <= used <= 100
                    or type(reset) not in (int, float) or not math.isfinite(reset) or reset <= now):
                return False
        return True

    def admit(self, callback):
        """Idempotent durable admission only. External sends belong to MsgBridge.

        Retrying admission uses the original identity. The callback must durably
        deduplicate that identity before returning True; unknown retains pending.
        """
        for notice in self.ledger.data['notices'].values():
            if notice['state'] == 'pending':
                result = callback(dict(notice))
                if result is True or result == 'retired':
                    notice['state'] = 'admitted' if result is True else 'retired'
                    self.ledger.save()
