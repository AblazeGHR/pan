"""One local ACP v1 connection, owned by one ordinary Pan stream Worker."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
from queue import Empty, Full, Queue
import subprocess
import sys
from threading import Event, Thread
from time import monotonic
from uuid import uuid4

if not __package__:
    sys.path.insert(0, str(Path(__file__).resolve().parents[4]))

from packages.core.adapters.agy.adapter import MCP_ENV
from packages.core.adapters.agy.config_options import BYPASS_MODE, config_options, find_option
from packages.core.adapters.agy.elicitation import choice_form, valid_response
from packages.core.adapters.agy.prompt_content import AttachmentError, PROMPT_FRAME_LIMIT, prompt_content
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


class ConfigNotApplied(Exception):
    pass


class RpcError(Exception):
    def __init__(self, method: str, error: dict):
        code = error.get("code")
        self.code = code if type(code) is int else None
        message = error.get("message")
        message = message.lower() if isinstance(message, str) else ""
        if self.code == -32000 or "authentication required" in message:
            detail = "sign-in required. Run agy login in a terminal on the Pan host, then restart this Session."
        elif self.code == -32800:
            detail = "the official CLI confirmed cancellation."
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


def read_frames(stream, source, inbox: Queue, stopped: Event | None = None) -> None:
    def deliver(frame):
        if stopped is None:
            inbox.put((source, frame))
            return True
        while not stopped.is_set():
            try:
                inbox.put((source, frame), timeout=0.1)
                return True
            except Full:
                continue
        return False

    try:
        while raw := stream.readline(FRAME_LIMIT + 1):
            if len(raw) > FRAME_LIMIT or not raw.endswith(b"\n"):
                break
            frame = json.loads(raw)
            if not isinstance(frame, dict):
                break
            if not deliver(frame):
                break
    except (OSError, ValueError):
        pass
    finally:
        deliver(None)


class Connection:
    def __init__(self, command: list[str], inbox: Queue, *, cwd=None):
        self.inbox = inbox
        self.outbox: Queue = Queue(maxsize=32)
        self.owner = default_process_owner()
        self.child = self.owner.spawn(
            command, cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        )
        self.stopped = Event()
        self.writer = Thread(target=self._write, daemon=True)
        self.writer.start()
        self.reader = Thread(target=read_frames, args=(self.child.popen.stdout, self, inbox, self.stopped), daemon=True)
        self.reader.start()

    def _write(self) -> None:
        stdin = self.child.popen.stdin
        try:
            with stdin:
                while (frame := self.outbox.get()) is not None:
                    stdin.write(frame)
                    stdin.flush()
        except (OSError, ValueError):
            while not self.stopped.is_set():
                try:
                    self.inbox.put((self, None), timeout=0.1)
                    break
                except Full:
                    continue

    def send(self, **frame) -> None:
        wire = json.dumps({"jsonrpc": "2.0", **frame}, ensure_ascii=True).encode() + b"\n"
        limit = PROMPT_FRAME_LIMIT if frame.get("method") == "session/prompt" else FRAME_LIMIT
        if len(wire) > limit:
            raise TransportError("AGY ACP frame exceeded the local transport size limit.")
        try:
            self.outbox.put_nowait(wire)
        except Full as exc:
            raise TransportError("AGY stopped reading from the local ACP connection.") from exc

    def close(self) -> None:
        self.stopped.set()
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
            self.reader.join(timeout=0.25)
            self.child.close()


class Turn:
    def __init__(self):
        self.prefix = uuid4().hex
        self.blocks: list[dict] = []
        self.tools: dict[str, dict] = {}
        self.text_bytes = 0
        self.sealed = False

    def _block(self, role: str, **fields) -> dict:
        block = {"role": role, "item_id": f"{self.prefix}:{len(self.blocks)}", "finalized": False, **fields}
        self.blocks.append(block)
        return block

    def _tool_event(self, block: dict, *, final: bool) -> None:
        # The standard assistant envelope already renders and replaces tool rows.
        emit({"type": "assistant", "item_id": block["item_id"], "final": final, "replace": True,
              "message": {"content": [{"type": "tool_use", "name": block["title"],
                                       "input": {"status": block["status"]}}]}})

    def seal(self) -> None:
        self.sealed = True
        for block in self.blocks:
            if block["role"] in ("assistant", "thinking") and not block.get("finalized"):
                emit({"type": "assistant", "role": block["role"], "content": "".join(block["chunks"]),
                      "item_id": block["item_id"], "final": True, "replace": True})
                block["finalized"] = True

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
        block = (
            self.blocks[-1]
            if not self.sealed and self.blocks and self.blocks[-1]["role"] == role
            and not self.blocks[-1].get("finalized")
            else None
        )
        if block is None:
            block = self._block(role, chunks=[])
            self.sealed = False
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
            if not block.get("finalized"):
                emit({"type": "assistant", "role": block["role"], "content": content,
                      "item_id": block["item_id"], "final": True, "replace": True})
                block["finalized"] = True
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
        self.elicitations: dict[str, tuple[int | str, dict, float]] = {}
        self.server_request_ids: set[int | str] = set()
        self.active = False
        self.capabilities = {}
        self.config_connection = ""
        self.config_revision = 0
        self.config_phase = "unopened"
        self.config_options = []
        self.setup_update = None
        self.config_request = None
        self.config_cancelled = False
        self.cleanup_unconfirmed = False
        self.initial_config = getattr(options, "config_options", {})
        self.bypass_permissions = "--dangerously-skip-permissions" in self.command

    @staticmethod
    def _emit_steer_receipt(request_id, ok: bool, outcome: str, error: str = "") -> None:
        if isinstance(request_id, str) and request_id:
            emit({"type": "pan.steer_receipt", "requestId": request_id,
                  "ok": ok, "outcome": outcome, "error": error})

    def _publish_config(self, phase: str, options: list[dict], error="") -> None:
        self.config_revision += 1
        self.config_phase, self.config_options = phase, options
        emit({"type": "agy.config", "session_id": self.session_id, "status": phase,
              "connectionId": self.config_connection, "revision": self.config_revision,
              "options": options, "error": error, "canFork": self._can_fork() and phase == "ready",
              "bypassPermissions": self.bypass_permissions})

    def _update(self, frame: dict, turn: Turn | None = None) -> None:
        params = frame.get("params")
        if not self.session_id or not isinstance(params, dict) or params.get("sessionId") != self.session_id:
            return
        update = params.get("update")
        if not isinstance(update, dict):
            return
        if update.get("sessionUpdate") == "config_option_update":
            if not self.active:
                self.setup_update = update
                return
            try:
                self._publish_config("ready", config_options(update.get("configOptions")))
            except ValueError:
                self._publish_config("error", [], "AGY sent invalid Session settings.")
        elif update.get("sessionUpdate") == "usage_update" and self.active:
            used, size = update.get("used"), update.get("size")
            if type(used) is int and type(size) is int and 0 <= used < 2**53 and 0 < size < 2**53:
                emit({"type": "agy.usage", "session_id": self.session_id, "used": used, "size": size})
        elif turn is not None:
            turn.update(update)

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
        if rpc_id in self.server_request_ids:
            raise TransportError("AGY reused a permission request ID during the active turn.")
        self.server_request_ids.add(rpc_id)
        if (turn is None or params.get("sessionId") != self.session_id or self.cancel_requested
                or not description or len(description) > 12000 or not choices.get("accept")
                or len(self.permissions) >= 16):
            self.connection.send(id=rpc_id, result={"outcome": {"outcome": "cancelled"}})
            return
        token = uuid4().hex
        self.permissions[token] = (rpc_id, choices, monotonic() + APPROVAL_TIMEOUT)
        emit({"type": "approval.request", "method": "agy/permission", "request_id": token,
              "params": {"reason": description, "availableDecisions": ["accept", "decline"]}})

    def _elicitation(self, rpc_id: int | str, params: dict, turn: Turn | None) -> None:
        if params.get("mode") != "form":
            self.connection.send(id=rpc_id, error={"code": -32602, "message": "Pan supports AGY choice forms only"})
            return
        if rpc_id in self.server_request_ids:
            raise TransportError("AGY reused a request ID during the active turn.")
        self.server_request_ids.add(rpc_id)
        schema, message = choice_form(params.get("requestedSchema")), params.get("message")
        if (turn is None or params.get("sessionId") != self.session_id or self.cancel_requested
                or schema is None or not isinstance(message, str) or not 0 < len(message.strip()) <= 4000
                or len(self.elicitations) >= 8):
            self.connection.send(id=rpc_id, result={"action": "cancel"})
            return
        token = uuid4().hex
        self.elicitations[token] = (rpc_id, schema, monotonic() + APPROVAL_TIMEOUT)
        emit({"type": "agy.elicitation", "method": "elicitation/create", "request_id": token,
              "params": {"mode": "form", "message": message, "requestedSchema": schema}})

    def _resolve_elicitation(self, token: str, action: str, content=None) -> None:
        rpc_id, schema, _ = self.elicitations[token]
        if not valid_response(schema, action, content):
            return
        response = {"action": action}
        if action == "accept":
            response["content"] = content
        self.connection.send(id=rpc_id, result=response)
        self.elicitations.pop(token)
        emit({"type": "agy.elicitation_resolved", "request_id": token})

    def _cancel_interactions(self) -> None:
        for token in list(self.permissions):
            self._resolve_permission(token, "cancel")
        for token in list(self.elicitations):
            self._resolve_elicitation(token, "cancel")

    def _handle_server_call(self, frame: dict, turn: Turn | None) -> None:
        params = frame.get("params")
        if frame["method"] == "session/request_permission" and isinstance(params, dict):
            self._permission(frame, params, turn)
        elif frame["method"] == "elicitation/create" and isinstance(params, dict):
            self._elicitation(frame["id"], params, turn)
        else:
            self.connection.send(id=frame["id"], error={"code": -32601, "message": "Client method not supported"})

    def _rpc(self, method: str, params: dict, *, timeout=SETUP_TIMEOUT, turn: Turn | None = None) -> dict:
        self.request_seq += 1
        request_id = self.request_seq
        self.connection.send(id=request_id, method=method, params=params)
        active_prompts: dict[int, str | None] = {request_id: None}
        last_result: dict | None = None
        deadline = monotonic() + timeout
        try:
            while True:
                now = monotonic()
                for token, (_, _, expires) in tuple(self.permissions.items()):
                    if expires <= now:
                        self._resolve_permission(token, "cancel")
                for token, (_, _, expires) in tuple(self.elicitations.items()):
                    if expires <= now:
                        self._resolve_elicitation(token, "cancel")
                if now >= deadline:
                    if turn is not None:
                        raise TransportError("AGY did not confirm the prompt outcome before timeout. Restart this Session to reconnect.")
                    raise TransportError(f"AGY timed out during {method}. Restart this Session to reconnect.")
                wake = min([deadline, *(p[2] for p in self.permissions.values()),
                            *(request[2] for request in self.elicitations.values())])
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
                            self._cancel_interactions()
                            self.connection.send(method="session/cancel", params={"sessionId": self.session_id})
                            deadline = min(deadline, monotonic() + CANCEL_TIMEOUT)
                    if (frame.get("type") == "agy.settings_cancel" and self.config_request is not None
                            and frame.get("requestId") == self.config_request and not self.config_cancelled):
                        self.connection.send(method="$/cancel_request", params={"requestId": request_id})
                        self.config_cancelled = True
                        deadline = min(deadline, monotonic() + CANCEL_TIMEOUT)
                    if frame.get("type") == "permission_response":
                        token = frame.get("request_id")
                        decision = frame.get("decision")
                        if isinstance(token, str) and token in self.permissions and decision in ("accept", "decline"):
                            self._resolve_permission(token, decision)
                    if frame.get("type") == "elicitation_response":
                        token = frame.get("request_id")
                        if isinstance(token, str) and token in self.elicitations:
                            self._resolve_elicitation(token, frame.get("action"), frame.get("content"))
                    if frame.get("type") == "agy.settings":
                        emit({"type": "agy.config_receipt", "requestId": frame.get("requestId"),
                              "outcome": "rejected", "error": "AGY is busy."})
                    if frame.get("type") == "steer":
                        pan_req_id = frame.get("requestId")
                        text = frame.get("text")
                        if turn is None or not self.active or self.failure:
                            self._emit_steer_receipt(pan_req_id, False, "rejected", "AGY is not running an active turn.")
                        elif self.cancel_requested:
                            self._emit_steer_receipt(pan_req_id, False, "rejected", "AGY turn is being cancelled.")
                        elif self.permissions or self.elicitations:
                            self._emit_steer_receipt(
                                pan_req_id, False, "rejected",
                                "AGY is waiting for a permission or question answer; resolve it before steering.",
                            )
                        elif not isinstance(text, str) or not text.strip():
                            self._emit_steer_receipt(pan_req_id, False, "rejected", "Steer text is required.")
                        elif any(value is not None for value in active_prompts.values()):
                            self._emit_steer_receipt(
                                pan_req_id, False, "rejected", "Previous AGY Steer is still awaiting confirmation.",
                            )
                        else:
                            turn.seal()
                            self.request_seq += 1
                            steer_rpc_id = self.request_seq
                            self.connection.send(
                                id=steer_rpc_id,
                                method="session/prompt",
                                params={"sessionId": self.session_id, "prompt": [{"type": "text", "text": text.strip()}]},
                            )
                            active_prompts[steer_rpc_id] = pan_req_id
                        continue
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
                    elif frame["method"] == "session/update":
                        self._update(frame, turn)
                    continue
                frame_id = frame.get("id")
                if type(frame_id) is not int or frame_id not in active_prompts:
                    continue
                pan_req_id = active_prompts.pop(frame_id)
                if pan_req_id is not None:
                    if isinstance(frame.get("error"), dict) and "result" not in frame:
                        self._emit_steer_receipt(
                            pan_req_id, False, "rejected", str(RpcError("session/prompt", frame["error"])),
                        )
                    elif isinstance(frame.get("result"), dict) and "error" not in frame:
                        last_result = frame["result"]
                        self._emit_steer_receipt(pan_req_id, True, "accepted")
                    else:
                        self._emit_steer_receipt(
                            pan_req_id, False, "unknown", "Invalid AGY ACP response to steer prompt.",
                        )
                        raise TransportError("Invalid AGY ACP response to steer prompt.")
                else:
                    if isinstance(frame.get("error"), dict) and "result" not in frame:
                        raise RpcError(method, frame["error"])
                    if isinstance(frame.get("result"), dict) and "error" not in frame:
                        last_result = frame["result"]
                    else:
                        raise TransportError(f"Invalid AGY ACP response to {method}.")
                if not active_prompts:
                    return last_result
        except BaseException as exc:
            detail = str(exc) or "AGY turn ended before steer was confirmed."
            for pan_req_id in list(active_prompts.values()):
                if pan_req_id is not None:
                    self._emit_steer_receipt(pan_req_id, False, "unknown", detail)
            raise

    def _connect(self, *, cwd=None, client_capabilities=None) -> None:
        self.connection = Connection(self.command, self.inbox, cwd=cwd)
        self.config_connection = uuid4().hex
        if client_capabilities is None:
            client_capabilities = {"elicitation": {"form": {}}}
        init = self._rpc("initialize", {"protocolVersion": 1, "clientCapabilities": client_capabilities,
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
        self.capabilities = capabilities

    def _advertises(self, name: str) -> bool:
        capabilities = self.capabilities.get("sessionCapabilities")
        return isinstance(capabilities, dict) and isinstance(capabilities.get(name), dict)

    def _can_fork(self) -> bool:
        return self.active and self._advertises("fork") and self._advertises("close")

    def _check_setup_cancelled(self) -> None:
        if self.config_cancelled:
            raise RpcError("Session settings", {"code": -32800})

    def _open(self, initial: dict | None = None) -> None:
        if self.connection is None:
            self._connect()
        self._check_setup_cancelled()
        self.setup_update = None
        params = {"cwd": str(Path.cwd()), "mcpServers": self.servers}
        chosen_id = initial["configId"] if initial is not None else None
        if initial is not None and self._advertises("options"):
            params["configOptions"] = [initial]
            saved_model = self.initial_config.get("model")
            preview_model = find_option(self.config_options, "model") or {}
            if chosen_id == "thought_level" and saved_model and saved_model != preview_model.get("currentValue"):
                # Applying a different saved model afterwards can reset the selected effort.
                params["configOptions"].insert(0, {"configId": "model", "value": saved_model})
        if self.session_id:
            params["sessionId"] = self.session_id
            if self._advertises("resume"):
                result = self._rpc("session/resume", params)
            elif self.capabilities.get("loadSession") is True:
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
        else:
            return
        self.active = True
        emit({"type": "system", "subtype": "init", "session_id": self.session_id})
        raw = result.get("configOptions", (self.setup_update or {}).get("configOptions", []))
        try:
            options = config_options(raw)
        except ValueError:
            self._publish_config("error", [], "AGY returned invalid Session settings.")
            if self.initial_config or initial is not None:
                raise TransportError("AGY could not validate the saved settings. No prompt was sent.")
            return
        if initial is not None and (find_option(options, chosen_id) or {}).get("currentValue") != initial["value"]:
            raise ConfigNotApplied("AGY did not apply the requested value during Session setup.")
        restored = {}
        for key, value in self.initial_config.items():
            if key == "mode" and value == BYPASS_MODE:
                continue
            if key == chosen_id:
                continue
            option = find_option(options, key)
            if not option or value not in {choice["value"] for choice in option["options"]}:
                if chosen_id == "model" and key == "thought_level":
                    # The model receipt defines which saved effort is still available.
                    continue
                raise TransportError(f"Saved AGY {key} is unavailable. Update Session settings before sending.")
            restored[key] = value
            if option["currentValue"] != value:
                updated = self._rpc("session/set_config_option", {
                    "sessionId": self.session_id, "configId": key, "value": value,
                })
                try:
                    options = config_options(updated.get("configOptions"))
                except ValueError as exc:
                    raise TransportError("AGY returned an invalid settings receipt. No prompt was sent.") from exc
        if any((find_option(options, key) or {}).get("currentValue") != value for key, value in restored.items()):
            raise TransportError("AGY did not confirm the saved settings. No prompt was sent.")
        if initial is not None and (find_option(options, chosen_id) or {}).get("currentValue") != initial["value"]:
            raise ConfigNotApplied("AGY did not retain the requested value after applying the other settings.")
        self._publish_config("ready", options)

    def _close(self) -> None:
        self.active = False
        self.capabilities = {}
        if self.connection is not None:
            connection, self.connection = self.connection, None
            try:
                connection.close()
            except TransportError:
                self.cleanup_unconfirmed = True
                raise

    def _fail_connection(self, error: str) -> None:
        self.failure = error
        self.permissions.clear()
        self.elicitations.clear()
        try:
            self._close()
        except TransportError as exc:
            self.failure += f" {exc}"
        self._publish_config("error", [], self.failure)

    def _prepare_config(self) -> None:
        if self.cleanup_unconfirmed:
            raise TransportError(self.failure)
        if self.active and self.config_phase == "ready":
            return
        if self.active:
            self._close()
        self.failure = ""
        if self.connection is None:
            self._connect()
        self._check_setup_cancelled()
        if self._advertises("options"):
            if self.config_phase == "preview":
                return
            params = {"cwd": str(Path.cwd())}
            if self.session_id:
                if not (self._advertises("resume") or self.capabilities.get("loadSession") is True):
                    raise TransportError("This AGY runtime does not support reopening the saved ACP session.")
                params["sessionId"] = self.session_id
            result = self._rpc("session/options", params)
            self._publish_config("preview", config_options(result.get("configOptions")))
        else:
            self._open()
            if self.config_phase != "ready":
                raise TransportError("AGY returned invalid Session settings.")

    def _set_config(self, request: dict) -> tuple[str, str]:
        if (request.get("connectionId") != self.config_connection
                or request.get("revision") != self.config_revision
                or self.config_phase not in ("ready", "preview")):
            return "rejected", "AGY settings changed. Choose again from the current options."
        key, value = request.get("configId"), request.get("value")
        option = find_option(self.config_options, key)
        if not option or not any(choice["value"] == value for choice in option["options"]):
            return "rejected", "That value is unavailable for this AGY Session."
        params = {"configId": key, "value": value}
        if self.active:
            result = self._rpc("session/set_config_option", {"sessionId": self.session_id, **params})
            self._publish_config("ready", config_options(result.get("configOptions")))
        else:
            self._open(initial=params)
            if self.config_phase != "ready":
                raise TransportError("AGY returned invalid Session settings.")
        current = find_option(self.config_options, key)
        if current is None or current["currentValue"] != value:
            return "rejected", "AGY did not apply the requested value. Showing the values it returned."
        self.initial_config[key] = value
        if key == "model" and "thought_level" in self.initial_config:
            effort = find_option(self.config_options, "thought_level")
            if not effort or effort["currentValue"] != self.initial_config["thought_level"]:
                self.initial_config.pop("thought_level")
        return "confirmed", ""

    def _fork_session(self, request: dict) -> str:
        if (not self._can_fork() or request.get("sessionId") != self.session_id
                or request.get("connectionId") != self.config_connection
                or request.get("revision") != self.config_revision):
            raise RpcError("session/fork", {"code": -32602})
        reply = self._rpc("session/fork", {
            "sessionId": self.session_id, "cwd": str(Path.cwd()), "mcpServers": [],
        })
        new_id = reply.get("sessionId")
        if not isinstance(new_id, str) or not new_id.strip() or new_id == self.session_id:
            raise TransportError("AGY did not confirm a distinct, forked Session ID.")
        # The fork is active on this connection. Retire it before another Pan
        # Worker can attach, and let that new Worker bind its own MCP identity.
        try:
            self._rpc("session/close", {"sessionId": new_id})
        except RpcError as exc:
            raise TransportError("AGY did not confirm releasing the forked Session.") from exc
        self._publish_config("ready", self.config_options)
        return new_id

    def _configure(self, request: dict) -> None:
        self.config_request = request.get("requestId")
        self.config_cancelled = self.cancel_requested = False
        opening = request.get("action") == "open"
        preview_setup = request.get("action") == "set" and self.config_phase == "preview" and not self.active
        outcome, error = "confirmed", ""
        fork_id = None
        try:
            if opening:
                self._prepare_config()
            elif request.get("action") == "fork":
                fork_id = self._fork_session(request)
            else:
                outcome, error = self._set_config(request)
        except ConfigNotApplied as exc:
            self._fail_connection(str(exc))
            outcome = "unknown" if self.cleanup_unconfirmed else "rejected"
            error = self.failure
        except RpcError as exc:
            error = str(exc)
            outcome = "cancelled" if exc.code == -32800 else "rejected"
            if (exc.code in (-32000, -32002) or (opening and outcome != "cancelled")
                    or (preview_setup and self.active)):
                self._fail_connection(error)
                if preview_setup and self.cleanup_unconfirmed:
                    outcome, error = "unknown", self.failure
            elif outcome == "cancelled" and not self.active and self.config_phase != "preview":
                try:
                    self._close()
                except TransportError as stop_error:
                    error = self.failure = str(stop_error)
                    outcome = "unknown"
                    self._publish_config("error", [], error)
        except (TransportError, ValueError, OSError, ProcessOwnerError) as exc:
            outcome = "unknown"
            error = (str(exc) if isinstance(exc, (TransportError, ValueError))
                     else "Unable to launch or supervise the official AGY CLI.")
            self._fail_connection(f"{error} The settings request was not confirmed.")
            error = self.failure
        finally:
            emit({"type": "agy.config_receipt", "requestId": self.config_request,
                  "outcome": outcome, "error": error, "forkId": fork_id})
            self.config_request = None
            self.config_cancelled = False

    def _turn(self, text: str, attachments: list[dict] | None = None) -> None:
        turn = Turn()
        self.cancel_requested = False
        self.server_request_ids.clear()
        error = self.failure
        reason = None
        if not error:
            prompting = False
            try:
                if not self.active:
                    self._open()
                if self.cancel_requested:
                    reason = "cancelled"
                    if not self.session_id:
                        self._close()
                else:
                    caps = self.capabilities.get("promptCapabilities")
                    blocks = prompt_content(text, attachments or [], caps if isinstance(caps, dict) else {})
                    prompting = True
                    result = self._rpc("session/prompt", {"sessionId": self.session_id, "prompt": blocks},
                                       timeout=TURN_TIMEOUT, turn=turn)
                    reason = result.get("stopReason")
                    if reason not in ("end_turn", "cancelled", "max_tokens", "max_turn_requests", "refusal"):
                        raise TransportError("AGY returned an unrecognized prompt outcome. Restart this Session to reconnect.")
                    if self.cancel_requested and reason != "cancelled":
                        raise TransportError("AGY did not confirm cancellation. Restart this Session to reconnect.")
            except AttachmentError as exc:
                error = f"{exc} The prompt was not sent."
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
                self._fail_connection(error)
                error = self.failure
            else:
                try:
                    self._cancel_interactions()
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
                        self._turn(frame["text"], frame.get("attachments"))
                    elif frame.get("type") == "steer":
                        self._emit_steer_receipt(
                            frame.get("requestId"), False, "rejected", "AGY is not running an active turn.",
                        )
                    elif frame.get("type") == "agy.settings":
                        self._configure(frame)
                elif source is self.connection:
                    if frame is None or frame.get("jsonrpc") != "2.0":
                        self._fail_connection("AGY ACP connection closed or received invalid data. Reconnect AGY settings or restart this Session.")
                    elif isinstance(frame.get("method"), str) and type(frame.get("id")) in (int, str):
                        self._handle_server_call(frame, None)
                    elif frame.get("method") == "session/update":
                        self._update(frame)
        except WorkerClosed:
            pass
        finally:
            self._close()


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--session-id")
    parser.add_argument("--config-options", type=json.loads, default={})
    parser.add_argument("command", nargs=argparse.REMAINDER)
    opts = parser.parse_args()
    if opts.command[:1] == ["--"]:
        opts.command.pop(0)
    servers = json.loads(os.environ.pop(MCP_ENV, "[]"))
    Bridge(opts, servers).run()


if __name__ == "__main__":
    main()
