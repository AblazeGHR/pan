from tests.support.auth_credentials import provision
"""Original practical quota contracts under a canonical-owned HTTP host.

Historical native test names preserve declaration provenance; CC no longer
creates canonical compositions or NativeQuota receipts. Non-CC gates remain.
"""
import asyncio
import copy
import json
import os
import socket
import sys
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
import uvicorn
from fastapi import FastAPI

from packages.automation.api import install
USER = {'type': 'user', 'id': 'local'}
from packages.automation.quota_policy import Adapter, Store
from packages.automation.service import Service
from packages.jobs import final_api
from packages.jobs.final_service import bind


@contextmanager
def owned_tcp(root, adapter=None, dispatch=False, policy_clock=None):
    app = FastAPI()
    automation = Service(root / 'automation', SimpleNamespace(workers={}, set_running_observer=lambda callback: None), None)
    automation.auth = final_api.CanonicalUserAuth(root / 'automation')
    service = bind(app, automation, root / 'canonical')
    service.legacy_roots = [root / 'background_jobs']
    policy = automation.quota_policy
    if adapter is not None:policy.adapter=adapter
    if policy_clock is not None:policy.clock=policy_clock
    app.state.automation = automation
    from packages.jobs.action_api import router as actions
    from packages.jobs.api import router as jobs
    final_api.install(app, actions, jobs)
    install(SimpleNamespace(app=app))

    server_loop=None

    @app.on_event('startup')
    async def start():
        nonlocal server_loop
        server_loop=asyncio.get_running_loop()
        await service.start()
        await automation.start()
        if adapter is not None:policy.adapter=adapter
        if not dispatch:
            automation.cc_maintenance.cancel()
            try:await automation.cc_maintenance
            except asyncio.CancelledError:pass
            automation.cc_maintenance=None
            service.closed=True
            service.task.cancel()
            try:await service.task
            except asyncio.CancelledError:pass
            service.task=None
            service.closed=False

    @app.on_event('shutdown')
    async def close():
        await automation.close()
        await service.close()

    listener = socket.socket()
    listener.bind(('127.0.0.1', 0))
    listener.listen()
    port = listener.getsockname()[1]
    assert port not in (8767, 8768)
    server = uvicorn.Server(uvicorn.Config(app, log_level='error'))
    thread = threading.Thread(target=server.run, kwargs={'sockets': [listener]}, daemon=True)
    thread.start()
    try:
        wait(lambda: server.started)
        with httpx.Client(base_url=f'http://127.0.0.1:{port}', trust_env=False, timeout=10) as client:
            token = client.post('/api/automation/login', json={'key': provision(automation.auth)}).json()['token']
            client.headers['Authorization'] = 'Bearer ' + token
            yield SimpleNamespace(client=client, service=service, policy=policy, port=port, loop=server_loop)
    finally:
        server.should_exit = True
        thread.join(15)
        listener.close()
        assert not thread.is_alive()
        with socket.socket() as probe:
            assert probe.connect_ex(('127.0.0.1',port)) != 0


def wait(fn):
    deadline = time.monotonic() + 12
    while time.monotonic() < deadline:
        result = fn()
        if result:
            return result
        time.sleep(.05)
    raise AssertionError('owned TCP condition timed out')


def pump(h):
    """Drive the original quota tick on its owner loop, with an owned due point."""
    async def drive():
        from datetime import datetime, timedelta
        from packages.core import background_jobs
        from packages.jobs.cc_legacy import _quota_pass
        def due():
            with _quota_pass(h.policy, h.service.owner):
                for job in background_jobs.list_jobs(h.policy.root):
                    if job.get('action')!={'api':'quota_query'} or not job.get('enabled'):continue
                    for entry in job.get('schedule',[]):
                        background_jobs._apply_entry_change(job['jobId'],entry['id'],
                            {'nextFireAt':(datetime.now()-timedelta(seconds=1)).isoformat()}, {},h.policy.root)
        await asyncio.to_thread(due)
        await h.policy.tick_jobs()
    return asyncio.run_coroutine_threadsafe(drive(),h.loop).result(timeout=12)


URL = '/api/automation/quota-policy'


