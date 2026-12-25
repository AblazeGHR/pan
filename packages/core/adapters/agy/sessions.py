"""Discover and replay native conversations through the official ACP interface."""

from contextlib import contextmanager, nullcontext
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory
from time import monotonic
from types import SimpleNamespace

from .adapter import acp_help_error
from .wrapper import Bridge, SETUP_TIMEOUT, TURN_OUTPUT_LIMIT, TransportError


class NativeSessionError(ValueError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def valid_session_id(value):
    return isinstance(value, str) and 0 < len(value) <= 1024 and value.isprintable() and bool(value.strip())


def _display_text(value, limit):
    return "".join(char for char in value[:limit] if char.isprintable()) if isinstance(value, str) else ""


class NativeClient(Bridge):
    """One short-lived connection. No prompt, tools or client-side capabilities."""

    def __init__(self, command):
        super().__init__(SimpleNamespace(command=[*command, "acp"], session_id=None), [])
        self.deadline = monotonic() + 25
        self.replaying = False
        self.rows = []
        self.update_count = 0
        self.fragments = None
        self.output_bytes = 0
        self.omitted_blocks = 0
        self.retirement_confirmed = False

    def _close(self):
        super()._close()
        self.retirement_confirmed = True

    def _rpc(self, method, params, **kwargs):
        timeout = min(SETUP_TIMEOUT, self.deadline - monotonic())
        if timeout <= 0:
            raise NativeSessionError("agy_timeout", "AGY native session discovery or import timed out.")
        return super()._rpc(method, params, timeout=timeout, **kwargs)

    def _update(self, frame, turn=None):
        if not self.replaying:
            return
        self.update_count += 1
        if self.update_count > 100_000:
            raise NativeSessionError("agy_history_too_large", "AGY history exceeds Pan's import limit.")
        params = frame.get("params")
        if not isinstance(params, dict) or params.get("sessionId") != self.session_id:
            raise TransportError("AGY replayed history for an unexpected session ID.")
        update = params.get("update")
        if not isinstance(update, dict):
            raise TransportError("AGY sent a malformed history update.")
        kind = update.get("sessionUpdate")
        role = {"user_message_chunk": "user", "agent_message_chunk": "assistant",
                "agent_thought_chunk": "thinking"}.get(kind) if isinstance(kind, str) else None
        if role:
            content = update.get("content")
            if not isinstance(content, dict):
                raise TransportError("AGY sent a malformed history content block.")
            if content.get("type") != "text":
                self.omitted_blocks += 1
                self.fragments = None
                return
            text = content.get("text")
            if not isinstance(text, str):
                raise TransportError("AGY sent a malformed history text block.")
            message_id = update.get("messageId")
            self._append(role, text, message_id if valid_session_id(message_id) else None)
        elif kind == "tool_call":
            self.fragments = None
            title = update.get("title")
            if isinstance(title, str) and title.strip():
                self._append("tool", title)
            self.fragments = None

    def _append(self, role, text, message_id=None):
        self.output_bytes += len(text.encode("utf-8", errors="surrogatepass"))
        if self.output_bytes > TURN_OUTPUT_LIMIT or len(self.rows) >= 20_000:
            raise NativeSessionError("agy_history_too_large", "AGY history exceeds Pan's import limit.")
        if not text:
            return
        if self.fragments is None or self.rows[-1][:2] != (role, message_id):
            self.fragments = []
            self.rows.append((role, message_id, self.fragments))
        self.fragments.append(text.encode("utf-8", errors="replace").decode("utf-8"))

    def list_sessions(self, cwd=None):
        if not self._advertises("list"):
            raise NativeSessionError("agy_list_unsupported", "This AGY CLI does not advertise ACP session listing.")
        sessions = {}
        cursors = set()
        params = {"cwd": cwd} if cwd else {}
        while True:
            result = self._rpc("session/list", params)
            rows = result.get("sessions")
            if not isinstance(rows, list):
                raise TransportError("AGY returned an invalid native session list.")
            for row in rows:
                if (not isinstance(row, dict) or not valid_session_id(row.get("sessionId"))
                        or not isinstance(row.get("cwd"), str) or not Path(row["cwd"]).is_absolute()
                        or len(row["cwd"]) > 32_767 or not isinstance(row.get("additionalDirectories", []), list)):
                    raise TransportError("AGY returned an invalid native session entry.")
                sid = row["sessionId"]
                extra_roots = bool(row.get("additionalDirectories"))
                previous = sessions.get(sid)
                if previous and (Path(previous["cwd"]) != Path(row["cwd"])
                                 or previous["hasAdditionalDirectories"] != extra_roots):
                    raise NativeSessionError("agy_source_changed", "AGY listed conflicting working directories for a session. Refresh the list.")
                sessions[sid] = {"sessionId": sid, "cwd": row["cwd"], "hasAdditionalDirectories": extra_roots,
                                 "title": _display_text(row.get("title"), 512), "updatedAt": _display_text(row.get("updatedAt"), 64)}
            cursor = result.get("nextCursor")
            if len(sessions) > 10_000:
                raise NativeSessionError("agy_list_too_large", "AGY returned too many sessions. Filter by working directory.")
            if cursor is None:
                return sessions
            if not isinstance(cursor, str) or len(cursor) > 16_384 or cursor in cursors or len(cursors) >= 100:
                raise TransportError("AGY returned invalid or excessive native session pagination. Filter by working directory.")
            cursors.add(cursor)
            params["cursor"] = cursor

    def load_history(self, session_id, cwd):
        self.session_id = session_id
        self.replaying = True
        try:
            result = self._rpc("session/load", {"sessionId": session_id, "cwd": cwd, "mcpServers": []})
        finally:
            self.replaying = False
        if result.get("sessionId", session_id) != session_id:
            raise TransportError("AGY loaded a different session ID.")
        if self._advertises("close"):
            self._rpc("session/close", {"sessionId": session_id})
        history = [{"role": role, "content": "".join(parts),
                    **({"nativeItemId": item_id} if item_id is not None else {})}
                   for role, item_id, parts in self.rows]
        if not any(row["role"] in {"user", "assistant"} and row["content"].strip() for row in history):
            raise NativeSessionError("agy_empty_history", "AGY did not replay any importable conversation text. No Pan Session was created.")
        return history, self.omitted_blocks


@contextmanager
def native_client(command, *, workdir=None):
    binary = shutil.which(command[0]) if command else None
    if not binary:
        raise NativeSessionError("agy_cli_missing", "Install the official Antigravity CLI on the Pan host to import AGY sessions.")
    if error := acp_help_error(command):
        raise NativeSessionError("agy_acp_unavailable", error)
    with (nullcontext(workdir) if workdir is not None else TemporaryDirectory(prefix="pan-agy-native-")) as cwd:
        client = NativeClient([str(Path(binary).resolve()), *command[1:]])
        try:
            client._connect(cwd=cwd, client_capabilities={})
            yield client
        finally:
            client._close()
