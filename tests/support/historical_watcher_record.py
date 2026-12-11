"""Seed an already-owned historical record; never expose production admission."""
import json

from packages.jobs import cc_legacy


def seed(owner, root, job):
    path = root / 'jobs' / (job['jobId'] + '.json')
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(job), encoding='utf8')
    with owner.writer(canonical=True), owner.transaction() as db:
        cc_legacy._grants(db)
        db.execute('INSERT INTO cc_watcher_grants VALUES(?,?,?,?)',
                   (job['jobId'], cc_legacy._watcher_digest(job), *owner.token))
        db.execute('INSERT INTO legacy_leases VALUES(?)', ('cc-watcher:' + job['jobId'],))