def probe_owned_rebind(port):
    # Match asyncio.create_server's production listener policy. POSIX accepted
    # connections can remain in TIME_WAIT after the listener/process retires.
    # SO_REUSEADDR permits that restart; SO_REUSEPORT is deliberately never set.
    reuse_address = os.name == 'posix' and sys.platform != 'cygwin'
    with socket.socket() as probe:
        if reuse_address:
            probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        probe.bind(('127.0.0.1', port))
    return {'bound': True, 'reuseAddress': reuse_address, 'reusePort': False}


class RecordingQuota(Adapter):
    def __init__(self, now, used):
        self.now, self.used, self.queries, self.inventories = now, used, 0, 0

    async def query(self):
        self.queries += 1
        return {'status': 'known', 'observedAt': self.now, 'currentAccountId': 'acct-a',
            'accounts': [{'id': 'acct-a',
                'fiveHour': {'usedPercent': self.used, 'resetsAt': self.now + 300},
                'week': {'usedPercent': 10, 'resetsAt': self.now + 600}}]}

    async def inventory(self):
        self.inventories += 1
        return {'runtimeEpoch': 'quota-epoch', 'observedAt': self.now,
            'currentAccountId': 'acct-a', 'workers': [{
                'sessionId': 'owned-ma', 'workerId': 'owned-ma-worker', 'generation': 1,
                'role': 'ma', 'status': 'running', 'adapter': 'codex', 'accountId': 'acct-a',
                'alive': True, 'processIdentity': {'pid': 4242, 'birthToken': 'quota-birth'},
                'task': {'taskId': 'quota-task', 'executionSeq': 1, 'state': 'unfinished'}}]}


def automatic(h):
    state = h.client.get(URL).json()
    response = h.client.put(URL, json={'mode': 'automatic', 'maSessionId': 'owned-ma',
                                     'expectedRevision': state['revision']})
    assert response.status_code == 200, response.text


def admit(h, kind='once'):
    state = h.client.get(URL).json()
    response = h.client.post(URL + '/query-jobs', json={'kind': kind, 'expectedRevision': state['revision']})
    assert response.status_code == 200, response.text
    return response.json()['job']


def test_unknown_real_tcp_cold_reopen(tmp_path):
    root=tmp_path/'owned'
    with owned_tcp(root) as h:
        automatic(h)
        body={'kind':'once','expectedRevision':h.policy.store.read()['revision']}
        assert h.client.post(URL+'/query-jobs',json=body,headers={'Authorization':'Bearer invalid'}).status_code==401
        assert h.client.post(URL+'/query-jobs',json={**body,'expectedRevision':0}).status_code==409
        assert h.client.post(URL+'/query-jobs',json={**body,'kind':'monitor95'}).status_code==409
        job=admit(h);jid=job['jobId'];pump(h)
        original=source_job(h,jid)
        assert original['status']=='completed' and not original['enabled']
        assert original['quotaResult']=={'status':'unknown','thresholdReached':False}
        assert not h.policy.store.read()['commands']
        assert not any(k in h.policy.store.read() for k in ('nativeEffects','nativeAdmissions','reservations'))
        assert admit(h)['jobId']==jid
        pump(h);assert source_job(h,jid)==original
    with owned_tcp(root) as h:
        assert h.policy.store.read()['jobs']['once']==jid
        assert source_job(h,jid)==original
        assert admit(h)['jobId']==jid
        pump(h);assert source_job(h,jid)==original
        assert not h.policy.store.read()['commands']


def test_native_result_above_threshold_preserves_monitor_mapping(tmp_path):
    monitor_mapping(tmp_path,95)


def test_native_result_below_threshold_preserves_monitor_mapping(tmp_path):
    monitor_mapping(tmp_path,94)


