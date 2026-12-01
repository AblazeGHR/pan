"""Script-only contract against existing Pan methods; synthetic facts only."""
import copy
import json
import pytest
from scripts import codex_limit_rotate as rotate
from tests.test_codex_limit_rotate_script import issue, detail, RecoveryBridge

class ExistingAPI:
    def __init__(self):
        self.event=issue();self.details=detail(self.event);self.workers={};self.calls=[];self.posts=[]
        self.fail_send=False;self.fail_restart=False;self.seq=11
    def events(self,cursor):
        return {'events':[{'seq':self.seq,'event':self.event}] if cursor<self.seq else [],'nextAfter':max(cursor,self.seq)}
    def session(self,sid):
        self.calls.append(('session',sid));assert sid=='s1'
        return copy.deepcopy(self.details)
    def inventory(self):return copy.deepcopy(self.workers)
    def restart_state(self,sid):return None
    def restart(self,sid):
        self.calls.append(('restart',sid))
        raise rotate.Uncertain('synthetic restart response loss')
    def enqueue_continuation(self,sid,key,expected_incident=None):
        self.posts.append((sid,key,expected_incident))
        if self.fail_send:raise rotate.Uncertain('synthetic send response loss')
        return {'status':'queued','sessionId':sid,'queueItemId':'original-q'}

def begin(tmp_path):
    api=ExistingAPI();ledger=rotate.Ledger(tmp_path/'ledger.json',True);ledger.data['cursor']=10
    return api,ledger,RecoveryBridge(10,10)

@pytest.mark.parametrize('online,revision,paused',[(False,7,False),(False,14,True),(True,14,False)])
def test_original_event_admits_session_without_runtime_gate(tmp_path,online,revision,paused):
    api,ledger,bridge=begin(tmp_path)
    api.details.update(historyRevision=revision,queuePaused=paused,workerId=None,workerStatus=None)
    if online:api.workers={'s1':{'workerId':'replacement','generation':99,'status':'running'}}
    rotate.observe(api,ledger)
    assert len(ledger.data['batches'])==1
    rotate.inspect_quota(ledger,bridge,now=lambda:1000);rotate.reconcile(api,bridge,ledger,now=lambda:1000)
    assert len(api.posts)==1
    assert ledger.data['batches'][0]['targets'][0]['continuation']['queueItemId']=='original-q'
    assert all(sid=='s1' for op,sid in api.calls if op=='session')
    rotate.reconcile(api,bridge,rotate.Ledger(ledger.path,True),now=lambda:1000)
    assert len(api.posts)==1


def test_unknown_original_send_is_not_replayed_or_settled(tmp_path):
    api,ledger,bridge=begin(tmp_path)
    api.workers={'s1':{'workerId':'w1','generation':1,'status':'idle'}}
    api.fail_send=True
    api.restart=lambda sid:{'delayedRestart':{'sessionId':sid,'workerId':'w1','generation':1,
        'revision':1,'action':'restart','status':'pending'}}
    rotate.observe(api,ledger);rotate.inspect_quota(ledger,bridge,now=lambda:1000)
    rotate.reconcile(api,bridge,ledger,now=lambda:1000)
    original=copy.deepcopy(ledger.data['batches'][0]['targets'][0]['continuation'])
    assert original['status']=='unknown' and len(api.posts)==1
    assert ledger.data['batches'][0]['status']!='settled'
    api.fail_send=False
    restored=rotate.Ledger(ledger.path,True);rotate.reconcile(api,bridge,restored,now=lambda:1000)
    assert restored.data['batches'][0]['targets'][0]['continuation']==original
    assert len(api.posts)==1 and restored.data['batches'][0]['status']!='settled'


def test_missing_projection_never_becomes_superseded(tmp_path):
    api,ledger,bridge=begin(tmp_path)
    api.workers={'s1':{'workerId':'w1','generation':1,'status':'idle'}}
    rotate.observe(api,ledger);rotate.inspect_quota(ledger,bridge,now=lambda:1000)
    last=api.details.pop('lastResult')
    rotate.reconcile(api,bridge,ledger,now=lambda:1000)
    assert not api.posts and ledger.data['batches'][0]['status']!='settled'
    api.details['lastResult']=last
    rotate.reconcile(api,bridge,ledger,now=lambda:1000)
    assert len(api.posts)==1


