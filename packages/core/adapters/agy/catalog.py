"""Host-runtime AGY configuration directory, separate from execution Sessions."""

from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Lock
from time import monotonic
from ...platform.process import ProcessOwnerError

from .config_options import config_options, find_option
from .sessions import native_client, valid_session_id
from .wrapper import RpcError, TransportError


class Catalog:
    TTL = 60

    def __init__(self):
        self._lock = Lock()
        self._scope = None
        self._data = None
        self._expires = 0.0
        self._directory = None
        self._session_id = None
        self._unknown_creation = False

    def invalidate(self):
        with self._lock:
            self._expires = 0.0
            self._data = None

    def peek(self, scope):
        # The metadata tool only projects a successful, fresh snapshot.
        return self._data if scope is not None and scope == self._scope and monotonic() < self._expires else None

    def read(self, command, scope):
        with self._lock:
            if scope != self._scope:
                self._scope = scope
                self._data = None
                self._session_id = None
                self._unknown_creation = False
            if cached := self.peek(scope):
                return cached
            if self._directory is None:
                self._directory = TemporaryDirectory(prefix="pan-agy-catalog-")
            try:
                data = self._discover(command, str(Path(self._directory.name).resolve()))
            except RpcError as exc:
                if exc.code == -32002:
                    # An explicit later refresh may establish a new catalog.
                    # Never translate this failed reopen into a new session in-place.
                    self._session_id = None
                self._data = None
                return {"catalogError": str(exc), "supportedSettings": []}
            except (ValueError, TransportError) as exc:
                self._data = None
                return {"catalogError": str(exc), "supportedSettings": []}
            except (OSError, ProcessOwnerError):
                self._data = None
                return {"catalogError": "Could not start or retire the official AGY catalog process."}
            self._data = data
            self._expires = monotonic() + self.TTL
            return data

    def _discover(self, command, cwd):
        with native_client(command, workdir=cwd) as client:
            if client._advertises("options"):
                options = config_options(client._rpc("session/options", {"cwd": cwd}).get("configOptions"))
                model = find_option(options, "model")
                if not model or len(model["options"]) < 2:
                    return self._project(options, {})
            if self._unknown_creation:
                raise TransportError("AGY did not confirm catalog setup. Check the official CLI before refreshing.")
            params = {"cwd": cwd, "mcpServers": []}
            if self._session_id:
                params["sessionId"] = self._session_id
                method = ("session/resume" if client._advertises("resume") else
                          "session/load" if client.capabilities.get("loadSession") is True else None)
                if not method:
                    raise TransportError("This AGY CLI cannot reopen its configuration catalog.")
            else:
                method = "session/new"
                self._unknown_creation = True
            try:
                response = client._rpc(method, params)
            except RpcError:
                self._unknown_creation = False
                raise
            sid = response.get("sessionId", self._session_id)
            if not valid_session_id(sid) or (self._session_id and sid != self._session_id):
                raise TransportError("AGY did not confirm the catalog Session identity.")
            self._session_id = sid
            self._unknown_creation = False
            try:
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
                            # It remains an advertised model. Only this model's
                            # effort metadata is unknown; never copy another model's.
                            efforts[value] = []
                            continue
                    effort = find_option(current, "thought_level")
                    efforts[value] = [item["value"] for item in effort["options"]] if effort else []
                if initial and len(model["options"]) > 1:
                    client._rpc("session/set_config_option", {
                        "sessionId": sid, "configId": "model", "value": initial,
                    })
                return self._project(options, efforts)
            finally:
                if client._advertises("close"):
                    client._rpc("session/close", {"sessionId": sid})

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
        return {
            "models": [item["value"] for item in models],
            "modelLabels": {item["value"]: item["name"] for item in models},
            "defaultModel": model["currentValue"] if model else "",
            "modelEfforts": efforts,
            "effortValues": levels,
            "permissionModes": modes,
            "supportedSettings": [key for key, values in (
                ("model", models), ("effort", levels), ("permissionMode", modes),
            ) if values],
        }