@pytest.mark.parametrize('used',[94,95])
def test_monitor_known_real_tcp(tmp_path,monkeypatch,used):
    from packages.core import background_jobs
    created=[];original=background_jobs._create
    def capture(job,*args,**kwargs):
        created.append(job['jobId']);return original(job,*args,**kwargs)
    monkeypatch.setattr(background_jobs,'_create',capture)
    now=time.time();adapter=RecordingQuota(now,used)
    with owned_tcp(tmp_path/'owned',adapter,policy_clock=lambda:now) as h:
        automatic(h);job=admit(h,'monitor95');jid=job['jobId']
        assert adapter.queries==1
        # Frozen practical rereads before relinking; no Native admission receipt
        # suppresses the second read. Same original Job, one created record.
        assert admit(h,'monitor95')['jobId']==jid
        assert adapter.queries==2 and created==[jid]
        pump(h);result=source_job(h,jid)
        assert adapter.queries==3
        assert result['quotaResult']=={'status':'known','thresholdReached':used>=95}
        assert result['enabled']==(used<95)
        commands=h.policy.store.read()['commands']
        assert len(commands)==int(used>=95)
        if commands:
            command=next(iter(commands.values()))
            assert command['operation']=='wake_ma' and command['status']=='ready'
            before=source_job(h,jid);pump(h)
            assert source_job(h,jid)==before and adapter.queries==3
            assert h.policy.store.read()['commands']==commands


@pytest.mark.parametrize('change',['manual','epoch','disabled','account','lost-index-manual'])
def test_policy_gates_real_tcp(tmp_path,change):
    now=time.time();adapter=RecordingQuota(now,95)
    with owned_tcp(tmp_path/'owned',adapter,policy_clock=lambda:now) as h:
        automatic(h);job=admit(h,'monitor95');state=h.policy.store.read()
        if change=='lost-index-manual':
            h.policy.store.change(lambda s:s['jobs'].clear());state=h.policy.store.read()
        if change in ('manual','epoch','lost-index-manual'):
            response=h.client.put(URL,json={'mode':'automatic' if change=='epoch' else 'manual',
                'maSessionId':'owned-ma','expectedRevision':state['revision']})
            assert response.status_code==200,response.text
        elif change=='disabled':
            response=h.client.put(URL+'/disabled-accounts',json={'disabledAccountIds':['acct-a'],
                'expectedRevision':state['revision']})
            assert response.status_code==200,response.text
        else:
            original=adapter.query
            async def changed():
                value=await original();value['currentAccountId']='acct-b';value['accounts'][0]['id']='acct-b';return value
            adapter.query=changed
        pump(h);result=source_job(h,job['jobId'])
        assert result['status']=='cancelled' and not result['enabled']
        assert not h.policy.store.read()['commands']
        assert adapter.queries==(2 if change=='account' else 1)
        if change=='account':assert result['quotaResult']=={'status':'unknown','reason':'account_changed'}


def test_reference_loss_and_reset_admission_real_tcp(tmp_path):
    from packages.automation import quota_identity
    now=time.time();adapter=RecordingQuota(now,95)
    with owned_tcp(tmp_path/'owned',adapter,policy_clock=lambda:now) as h:
        automatic(h);inventory=asyncio.run(h.policy.inventory())
        target=quota_identity.worker(inventory['workers'][0],inventory['runtimeEpoch'])
        job=h.policy.ensure_job(h.policy.store.read(),'reset',now+10,None,target)
        h.policy.store.change(lambda s:s['jobs'].clear())
        assert h.policy.ensure_job(h.policy.store.read(),'reset',now+10,None,target)['jobId']==job['jobId']
        assert h.policy.store.read()['jobs']['reset']==job['jobId']
        pump(h);result=source_job(h,job['jobId'])
        assert result['status']=='completed' and result['quotaResult']['thresholdReached']
        assert adapter.queries==1 and len(h.policy.store.read()['commands'])==1


def test_agent_authority_revocation_real_tcp(tmp_path):
    from packages.jobs.final_contracts import ContractError
    now=time.time();adapter=RecordingQuota(now,95)
    with owned_tcp(tmp_path/'owned',adapter,policy_clock=lambda:now) as h:
        automatic(h)
        denied={'type':'agent','id':'agent','revision':0}
        with pytest.raises(ContractError,match='denied'):h.service.list('job',actor=denied,cursor=None,limit=10)
        grants=h.service.auth._default_permissions()
        for kind in ('job','eventCreator','trigger','action'):
            for capability in grants[kind]:grants[kind][capability]=True
        h.service.auth.change_permissions(grants,0)
        allowed={'type':'agent','id':'agent','revision':1}
        assert h.service.list('job',actor=allowed,cursor=None,limit=10)['items']==[]
        h.service.auth.change_permissions(h.service.auth._default_permissions(),1)
        with pytest.raises(ContractError,match='denied'):h.service.list('job',actor=allowed,cursor=None,limit=10)
        # CC uses the frozen authenticated policy API, not an extra canonical
        # actor/composition grant. Non-CC grants above remain revoked.
        job=admit(h);pump(h)
        assert source_job(h,job['jobId'])['status']=='completed'
        assert adapter.queries==1 and not h.policy.store.read()['commands']
        state=h.policy.store.read()
        response=h.client.put(URL,json={'mode':'manual','maSessionId':'owned-ma','expectedRevision':state['revision']})
        assert response.status_code==200
        assert source_job(h,job['jobId'])['status']=='cancelled'