def test_registration_precedes_cursor_then_recovers_without_rescan(tmp_path):
    api,ledger,bridge=begin(tmp_path)
    original=api.session
    api.session=lambda sid:(_ for _ in ()).throw(rotate.Uncertain('synthetic target read down'))
    with pytest.raises(rotate.Uncertain):rotate.observe(api,ledger)
    restored=rotate.Ledger(ledger.path,True)
    assert restored.data['cursor']==11 and api.event['id'] in restored.data['pending']
    api.session=original
    rotate.observe(api,restored)
    assert not restored.data['pending'] and len(restored.data['batches'])==1


def test_different_illegal_is_retained_without_recovery_authority(tmp_path):
    api,ledger,bridge=begin(tmp_path)
    api.details.update(illegalOffline=True,currentIncident={'id':'other-incident'})
    rotate.observe(api,ledger);rotate.inspect_quota(ledger,bridge,now=lambda:1000)
    rotate.reconcile(api,bridge,ledger,now=lambda:1000)
    assert not api.posts and ledger.data['batches'][0]['status']=='restarting'
    assert ledger.data['batches'][0]['targets'][0].get('continuation') is None
    assert api.details['currentIncident']=={'id':'other-incident'}


def test_unknown_write_preserves_original_fact_after_explicit_new_terminal(tmp_path):
    api,ledger,bridge=begin(tmp_path);api.fail_send=True
    rotate.observe(api,ledger);rotate.inspect_quota(ledger,bridge,now=lambda:1000)
    rotate.reconcile(api,bridge,ledger,now=lambda:1000)
    original=copy.deepcopy(ledger.data['batches'][0]['targets'][0]['continuation'])
    api.details['lastResult'].update(status='done',terminalKey='successor-terminal')
    restored=rotate.Ledger(ledger.path,True);rotate.reconcile(api,bridge,restored,now=lambda:1000)
    assert restored.data['batches'][0]['status']=='settled'
    target=restored.data['batches'][0]['targets'][0]
    assert target['resolution']=='superseded' and target['continuation']==original
    assert len(api.posts)==1 and original['status']=='unknown'


def test_unconfirmed_inventory_is_coordination_only(tmp_path):
    api,ledger,bridge=begin(tmp_path)
    api.inventory=lambda:(_ for _ in ()).throw(rotate.Uncertain('synthetic inventory down'))
    rotate.observe(api,ledger)
    assert ledger.data['batches'][0]['inventoryPending']
    rotate.inspect_quota(ledger,bridge,now=lambda:1000);rotate.reconcile(api,bridge,ledger,now=lambda:1000)
    assert len(api.posts)==1 and ledger.data['batches'][0]['targets'][0]['continuation']['queueItemId']=='original-q'


def test_two_targets_wait_offline_and_keep_distinct_stable_ids(tmp_path):
    api,ledger,_=begin(tmp_path)
    second=issue('second');second['payload']['correlation']['sessionId']='s2';second['system']['sessionId']='s2'
    d2=detail(second);d2['id']='s2';details={'s1':api.details,'s2':d2}
    api.events=lambda cursor:{'events':[{'seq':11,'event':api.event},{'seq':12,'event':second}] if cursor==10 else [],'nextAfter':12}
    api.session=lambda sid:copy.deepcopy(details[sid])
    bridge=RecoveryBridge(100,100)
    rotate.observe(api,ledger);rotate.inspect_quota(ledger,bridge,now=lambda:1000)
    assert len(ledger.data['batches'][0]['targets'])==2
    rotate.reconcile(api,bridge,ledger,now=lambda:1000)
    assert not api.posts and ledger.data['batches'][0]['quotaDecision']['until']==1500
    bridge.at=1499;bridge.usage['b']=20
    rotate.inspect_quota(ledger,bridge,now=lambda:1499);rotate.reconcile(api,bridge,ledger,now=lambda:1499)
    assert not api.posts
    bridge.at=1500;restored=rotate.Ledger(ledger.path,True)
    rotate.inspect_quota(restored,bridge,now=lambda:1500);rotate.reconcile(api,bridge,restored,now=lambda:1500)
    assert [sid for sid,key,incident in api.posts]==['s1','s2']
    assert len({key for sid,key,incident in api.posts})==2


