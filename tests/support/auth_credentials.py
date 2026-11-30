"""Explicit fixture provisioning; never monkeypatch production authentication."""
import secrets
PASSWORD = 'Aa1!' + secrets.token_urlsafe(24)


def provision(auth):
    if not auth.path.exists():
        auth.initialize(PASSWORD)
    return PASSWORD


def authenticated_headers(app, root, monkeypatch):
    """Provision a real owned UserAuth for fixtures that omit app lifespan."""
    from types import SimpleNamespace
    from packages.automation.auth import UserAuth
    auth = UserAuth(root / 'automation')
    password = provision(auth)
    monkeypatch.setattr(app.state, 'automation', SimpleNamespace(auth=auth), raising=False)
    return {'Authorization': 'Bearer ' + auth.login(password)}


def authenticated_headers(app, root, monkeypatch):
    """Provision an isolated real user for explicit ASGI business tests."""
    from types import SimpleNamespace
    from packages.automation.auth import UserAuth
    auth = UserAuth(root / 'test-admin')
    token = auth.login(provision(auth))
    monkeypatch.setattr(app.state, 'automation', SimpleNamespace(auth=auth), raising=False)
    return {'Authorization': 'Bearer ' + token}