def test_lost_admission_index_receipt_and_concurrent_duplicate_tcp(tmp_path,monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from packages.core import background_jobs
    now=time.time();adapter=RecordingQuota(now,94)
    with owned_tcp(tmp_path/'owned',adapter,policy_clock=lambda:now) as h:
        automatic(h);body={'kind':'once','expectedRevision':h.policy.store.read()['revision']}
        original=h.policy.store.change
        def lost(fn):
            before=h.policy.store.read();after=copy.deepcopy(before);fn(after)
            if after['jobs']!=before['jobs']:raise OSError('owned injected original policy index persistence failure')
            return original(fn)
        monkeypatch.setattr(h.policy.store,'change',lost)
        response=h.client.post(URL+'/query-jobs',json=body)
        assert response.status_code==503,response.text
        records=background_jobs.list_jobs(h.policy.root)
        assert len(records)==1 and records[0]['action']=={'api':'quota_query'}
        monkeypatch.setattr(h.policy.store,'change',original)
        with ThreadPoolExecutor(max_workers=4) as pool:
            results=list(pool.map(lambda _:h.client.post(URL+'/query-jobs',json=body),range(4)))
        assert any(r.status_code==200 for r in results)
        assert all(r.status_code in (200,409) for r in results),[r.text for r in results]
        for r in results:
            if r.status_code==200:assert r.json()['job']['jobId']==records[0]['jobId']
            else:assert r.json()['detail']=='Quota policy revision changed'
        assert len(background_jobs.list_jobs(h.policy.root))==1
        assert h.policy.store.read()['jobs']['once']==records[0]['jobId']
        pump(h);assert source_job(h,records[0]['jobId'])['status']=='completed'
        assert adapter.queries==1 and not h.policy.store.read()['commands']


def test_unbound_legacy_admission_still_fenced(tmp_path):
    from packages.automation.quota_policy import Runtime
    from packages.jobs.final_contracts import ContractError
    from packages.core import background_jobs
    with owned_tcp(tmp_path/'owned') as h:
        unbound=Runtime(tmp_path/'unbound',h.policy.root,RecordingQuota(time.time(),95))
        unbound.store.configure('automatic','owned-ma',0)
        with pytest.raises(ContractError,match='fence'):asyncio.run(unbound.create_monitor('monitor95',1))
        # Source performs read-only account/task sampling before registry write;
        # retaining main's old zero-query admission gate would violate0diff.
        assert unbound.adapter.queries==1 and unbound.adapter.inventories==1
        assert background_jobs.list_jobs(h.policy.root)==[]


def test_monitor_unknown_no_retry_cold_reopen_tcp(tmp_path):
    root=tmp_path/'owned';now=time.time();adapter=RecordingQuota(now,94)
    with owned_tcp(root,adapter,policy_clock=lambda:now) as h:
        automatic(h);job=admit(h,'monitor95');jid=job['jobId']
        async def unknown():adapter.queries+=1;return {'status':'unknown'}
        adapter.query=unknown
        pump(h);original=source_job(h,jid)
        assert original['status']=='scheduled' and original['enabled']
        assert original['quotaResult']=={'status':'unknown','thresholdReached':False}
        assert not h.policy.store.read()['commands']
    with owned_tcp(root,adapter,policy_clock=lambda:now) as h:
        assert source_job(h,jid)==original
        pump(h);result=source_job(h,jid)
        # Practical keeps read-only monitoring after unknown, including cold
        # reopen; no Wake or side-effect receipt is invented/replayed.
        assert result['quotaResult']==original['quotaResult']
        assert adapter.queries==3 and not h.policy.store.read()['commands']
        assert result['quotaPolicy']==original['quotaPolicy']


def test_manual_change_during_original_attempt_tcp(tmp_path):
    from concurrent.futures import ThreadPoolExecutor
    now=time.time();adapter=RecordingQuota(now,95);entered=threading.Event();release=threading.Event()
    with owned_tcp(tmp_path/'owned',adapter,policy_clock=lambda:now) as h:
        automatic(h);job=admit(h,'monitor95');original=adapter.query
        async def held():
            entered.set();assert await asyncio.to_thread(release.wait,8)
            return await original()
        adapter.query=held
        with ThreadPoolExecutor(max_workers=1) as pool:
            pending=pool.submit(pump,h)
            try:
                assert entered.wait(5)
                assert source_job(h,job['jobId'])['status']=='running'
                state=h.policy.store.read()
                response=h.client.put(URL,json={'mode':'manual','maSessionId':'owned-ma','expectedRevision':state['revision']})
                assert response.status_code==200,response.text
            finally:release.set()
            pending.result(timeout=10)
        assert source_job(h,job['jobId'])['status']=='cancelled'
        assert adapter.queries==2 and not h.policy.store.read()['commands']
        pump(h);assert adapter.queries==2


def test_unknown_production_process_restart_real_http(tmp_path,monkeypatch):
    # Same full actual two-PID/auth/CAS/cold/read-only/no-replay proof, now
    # through original practical registry and result semantics, not NativeQuota.
    from tests.test_quota_policy_http import test_quota_policy_owned_http_default_unavailable_is_unknown_real_http
    test_quota_policy_owned_http_default_unavailable_is_unknown_real_http(tmp_path,monkeypatch)


def test_readonly_binding_construction_disabled_and_custom(tmp_path,monkeypatch):
    from packages.automation import quota_host
    from packages.automation.quota_policy import Runtime,Unavailable
    from packages.cc_switch_bridge.provider import Bridge
    def forbidden(*args,**kwargs):raise AssertionError('construction/disabled host performed IO')
    monkeypatch.setattr(Bridge,'read_only',forbidden);monkeypatch.setattr(quota_host.ReadSource,'read',forbidden)
    monkeypatch.setattr(quota_host,'retained_process',forbidden)
    rt=Runtime(tmp_path/'policy',tmp_path/'jobs')
    adapter=quota_host.production(rt.store,SimpleNamespace(),tmp_path);adapter.runtime=rt
    assert isinstance(adapter,quota_host.HostAdapter) and adapter.runtime is rt and adapter.ports=={}
    assert not rt.store.path.exists() and rt.store.read()['host']=={'enabled':False,'sessionRoles':{}}
    for operation in (adapter.query,adapter.inventory):
        with pytest.raises(Unavailable,match='quota_host_disabled'):asyncio.run(operation())
    with pytest.raises(Unavailable,match='unbound'):asyncio.run(adapter.perform({'operation':'wake_ma'},'unused'))
    custom=RecordingQuota(time.time(),95)
    injected=Runtime(tmp_path/'injected',tmp_path/'injected-jobs',custom)
    assert injected.adapter is custom
    assert asyncio.run(injected.query())['status']=='known'


def test_readonly_binding_rejects_mutation_ports(tmp_path,monkeypatch):
    from packages.automation import quota_host
    from packages.automation.quota_policy import Runtime,Unavailable
    rt=Runtime(tmp_path/'policy',tmp_path/'jobs');effects=[]
    with pytest.raises(ValueError,match='Unknown host operation'):
        quota_host.HostAdapter(rt.store,None,None,ports={'arbitrary-operation':lambda:None})
    # Frozen source permits trusted operation injection. It is still not an
    # HTTP/config effect authority; disabled/CAS guards must reject before use.
    host=quota_host.HostAdapter(rt.store,None,None,ports={'wake_ma':lambda *a:effects.append(a)})
    host.runtime=rt
    with pytest.raises(Unavailable,match='policy_cas_changed'):
        asyncio.run(host.perform({'id':'unused','operation':'wake_ma'},'unused'))
    assert effects==[] and host.runtime is rt


def test_service_readonly_host_admission_sample_once_reopen(tmp_path,monkeypatch):
    from packages.automation import quota_host
    counts={'constructed':0,'sample':0};root=tmp_path/'owned'
    class Source:
        def read_for_policy(self,disabled):
            counts['sample']+=1
            return {'observedAt':time.time(),'managed':{'status':'unknown'},'native':{'status':'unknown'},
                'provider':{'status':'unknown'},'binding':'unknown','reason':'owned-unavailable',
                'policySnapshot':{'status':'unknown'},'profileBindings':{}}
    def factory(store,worker,profile):
        assert Path(profile)==root;counts['constructed']+=1
        return quota_host.HostAdapter(store,Source(),None)
    monkeypatch.setattr(quota_host,'production',factory)
    with owned_tcp(root) as h:
        assert counts=={'constructed':1,'sample':0}
        assert h.policy.adapter.runtime is h.policy and not h.policy.adapter.ports
        assert asyncio.run(h.policy.query())['status']=='unknown' and counts['sample']==0
        state=h.policy.store.read()
        assert h.client.put(URL+'/host',json={'enabled':True,'sessionRoles':{},'expectedRevision':state['revision']}).status_code==200
        automatic(h);job=admit(h);pump(h);original=source_job(h,job['jobId'])
        assert original['quotaResult']=={'status':'unknown','thresholdReached':False}
        assert counts['sample']==1 and not h.policy.store.read()['commands']
        assert admit(h)['jobId']==job['jobId'] and counts['sample']==1
    with owned_tcp(root) as h:
        assert counts=={'constructed':2,'sample':1}
        assert source_job(h,job['jobId'])==original
        assert admit(h)['jobId']==job['jobId'] and counts['sample']==1
        state=h.policy.store.read()
        assert h.client.put(URL+'/host',json={'enabled':False,'sessionRoles':{},'expectedRevision':state['revision']}).status_code==200
        assert asyncio.run(h.policy.query())['status']=='unknown'
        assert counts['sample']==1 and not h.policy.store.read()['commands']


def test_owned_rebind_probe_rejects_listener_and_accepts_closed_connection():
    import errno
    reuse_address=os.name=='posix' and sys.platform!='cygwin'
    with socket.socket() as listener:
        if reuse_address:listener.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1)
        listener.bind(('127.0.0.1',0));listener.listen()
        port=listener.getsockname()[1]
        assert port not in (8767,8768)
        with pytest.raises(OSError) as caught:probe_owned_rebind(port)
        assert caught.value.errno in (errno.EADDRINUSE,errno.EACCES,10048,10013)
        with socket.create_connection(('127.0.0.1',port),timeout=3) as client:
            accepted,_=listener.accept()
            with accepted:
                # Server closes first: a real completed TCP connection, with
                # no sleep/retry, leaves the server TIME_WAIT path on POSIX.
                accepted.shutdown(socket.SHUT_WR)
                assert client.recv(1)==b''
                client.close()
                assert accepted.recv(1)==b''
    with socket.socket() as connection_probe:
        connection_probe.settimeout(.5)
        assert connection_probe.connect_ex(('127.0.0.1',port))!=0
    assert probe_owned_rebind(port)=={'bound':True,'reuseAddress':reuse_address,'reusePort':False}


def source_job(h,jid):
    from packages.core import background_jobs
    value=background_jobs.get(jid,h.policy.root)
    assert value['kind']=='scheduled-task' and value['action']=={'api':'quota_query'}
    assert h.service.creators.list()==[]
    assert h.client.get('/api/jobs').json()['items']==[]
    return value


def monitor_mapping(tmp_path,used):
    now=time.time();adapter=RecordingQuota(now,used)
    with owned_tcp(tmp_path/'owned',adapter,policy_clock=lambda:now) as h:
        automatic(h);job=admit(h,'monitor95');pump(h)
        result=source_job(h,job['jobId'])
        assert result['quotaResult']=={'status':'known','thresholdReached':used>=95}
        assert result['enabled']==(used<95)
        commands=h.policy.store.read()['commands']
        assert len(commands)==int(used>=95)
        if commands:assert next(iter(commands.values()))['operation']=='wake_ma'