def test_cutover_cursor_is_new_ledger_only_and_does_not_skip_downtime_event(tmp_path,monkeypatch,capsys):
    from packages.cc_switch_bridge import provider
    import time
    api=ExistingAPI();bridge=RecoveryBridge(10,10);bridge.at=time.time()
    monkeypatch.setattr(rotate,'Pan',lambda base,bearer=None:api)
    monkeypatch.setattr(provider,'Bridge',lambda path:bridge)
    path=tmp_path/'new-ledger.json'
    command=['--api','http://owned.invalid','--bridge-data',str(tmp_path/'synthetic'),
             '--ledger',str(path),'--start-after','10','--execute']
    assert rotate.main(command)==0
    state=json.loads(path.read_text())
    assert state['cursor']==11 and state['seen'][api.event['id']]['outcome']=='matched'
    assert len(api.posts)==1
    before=path.read_bytes()
    assert rotate.main(command)==1 and path.read_bytes()==before
    assert len(api.posts)==1


@pytest.mark.parametrize('revision',[None,True,0,999])
def test_revision_projection_does_not_change_matched_terminal(tmp_path,revision):
    api,ledger,bridge=begin(tmp_path)
    api.details['historyRevision']=revision
    api.details['lastResult'].update(workerId=None,generation=None,executionSeq=None,taskId=None,taskSeq=None)
    rotate.observe(api,ledger);rotate.inspect_quota(ledger,bridge,now=lambda:1000)
    rotate.reconcile(api,bridge,ledger,now=lambda:1000)
    assert len(api.posts)==1 and ledger.data['batches'][0]['status']=='settled'


class ReviewBridge(RecoveryBridge):
    def __init__(self, mode='normal', current_used=100):
        super().__init__(current_used,20)
        self.usage['c']=100
        self.mode=mode;self.attempts=0;self.fail_lists=0;self.quota_reads=[]
    def read_only(self,op,args,**kwargs):
        if op=='list':
            if self.fail_lists:
                self.fail_lists-=1
                raise rotate.Uncertain('synthetic account list unavailable')
            return {'currentProviderId':self.current,'providers':[{'id':pid,'category':'official'} for pid in self.usage]}
        self.quota_reads.append((args['id'],self.at))
        return super().read_only(op,args,**kwargs)
    def invoke(self,op,args):
        self.attempts+=1
        if self.mode=='lost-before':raise rotate.Uncertain('unknown original command before effect')
        result=super().invoke(op,args)
        if self.mode=='lost-after':raise rotate.Uncertain('unknown original command after effect')
        return result

def make_unknown_switch(tmp_path,mode):
    api,ledger,_=begin(tmp_path);bridge=ReviewBridge(mode)
    rotate.observe(api,ledger);rotate.inspect_quota(ledger,bridge,now=lambda:bridge.at)
    rotate.reconcile(api,bridge,ledger,now=lambda:bridge.at)
    assert bridge.attempts==1 and not api.posts
    assert ledger.data['batches'][0]['switch']['status']=='unknown'
    return api,ledger,bridge


def test_unknown_switch_readback_and_fresh_current_quota_resume_without_resend(tmp_path):
    api,ledger,bridge=make_unknown_switch(tmp_path,'lost-after')
    original=copy.deepcopy(ledger.data['batches'][0]['switch'])
    restored=rotate.Ledger(ledger.path,True);bridge.at=1001
    decision=rotate.inspect_quota(restored,bridge,now=lambda:bridge.at)
    assert decision['decision']=='current'
    rotate.reconcile(api,bridge,restored,now=lambda:bridge.at)
    assert len(api.posts)==1 and bridge.attempts==1
    assert restored.data['batches'][0]['switch']==original
    assert restored.data['batches'][0]['provider']=='b'
    assert ('b',1001) in bridge.quota_reads
    assert restored.data['batches'][0]['status']=='settled'


