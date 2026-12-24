"""One local ACP v1 connection, owned by one ordinary Pan stream Worker."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
from queue import Empty, Full, Queue
import subprocess
import sys
from threading import Thread
from time import monotonic
from uuid import uuid4

if not __package__:
    sys.path.insert(0, str(Path(__file__).resolve().parents[4]))

from packages.core.adapters.agy.adapter import MCP_ENV
from packages.core.platform.process import ProcessOwnerError, default_process_owner


FRAME_LIMIT = 4 * 1024 * 1024
TURN_OUTPUT_LIMIT = 8 * 1024 * 1024
SETUP_TIMEOUT = 15.0
TURN_TIMEOUT = 1800.0
CANCEL_TIMEOUT = 3.0
APPROVAL_TIMEOUT = 300.0


class TransportError(Exception):
    pass


class WorkerClosed(Exception):
    pass


class RpcError(Exception):
    def __init__(self, method: str, error: dict):
        code = error.get("code")
        self.code = code if type(code) is int else None
        message = error.get("message")
        message = message.lower() if isinstance(message, str) else ""
        if self.code == -32000 or "authentication required" in message:
            detail = "sign-in required. Run agy login in a terminal on the Pan host, then restart this Session."
        elif self.code == -32002:
            detail = "the saved session is unavailable in the official CLI."
        elif self.code == 429 or any(
            word in message for word in ("rate limit", "quota", "resource_exhausted", "too many requests")
        ):
            detail = "the official CLI reported a rate limit or exhausted quota. Check AGY before sending again."
        elif self.code == 403 or any(word in message for word in ("entitlement", "permission denied")):
            detail = "the official CLI denied access. Check your access in AGY."
        else:
            detail = "the official CLI rejected the request."
        suffix = f" (ACP code {self.code})" if self.code is not None else ""
        # Runtime error messages/data can carry account or request details.
        super().__init__(f"AGY {method}: {detail}{suffix}")


def emit(event: dict) -> None:
    sys.stdout.buffer.write(json.dumps(event, ensure_ascii=True).encode() + b"\n")
    sys.stdout.buffer.flush()


def read_frames(stream, source, inbox: Queue) -> None:
    try:
        while raw := stream.readline(FRAME_LIMIT + 1):
            if len(raw) > FRAME_LIMIT or not raw.endswith(b"\n"):
                break
            frame = json.loads(raw)
            if not isinstance(frame, dict):
                break
            inbox.put((source, frame))
    except (OSError, ValueError):
        pass
    finally:
        inbox.put((source, None))


class Connection:
    def __init__(self, command: list[str], inbox: Queue):
        self.inbox = inbox
        self.outbox: Queue = Queue(maxsize=32)
        self.owner = default_process_owner()
        self.child = self.owner.spawn(
            command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        )
        self.writer = Thread(target=self._write, daemon=True)
        self.writer.start()
        self.reader = Thread(target=read_frames, args=(self.child.popen.stdout, self, inbox), daemon=True)
        self.reader.start()

    def _write(self) -> None:
        stdin = self.child.popen.stdin
        try:
            with stdin:
                while (frame := self.outbox.get()) is not None:
                    stdin.write(frame)
                    stdin.flush()
        except (OSError, ValueError):
            self.inbox.put((self, None))

    def send(self, **frame) -> None:
        wire = json.dumps({"jsonrpc": "2.0", **frame}, ensure_ascii=True).encode() + b"\n"
        if len(wire) > FRAME_LIMIT:
            raise TransportError("AGY ACP frame exceeded the local transport size limit.")
        try:
            self.outbox.put_nowait(wire)
        except Full as exc:
            raise TransportError("AGY stopped reading from the local ACP connection.") from exc

    def close(self) -> None:
        try:
            try:
                self.outbox.put_nowait(None)
                self.writer.join(timeout=0.25)
                self.owner.wait(self.child, timeout=0.25)
            except Full:
                pass
            result = self.owner.kill_tree(self.child, timeout=2)
            if not result.confirmed or not self.owner.wait(self.child, timeout=1).exited:
                raise TransportError("AGY process cleanup could not be confirmed.")
        except ProcessOwnerError as exc:
            raise TransportError("AGY process cleanup could not be confirmed.") from exc
        finally:
            self.child.close()


class Turn:
    def __init__(self):
        self.prefix = uuid4().hex
        self.blocks: list[dict] = []
        self.tools: dict[str, dict] = {}
        self.text_bytes = 0

    def _block(self, role: str, **fields) -> dict:
        block = {"role": role, "item_id": f"{self.prefix}:{len(self.blocks)}", **fields}
        self.blocks.append(block)
        return block

    def _tool_event(self, block: dict, *, final: bool) -> None:
        # The standard assistant envelope already renders and replaces tool rows.
        emit({"type": "assistant", "item_id": block["item_id"], "final": final, "replace": True,
              "message": {"content": [{"type": "tool_use", "name": block["title"],
                                       "input": {"status": block["status"]}}]}})

    def update(self, update: dict) -> None:
        kind = update.get("sessionUpdate")
        if kind in ("tool_call", "tool_call_update"):
            tool_id = update.get("toolCallId")
            if not isinstance(tool_id, str):
                return
            block = self.tools.get(tool_id)
            if block is None:
                block = self._block("tool", title="AGY tool", status="pending")
                self.tools[tool_id] = block
            for field in ("title", "status"):
                if isinstance(update.get(field), str):
                    block[field] = update[field][:3000]
            self._tool_event(block, final=False)
            return
        if kind not in ("agent_message_chunk", "agent_thought_chunk"):
            return
        part = update.get("content")
        text = part.get("text") if isinstance(part, dict) and part.get("type") == "text" else None
        if not isinstance(text, str) or not text:
            return
        role = "assistant" if kind == "agent_message_chunk" else "thinking"
        self.text_bytes += len(text.encode("utf-8", errors="replace"))
        if self.text_bytes > TURN_OUTPUT_LIMIT:
            raise TransportError("AGY turn exceeded the local stream size limit. Partial output was kept.")
        block = self.blocks[-1] if self.blocks and self.blocks[-1]["role"] == role else None
        if block is None:
            block = self._block(role, chunks=[])
        block["chunks"].append(text)
        # Incremental frames are lossless. The final replacement gives Pan one
        # durable block rather than a history row per token.
        emit({"type": "assistant", "role": role, "content": text,
              "item_id": block["item_id"], "delta": True})

    def finish(self) -> str:
        answer = []
        for block in self.blocks:
            if block["role"] == "tool":
                self._tool_event(block, final=True)
                continue
            content = "".join(block["chunks"])
            emit({"type": "assistant", "role": block["role"], "content": content,
                  "item_id": block["item_id"], "final": True, "replace": True})
            if block["role"] == "assistant":
                answer.append(content)
        return "".join(answer)


class Bridge:
    def __init__(self, options, servers: list[dict]):
        self.command = options.command
        self.session_id = options.session_id
        self.servers = servers
        self.inbox: Queue = Queue(maxsize=128)
        self.connection: Connection | None = None
        self.request_seq = 0
        self.cancel_requested = False
        self.failure = ""
        self.permissions: dict[str, tuple[int | str, dict, float]] = {}
        self.permission_ids: set[int | str] = set()

    def _resolve_permission(self, token: str, decision: str) -> None:
        rpc_id, options, _ = self.permissions.pop(token)
        option = options.get(decision)
        outcome = {"outcome": "selected", "optionId": option} if option else {"outcome": "cancelled"}
        self.connection.send(id=rpc_id, result={"outcome": outcome})
        emit({"type": "approval.resolved", "request_id": token})

    def _permission(self, frame: dict, params: dict, turn: Turn | None) -> None:
        options = params.get("options")
        call = params.get("toolCall")
        # Only this prompt's options can be selected. Persistent permission
        # rules stay in the official CLI.
        choices = {}
        if isinstance(options, list):
            for kind, decision in (("allow_once", "accept"), ("reject_once", "decline")):
                eligible = [entry["optionId"] for entry in options if isinstance(entry, dict)
                            and entry.get("kind") == kind and isinstance(entry.get("optionId"), str)
                            and entry["optionId"]]
                if len(eligible) == 1 and sum(
                    isinstance(entry, dict) and entry.get("optionId") == eligible[0] for entry in options
                ) == 1:
                    choices[decision] = eligible[0]
        description = ""
        if isinstance(call, dict):
            title, raw_input = call.get("title"), call.get("rawInput")
            tool_id = call.get("toolCallId")
            previous = turn.tools.get(tool_id, {}) if turn and isinstance(tool_id, str) else {}
            if not isinstance(title, str) or not title.strip():
                title = previous.get("title", "")
            if title and title != "AGY tool":
                description = title
                if isinstance(call.get("locations"), list):
                    description += "\n" + json.dumps(call["locations"], ensure_ascii=False)
                if raw_input is not None:
                    description += "\n" + json.dumps(raw_input, ensure_ascii=False)
        rpc_id = frame["id"]
        if rpc_id in self.permission_ids:
            raise TransportError("AGY reused a permission request ID during the active turn.")
        self.permission_ids.add(rpc_id)
        if (turn is None or params.get("sessionId") != self.session_id or self.cancel_requested
                or not description or len(description) > 12000 or not choices.get("accept")
                or len(self.permissions) >= 16):
            self.connection.send(id=rpc_id, result={"outcome": {"outcome": "cancelled"}})
            return
        token = uuid4().hex
        self.permissions[token] = (rpc_id, choices, monotonic() + APPROVAL_TIMEOUT)
        emit({"type": "approval.request", "method": "agy/permission", "request_id": token,
              "params": {"reason": description, "availableDecisions": ["accept", "decline"]}})

    def _handle_server_call(self, frame: dict, turn: Turn | None) -> None:
        params = frame.get("params")
        if frame["method"] == "session/request_permission" and isinstance(params, dict):
            self._permission(frame, params, turn)
        else:
            self.connection.send(id=frame["id"], error={"code": -32601, "message": "Client method not supported"})

    def _rpc(self, method: str, params: dict, *, timeout=SETUP_TIMEOUT, turn: Turn | None = None) -> dict:
        self.request_seq += 1
        request_id = self.request_seq
        self.connection.send(id=request_id, method=method, params=params)
        deadline = monotonic() + timeout
        while True:
            now = monotonic()
            for token, (_, _, expires) in tuple(self.permissions.items()):
                if expires <= now:
                    self._resolve_permission(token, "cancel")
            if now >= deadline:
                if turn is not None:
                    raise TransportError("AGY did not confirm the prompt outcome before timeout. Restart this Session to reconnect.")
                raise TransportError(f"AGY timed out during {method}. Restart this Session to reconnect.")
            wake = min([deadline, *(p[2] for p in self.permissions.values())])
            try:
                source, frame = self.inbox.get(timeout=max(0, wake - now))
            except Empty:
                continue
            if source == "pan":
                if frame is None:
                    raise WorkerClosed
                if frame.get("type") == "interrupt" and not self.cancel_requested:
                    self.cancel_requested = True
                    if turn is not None:
                        for token in list(self.permissions):
                            self._resolve_permission(token, "cancel")
                        self.connection.send(method="session/cancel", params={"sessionId": self.session_id})
                        deadline = min(deadline, monotonic() + CANCEL_TIMEOUT)
                if frame.get("type") == "permission_response":
                    token = frame.get("request_id")
                    decision = frame.get("decision")
                    if isinstance(token, str) and token in self.permissions and decision in ("accept", "decline"):
                        self._resolve_permission(token, decision)
                if "text" in frame:
                    raise TransportError("Pan sent another AGY prompt before the active turn finished.")
                continue
            if source is not self.connection:
                continue
            if frame is None or frame.get("jsonrpc") != "2.0":
                raise TransportError("AGY ACP connection closed or received invalid data. Restart this Session to reconnect.")
            if isinstance(frame.get("method"), str):
                if type(frame.get("id")) in (str, int):
                    self._handle_server_call(frame, turn)
                elif frame["method"] == "session/update" and turn is not None:
                    params = frame.get("params")
                    if isinstance(params, dict) and params.get("sessionId") == self.session_id:
                        update = params.get("update")
                        if isinstance(update, dict):
                            turn.update(update)
                continue
            if type(frame.get("id")) is not int or frame["id"] != request_id:
                continue
            if isinstance(frame.get("error"), dict) and "result" not in frame:
                raise RpcError(method, frame["error"])
            if isinstance(frame.get("result"), dict) and "error" not in frame:
                return frame["result"]
            raise TransportError(f"Invalid AGY ACP response to {method}.")

    def _open(self) -> None:
        self.connection = Connection(self.command, self.inbox)
        init = self._rpc("initialize", {"protocolVersion": 1, "clientCapabilities": {},
                                        "clientInfo": {"name": "pan", "version": "1"}})
        if type(init.get("protocolVersion")) is not int or init["protocolVersion"] != 1:
            raise TransportError("AGY did not negotiate ACP v1.")
        capabilities = init.get("agentCapabilities") or {}
        if not isinstance(capabilities, dict):
            raise TransportError("AGY sent invalid ACP capabilities.")
        mcp_capabilities = capabilities.get("mcpCapabilities") or {}
        if (any(server.get("type") == "http" for server in self.servers)
                and (not isinstance(mcp_capabilities, dict) or mcp_capabilities.get("http") is not True)):
            raise TransportError("This AGY runtime does not advertise HTTP MCP support.")
        params = {"cwd": str(Path.cwd()), "mcpServers": self.servers}
        if self.session_id:
            params["sessionId"] = self.session_id
            session_capabilities = capabilities.get("sessionCapabilities")
            if isinstance(session_capabilities, dict) and isinstance(session_capabilities.get("resume"), dict):
                result = self._rpc("session/resume", params)
            elif capabilities.get("loadSession") is True:
                result = self._rpc("session/load", params)
            else:
                raise TransportError("This AGY runtime does not support reopening the saved ACP session.")
            if result.get("sessionId", self.session_id) != self.session_id:
                raise TransportError("AGY reopened a different session ID.")
        elif not self.cancel_requested:
            result = self._rpc("session/new", params)
            session_id = result.get("sessionId")
            if not isinstance(session_id, str) or not session_id.strip():
                raise TransportError("AGY did not return a valid session ID.")
            self.session_id = session_id
        if self.session_id:
            emit({"type": "system", "subtype": "init", "session_id": self.session_id})

    def _close(self) -> None:
        if self.connection is not None:
            connection, self.connection = self.connection, None
            connection.close()

    def _turn(self, text: str) -> None:
        turn = Turn()
        self.cancel_requested = False
        self.permission_ids.clear()
        error = self.failure
        reason = None
        if not error:
            prompting = False
            try:
                if self.connection is None:
                    self._open()
                if self.cancel_requested:
                    reason = "cancelled"
                    if not self.session_id:
                        self._close()
                else:
                    prompting = True
                    result = self._rpc("session/prompt", {"sessionId": self.session_id,
                                                        "prompt": [{"type": "text", "text": text}]},
                                       timeout=TURN_TIMEOUT, turn=turn)
                    reason = result.get("stopReason")
                    if reason not in ("end_turn", "cancelled", "max_tokens", "max_turn_requests", "refusal"):
                        raise TransportError("AGY returned an unrecognized prompt outcome. Restart this Session to reconnect.")
                    if self.cancel_requested and reason != "cancelled":
                        raise TransportError("AGY did not confirm cancellation. Restart this Session to reconnect.")
            except RpcError as exc:
                error = str(exc)
                if not prompting or self.cancel_requested or exc.code == -32002:
                    self.failure = error
            except (TransportError, OSError, ProcessOwnerError) as exc:
                error = str(exc) if isinstance(exc, TransportError) else "Unable to launch or supervise the official AGY CLI."
                if prompting:
                    error = f"{error} The prompt outcome is unconfirmed."
                self.failure = error
            if self.failure:
                self.permissions.clear()
                try:
                    self._close()
                except TransportError as exc:
                    error = self.failure = f"{error} {exc}"
            else:
                try:
                    for token in list(self.permissions):
                        self._resolve_permission(token, "cancel")
                except TransportError as exc:
                    error = self.failure = str(exc)
        answer = turn.finish()
        if reason in ("max_tokens", "max_turn_requests", "refusal"):
            error = {
                "max_tokens": "AGY reached the output token limit.",
                "max_turn_requests": "AGY reached the request limit for this turn.",
                "refusal": "AGY refused to continue the turn.",
            }[reason]
        emit({"type": "result", "is_error": bool(error), "cancelled": reason == "cancelled" and not error,
              "result": error or answer, "error_source": "agy_acp" if error else None})

    def run(self) -> None:
        Thread(target=read_frames, args=(sys.stdin.buffer, "pan", self.inbox), daemon=True).start()
        try:
            while True:
                source, frame = self.inbox.get()
                if source == "pan":
                    if frame is None:
                        break
                    if isinstance(frame.get("text"), str):
                        self._turn(frame["text"])
                elif source is self.connection:
                    if frame is None:
                        self.failure = "AGY ACP connection closed. Restart this Session to reconnect."
                        try:
                            self._close()
                        except TransportError as exc:
                            self.failure += f" {exc}"
                    elif isinstance(frame.get("method"), str) and type(frame.get("id")) in (int, str):
                        self._handle_server_call(frame, None)
        except WorkerClosed:
            pass
        finally:
            self._close()


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--session-id")
    parser.add_argument("command", nargs=argparse.REMAINDER)
    opts = parser.parse_args()
    if opts.command[:1] == ["--"]:
        opts.command.pop(0)
    servers = json.loads(os.environ.pop(MCP_ENV, "[]"))
    Bridge(opts, servers).run()


if __name__ == "__main__":
    main()
