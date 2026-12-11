"""Run the real watcher main with a strictly local synthetic provider bridge."""
import json
import sys
import time
from pathlib import Path
from packages.cc_switch_bridge import provider
from packages.cc_switch_bridge import rotation as codex_limit_rotate

class FakeBridge:
    def __init__(self, root):
        self.root = Path(root)
        self.root.mkdir(parents=True, exist_ok=True)
        self.settings = self
    def control(self):
        path = self.root / 'control.json'
        return json.loads(path.read_text()) if path.exists() else {}
    def now(self):
        return self.control().get('now', time.time())
    def gates(self, app):
        assert app == 'codex'
        return {}
    def read_only(self, operation, args, *, deadline=None):
        state = self.root / 'current.json'
        current = json.loads(state.read_text()) if state.exists() else 'synthetic-a'
        if operation == 'list':
            return {'currentProviderId':current, 'providers':[
                {'id':'synthetic-a','category':'official'}, {'id':'synthetic-b','category':'official'}]}
        assert operation == 'quota'
        return {'id':args['id'], 'app':'codex', 'quota':{'status':'ok', 'available':True,
            'queriedAt':int(self.now()*1000), 'tiers':[
                {'name':'five_hour','usedPercent':self.control().get('used', {}).get(args['id'], 100 if args['id']=='synthetic-a' else 20),'resetsAt':self.now()+200},
                {'name':'seven_day','usedPercent':20,'resetsAt':self.now()+400}]}}
    def invoke(self, operation, args):
        assert operation == 'auto_switch' and args['expectedCurrentId']=='synthetic-a'
        path = self.root / 'current.json'
        assert not path.exists() or json.loads(path.read_text()) == 'synthetic-a'
        path.write_text(json.dumps(args['id']))
        with (self.root / 'switches.jsonl').open('a', encoding='utf-8') as stream:
            stream.write(json.dumps({'from':'synthetic-a','to':args['id']})+'\n')
        return {'currentProviderId':args['id']}

# Only the independently launched test watcher receives a synthetic clock.
if '--bridge-data' in sys.argv:
    control = FakeBridge(sys.argv[sys.argv.index('--bridge-data') + 1])
    # The plugin function has both now and fallback_filters positional defaults.
    # Override only the synthetic clock; retain the source filter default too.
    codex_limit_rotate.inspect_quota.__defaults__ = (control.now, None)
    codex_limit_rotate.reconcile.__defaults__ = (control.now,)
    if control.control().get('loseWakeResponse'):
        original_request = codex_limit_rotate.PanScriptIPC.request
        def lose_wake_response(self, method, path, body=None):
            result = original_request(self, method, path, body)
            if method == 'POST' and path == '/api/sessions/wake':
                with (control.root / 'wake-requests.jsonl').open('a', encoding='utf-8') as stream:
                    stream.write(json.dumps({'operation':'wake'})+'\n')
                marker = control.root / 'wake-response-lost'
                if not marker.exists():
                    marker.touch()
                    raise codex_limit_rotate.Uncertain('owned synthetic response loss after real IPC')
            return result
        codex_limit_rotate.PanScriptIPC.request = lose_wake_response
provider.Bridge = FakeBridge
raise SystemExit(codex_limit_rotate.main())