def test_unusable_current_never_resends_unknown_switch_then_manual_other_account_recovers(tmp_path):
    api,ledger,bridge=make_unknown_switch(tmp_path,'lost-before')
    original=copy.deepcopy(ledger.data['batches'][0]['switch'])
    restored=rotate.Ledger(ledger.path,True)
    for stamp in (1001,1002):
        bridge.at=stamp;decision=rotate.inspect_quota(restored,bridge,now=lambda:bridge.at)
        assert decision['decision']=='switch'  # Alternative exists; it is not retried.
        rotate.reconcile(api,bridge,restored,now=lambda:bridge.at)
        assert not api.posts and bridge.attempts==1
    bridge.current='c';bridge.usage['c']=10;bridge.at=1003
    assert rotate.inspect_quota(restored,bridge,now=lambda:bridge.at)['decision']=='current'
    rotate.reconcile(api,bridge,restored,now=lambda:bridge.at)
    assert len(api.posts)==1 and bridge.attempts==1
    assert restored.data['batches'][0]['switch']==original
    assert restored.data['batches'][0]['provider']=='c'


@pytest.mark.parametrize('failure',['list-failure','different-current'])
def test_restarting_account_review_preserves_queued_target_and_advances_only_unsent(tmp_path,failure):
    api,ledger,_=begin(tmp_path);bridge=ReviewBridge(current_used=10)
    rotate.observe(api,ledger)
    batch=ledger.data['batches'][0]
    original=copy.deepcopy(batch['targets'][0]);original['continuation']={'status':'queued','clientMessageId':'original-accepted','queueItemId':'original-q'}
    second=copy.deepcopy(batch['targets'][0]);second['targetSessionId']='s2';second['trigger']['correlation']['sessionId']='s2'
    second['trigger']['issueId']='second'
    d2=detail(issue('second'));d2['id']='s2';d2['lastResult']['reportDiagnostic']['runtimeIssue']['correlation']['sessionId']='s2'
    details={'s1':api.details,'s2':d2};api.session=lambda sid:copy.deepcopy(details[sid])
    batch.update(status='restarting',provider='a',switch={'status':'not_required','provider':'a'},targets=[original,second]);ledger.save()
    if failure=='list-failure':bridge.fail_lists=1
    else:bridge.current='c';bridge.usage['c']=10
    rotate.reconcile(api,bridge,ledger,now=lambda:bridge.at)
    assert not api.posts
    restored=rotate.Ledger(ledger.path,True);bridge.at=1001
    assert rotate.inspect_quota(restored,bridge,now=lambda:bridge.at)['decision']=='current'
    rotate.reconcile(api,bridge,restored,now=lambda:bridge.at)
    assert [sid for sid,key,incident in api.posts]==['s2']
    assert restored.data['batches'][0]['targets'][0]==original and bridge.attempts==0


def test_interrupted_switching_is_rechecked_without_reissuing_command(tmp_path):
    api,ledger,_=begin(tmp_path);bridge=ReviewBridge();bridge.current='b'
    rotate.observe(api,ledger)
    batch=ledger.data['batches'][0];batch.update(status='switching',switch={'from':'a','to':'b','status':'dispatching'})
    ledger.save();rotate.reconcile(api,bridge,ledger,now=lambda:bridge.at)
    assert batch['switch']['status']=='unknown' and not api.posts
    bridge.at=1001;restored=rotate.Ledger(ledger.path,True)
    assert rotate.inspect_quota(restored,bridge,now=lambda:bridge.at)['decision']=='current'
    rotate.reconcile(api,bridge,restored,now=lambda:bridge.at)
    assert len(api.posts)==1 and bridge.attempts==0
    assert restored.data['batches'][0]['switch']=={'from':'a','to':'b','status':'unknown'}


