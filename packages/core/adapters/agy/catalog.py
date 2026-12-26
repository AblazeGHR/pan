"""Host-runtime AGY configuration directory, separate from execution Sessions."""

from hashlib import sha256
import json
from pathlib import Path
import re
from tempfile import gettempdir
from threading import Lock
from time import monotonic

from ... import session
from ...data_retention import _atomic_json, cross_process_file_lock
from ...platform.process import ProcessOwnerError

from .config_options import BYPASS_LABEL, BYPASS_MODE, config_options, find_option
from .sessions import native_client, valid_session_id
from .wrapper import RpcError, TransportError


def is_catalog_workspace(value):
    path = Path(value)
    return (path.parent == Path(gettempdir()).resolve()
            and re.fullmatch(r"pan-agy-catalog-[0-9a-f]{64}", path.name) is not None)


class Catalog:
    TTL = 60

    def __init__(self):
        self._lock = Lock()
        self._version = object()
        self._cache = None

    def invalidate(self):
        # Configuration reload runs on the service loop, and cannot wait for
        # the subprocess holding the discovery lock.
        self._version = object()

    def peek(self, scope):
        # The metadata tool only projects a successful, fresh snapshot.
        cache = self._cache
        if cache is not None and scope is not None:
            version, recorded_scope, expires, data = cache
            if version is self._version and scope == recorded_scope and monotonic() < expires:
                return data
        return None

    def peek_host(self, environment):
        cache = self._cache
        if cache is not None and cache[1][4:] == environment:
            return self.peek(cache[1])
        return None

    def read(self, command, scope):
        with self._lock:
            version = self._version
            if cached := self.peek(scope):
                return cached
            self._cache = None
            data_root = session.SESSION_DIR.parent.resolve()
            # The CLI profile's location scopes the local conversation. A CLI
            # binary replacement invalidates options without forgetting its ID.
            key = sha256(json.dumps([str(data_root), *scope[4:]], ensure_ascii=True).encode()).hexdigest()
            state = data_root / "agy-catalog" / f"{key}.json"
            workspace = Path(gettempdir()).resolve() / f"pan-agy-catalog-{key}"
            try:
                if state.parent.resolve() != state.parent:
                    raise TransportError("Invalid AGY catalog ownership directory.")
                with cross_process_file_lock(state.with_suffix(".lock")):
                    workspace.mkdir(exist_ok=True)
                    if workspace.resolve() != workspace or any(workspace.iterdir()):
                        raise TransportError("AGY catalog workspace is no longer empty and independent.")
                    data = self._discover(command, str(workspace), state)
            except RpcError as exc:
                return {"catalogError": str(exc).replace("restart this Session", "refresh options"),
                        "supportedSettings": []}
            except (ValueError, TransportError) as exc:
                return {"catalogError": str(exc), "supportedSettings": []}
            except (OSError, ProcessOwnerError):
                return {"catalogError": "Could not start or retire the official AGY catalog process."}
            if version is not self._version:
                return {"catalogError": "AGY configuration changed during discovery. Refresh options."}
            self._cache = (version, scope, monotonic() + self.TTL, data)
            return data

    def _discover(self, command, cwd, state_path):
        sid = None
        try:
            if state_path.is_symlink():
                raise TransportError("Invalid AGY catalog ownership record.")
            state = json.loads(state_path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            pass
        else:
            if not isinstance(state, dict) or state.get("workspace") != cwd:
                raise TransportError("AGY catalog workspace changed. Automatic setup is blocked.")
            sid = state.get("sessionId")
            if not valid_session_id(sid) or state.get("phase") != "retired":
                raise TransportError("AGY catalog setup or retirement is unconfirmed. Automatic setup is blocked.")

        tracked = False
        refused = False
        client = None

        def record(phase):
            _atomic_json(state_path, {"phase": phase, "sessionId": sid, "workspace": cwd})

        try:
            with native_client(command, workdir=cwd) as client:
                auth = client.capabilities.get("auth")
                if isinstance(auth, dict) and isinstance(auth.get("status"), dict):
                    if client._rpc("auth/status", {}).get("state") == "unauthenticated":
                        raise TransportError("AGY sign-in required. Run agy login on the Pan host and refresh options.")
                if client._advertises("options"):
                    options = config_options(client._rpc("session/options", {"cwd": cwd}).get("configOptions"))
                    model = find_option(options, "model")
                    if not model or len(model["options"]) < 2:
                        return self._project(options, {})
                record("active" if sid else "creating")
                tracked = True
                params = {"cwd": cwd, "mcpServers": []}
                if sid:
                    params["sessionId"] = sid
                    method = ("session/resume" if client._advertises("resume") else
                              "session/load" if client.capabilities.get("loadSession") is True else None)
                    if not method:
                        raise TransportError("This AGY CLI cannot reopen its configuration catalog.")
                else:
                    method = "session/new"
                try:
                    response = client._rpc(method, params)
                except RpcError as exc:
                    if method == "session/new" and exc.code in (-32000, -32602, -32601, 401, 403, 429):
                        # Explicit provider rejection, before a conversation was confirmed.
                        refused = True
                    raise
                returned = response.get("sessionId", sid)
                if not valid_session_id(returned) or (sid and returned != sid):
                    raise TransportError("AGY did not confirm the catalog Session identity.")
                sid = returned
                record("active")
                try:
                    data = self._read_choices(client, sid, response)
                finally:
                    if client._advertises("close"):
                        client._rpc("session/close", {"sessionId": sid})
            return data
        finally:
            # A failed protocol close is distinct from failure to prove the
            # process tree exited. Neither case causes another session/new.
            if tracked and client is not None and client.retirement_confirmed:
                if sid:
                    record("retired")
                elif refused:
                    state_path.unlink()

    def _read_choices(self, client, sid, response):
        options = config_options(response.get("configOptions"))
        model = find_option(options, "model")
        efforts = {}
        initial = model["currentValue"] if model else None
        for choice in model["options"] if model else ():
            value = choice["value"]
            if value == initial:
                current = options
            else:
                reply = client._rpc("session/set_config_option", {
                    "sessionId": sid, "configId": "model", "value": value,
                })
                current = config_options(reply.get("configOptions"))
                if (find_option(current, "model") or {}).get("currentValue") != value:
                    # It remains advertised; do not copy another model's efforts.
                    efforts[value] = []
                    continue
            effort = find_option(current, "thought_level")
            efforts[value] = [item["value"] for item in effort["options"]] if effort else []
        if initial and len(model["options"]) > 1:
            restored = client._rpc("session/set_config_option", {
                "sessionId": sid, "configId": "model", "value": initial,
            })
            if (find_option(config_options(restored.get("configOptions")), "model") or {}).get("currentValue") != initial:
                raise TransportError("AGY did not confirm restoration of the catalog model.")
        return self._project(options, efforts)

    @staticmethod
    def _project(options, efforts):
        model = find_option(options, "model")
        mode = find_option(options, "mode")
        effort = find_option(options, "thought_level")
        models = model["options"] if model else []
        if model and effort and not efforts:
            efforts[model["currentValue"]] = [item["value"] for item in effort["options"]]
        levels = list(dict.fromkeys(value for values in efforts.values() for value in values))
        modes = [{"value": item["value"], "label": item["name"]} for item in mode["options"]] if mode else []
        if modes and not any(item["value"] == BYPASS_MODE for item in modes):
            modes.append({"value": BYPASS_MODE, "label": BYPASS_LABEL})
        return {
            "models": [item["value"] for item in models],
            "modelLabels": {item["value"]: item["name"] for item in models},
            "defaultModel": model["currentValue"] if model else "",
            "modelEfforts": efforts,
            "effortValues": levels,
            "permissionModes": modes,
            "defaultPermissionMode": mode["currentValue"] if mode else "",
            "supportedSettings": [key for key, values in (
                ("model", models), ("effort", levels), ("permissionMode", modes),
            ) if values],
        }
