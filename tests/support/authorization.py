"""Explicit user principal for owned HTTP business-regression fixtures.

Raw httpx calls and explicitly supplied headers remain unchanged so auth-denial,
logout/expiry and forged-origin assertions still exercise the real boundary.
"""

def authenticate_user_requests(runtime):
    original=runtime.request
    cached={}
    def request(method,path,**kwargs):
        if path == '/api/automation/login':
            from packages.automation.auth import UserAuth
            from tests.support.auth_credentials import provision
            provision(UserAuth(runtime.data_root/'automation'))
            if 'headers' not in kwargs:
                kwargs['headers']={'Origin':runtime.base_url}
        if path not in {'/api/health', '/api/automation/login'} and 'headers' not in kwargs:
            kwargs['headers']=user_headers()
        return original(method,path,**kwargs)
    def user_headers():
        pid=runtime.process.pid if runtime.process else None
        if pid is None:
            raise RuntimeError('Owned test server is not running')
        if cached.get('pid')!=pid:
            from packages.automation.auth import UserAuth
            from tests.support.auth_credentials import provision
            password=provision(UserAuth(runtime.data_root/'automation'))
            token=original('POST','/api/automation/login',json={'key':password},
                           headers={'Origin':runtime.base_url})['token']
            cached.update(pid=pid,headers={'Authorization':'Bearer '+token})
        return dict(cached['headers'])
    runtime.request=request
    runtime.user_headers=user_headers