@pytest.mark.parametrize('status',['unknown','settled'])
def test_legacy_unknown_and_old_settled_are_not_reopened_by_new_review(tmp_path,status):
    api,ledger,bridge=begin(tmp_path);rotate.observe(api,ledger)
    ledger.data['batches'][0]['status']=status
    before=copy.deepcopy(ledger.data)
    assert rotate.inspect_quota(ledger,bridge,now=lambda:1000)['decision']=='none'
    rotate.reconcile(api,bridge,ledger,now=lambda:1000)
    assert ledger.data==before and not api.posts and not bridge.switches


def test_recheck_read_failure_stays_pollable_then_uses_new_fresh_quota(tmp_path):
    api,ledger,bridge=make_unknown_switch(tmp_path,'lost-after')
    bridge.fail_lists=1;bridge.at=1001
    restored=rotate.Ledger(ledger.path,True)
    assert rotate.inspect_quota(restored,bridge,now=lambda:bridge.at)['decision']=='unknown'
    assert restored.data['batches'][0]['status']=='quota_recheck'
    rotate.reconcile(api,bridge,restored,now=lambda:bridge.at)
    assert not api.posts and bridge.attempts==1
    bridge.at=1002
    assert rotate.inspect_quota(restored,bridge,now=lambda:bridge.at)['decision']=='current'
    rotate.reconcile(api,bridge,restored,now=lambda:bridge.at)
    assert len(api.posts)==1 and bridge.attempts==1 and ('b',1002) in bridge.quota_reads


def test_review_waits_until_reset_plus_grace_then_accepts_manual_current(tmp_path):
    api,ledger,bridge=make_unknown_switch(tmp_path,'lost-before')
    bridge.usage={'a':100,'b':100,'c':100}
    rotate.inspect_quota(ledger,bridge,now=lambda:1000)
    assert ledger.data['batches'][0]['status']=='waiting_reset'
    assert ledger.data['batches'][0]['quotaDecision']['until']==1500
    bridge.current='c';bridge.usage['c']=10;bridge.at=1499
    assert rotate.inspect_quota(ledger,bridge,now=lambda:1499)['decision']=='wait'
    rotate.reconcile(api,bridge,ledger,now=lambda:1499)
    assert not api.posts and bridge.attempts==1
    bridge.at=1500
    assert rotate.inspect_quota(ledger,bridge,now=lambda:1500)['decision']=='current'
    rotate.reconcile(api,bridge,ledger,now=lambda:1500)
    assert len(api.posts)==1 and bridge.attempts==1


def test_account_recheck_does_not_replay_unknown_send(tmp_path):
    api,ledger,_=begin(tmp_path);bridge=ReviewBridge(current_used=10);api.fail_send=True
    rotate.observe(api,ledger);rotate.inspect_quota(ledger,bridge,now=lambda:1000)
    rotate.reconcile(api,bridge,ledger,now=lambda:1000)
    original=copy.deepcopy(ledger.data['batches'][0]['targets'][0]['continuation'])
    assert original['status']=='unknown' and len(api.posts)==1
    bridge.current='c';bridge.usage['c']=10;api.fail_send=False
    rotate.reconcile(api,bridge,ledger,now=lambda:1000)
    bridge.at=1001;rotate.inspect_quota(ledger,bridge,now=lambda:1001)
    rotate.reconcile(api,bridge,ledger,now=lambda:1001)
    assert len(api.posts)==1 and bridge.attempts==0
    assert ledger.data['batches'][0]['targets'][0]['continuation']==original
    assert ledger.data['batches'][0]['status']!='settled'


def test_new_batch_does_not_repeat_another_batches_unconfirmed_global_switch(tmp_path):
    api,ledger,bridge=make_unknown_switch(tmp_path,'lost-before')
    second=copy.deepcopy(ledger.data['batches'][0])
    second.update(status='observed_only',switch={})
    second.pop('quotaReviewRequired',None)
    second['targets'][0]['trigger']['issueId']='another-pending-event'
    # It represents independent unsent work; neither target may cause another
    # switch until a new current-account quota observation is usable.
    ledger.data['batches'].append(second)
    rotate.inspect_quota(ledger,bridge,now=lambda:1000)
    rotate.reconcile(api,bridge,ledger,now=lambda:1000)
    assert bridge.attempts==1 and not api.posts
    assert all(b['status']=='quota_recheck' for b in ledger.data['batches'])
