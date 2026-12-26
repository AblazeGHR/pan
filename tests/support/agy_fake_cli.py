"""Credential-free ACP v1 synthetic executable. Uses pipes and local files only."""

import json
import os
from pathlib import Path
import sys
from threading import Event, Lock, Thread
from time import monotonic, sleep


if sys.argv[1:] == ["acp", "--help"]:
    print("Usage: agy acp [flags]\nStart the Agent Client Protocol (ACP) stdio server\n  --dangerously-skip-permissions  Auto-approve all tool permission requests")
    raise SystemExit
if sys.argv[1:] == ["--version"]:
    print("1.6.4")
    raise SystemExit

root = Path(os.environ["AGY_FIXTURE_ROOT"])
assert not {"GOOGLE_API_KEY", "GEMINI_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS"} & os.environ.keys()
assert Path.home() in (root / "home", root / "alternate-home")
assert "PAN_AGY_MCP_SERVERS" not in os.environ
session_id = "synthetic-provider-session"
catalog_client = Path.cwd().name.startswith("pan-agy-catalog-")
if catalog_client:
    session_id = "synthetic-settings-catalog"
settings_file = root / ("catalog-settings.json" if catalog_client else "settings.json")
forks_file = root / "forked-sessions.json"
settings_lock = Lock()
config_pending = None
output_lock = Lock()


def record(**event):
    with (root / "wire.jsonl").open("a", encoding="utf-8") as out:
        out.write(json.dumps({"pid": os.getpid(), "catalog": catalog_client, **event}) + "\n")


def send(**wire):
    with output_lock:
        print(json.dumps({"jsonrpc": "2.0", **wire}), flush=True)


def update(kind, **fields):
    send(method="session/update", params={"sessionId": session_id, "update": {
        "sessionUpdate": kind, **fields,
    }})


def chunk(text):
    update("agent_message_chunk", content={"type": "text", "text": text})


def settings():
    return json.loads(settings_file.read_text()) if settings_file.exists() else {
        "model": "fixture-small", "thought_level": "quick",
        "mode": "plan" if (root / "default-plan").exists() else "default",
    }


def options():
    if (root / "no-options").exists():
        return []
    current = settings()
    efforts = {
        "fixture-small": [("quick", "Quick"), ("balanced", "Balanced")],
        "fixture-large": [("deep", "Deep"), ("max", "Max")],
    }

    def selector(key, name, values):
        return {"id": key, "type": "select", "name": name, "currentValue": current[key],
                "options": [{"value": value, "name": label} for value, label in values]}

    rows = [selector("model", "Fixture Model", [
        ("fixture-small", "Fixture Small"), ("fixture-large", "Fixture Large"),
        ("fixture-fixed", "Fixture Fixed"),
    ])]
    if current["model"] in efforts:
        rows.append(selector("thought_level", "Fixture Effort", efforts[current["model"]]))
    rows.append(selector("mode", "Fixture Mode", [
        ("default", "Default"), ("plan", "Plan"), ("accept-edits", "Accept edits"),
    ]))
    return rows


def apply_choice(choice):
    current = settings()
    key, value = choice["configId"], choice["value"]
    valid = next((entry for entry in options() if entry["id"] == key), None)
    if valid and value in [entry["value"] for entry in valid["options"]]:
        current[key] = value
        if key == "model":
            current["thought_level"] = "quick" if value == "fixture-small" else "deep"
        settings_file.write_text(json.dumps(current))


def complete_config(request, params):
    if params["value"] == "accept-edits":
        send(id=request, error={"code": 403, "message": "Permission denied",
                               "data": {"syntheticSensitiveValue": "must-stay-in-runtime"}})
    elif (root / "invalid-config-reply").exists():
        send(id=request, result={"configOptions": {}})
    else:
        apply_choice(params)
        send(id=request, result={"configOptions": options()})


def delayed_config(request, params, cancel):
    global config_pending
    while not cancel.wait(0.025):
        if (root / "release-config").exists():
            with settings_lock:
                if config_pending and config_pending[0] == request:
                    config_pending = None
                    complete_config(request, params)
            return


if sys.argv[1:] == ["--no-server", "--settings", '{"agentViewOnStart":false}']:
    assert Path.cwd().is_relative_to(root)
    record(event="standalone-started", argv=sys.argv[1:])
    print("AGY_STANDALONE_READY", flush=True)
    for line in sys.stdin:
        if line.strip() == "fixture-echo":
            print("AGY_STANDALONE_INPUT_CONFIRMED", flush=True)
    raise SystemExit


assert sys.argv[1:] in (["acp"], ["acp", "--dangerously-skip-permissions"])
bypass = "--dangerously-skip-permissions" in sys.argv[1:]
record(event="started", bypass=bypass)
prompt = None
prompt_lock = Lock()
hold_cancel = Event()
hold_active = False
deferred_steer = None
native = (root / "native-import").exists()
history_client = False
native_ids = {"native-first", "native-selected", "native-extra"}
native_dir = root / "native-cwd"
for line in sys.stdin:
    msg = json.loads(line)
    assert msg["jsonrpc"] == "2.0"
    method, params, request = msg.get("method"), msg.get("params"), msg.get("id")
    record(method=method, id=request, params=params, result=msg.get("result"), error=msg.get("error"))
    if method == "initialize":
        assert params["protocolVersion"] == 1
        history_client = params["clientCapabilities"] == {}
        assert ((native or catalog_client) and history_client) or params["clientCapabilities"] == {"elicitation": {"form": {}}}
        if history_client:
            assert not Path.cwd().is_relative_to(native_dir)
        caps = {"resume": {}} if (root / "resume").exists() else {}
        if native and not (root / "no-native-list").exists():
            caps["list"] = {}
        if (root / "preview-options").exists():
            caps["options"] = {}
        if not (root / "no-fork").exists():
            caps.update(fork={}, close={})
        send(id=request, result={"protocolVersion": 1, "agentCapabilities": {
            "loadSession": not (root / "no-load").exists(),
            "mcpCapabilities": {"http": True},
            "promptCapabilities": {} if (root / "no-media").exists() else {
                "image": True, "audio": True, "embeddedContext": True,
            },
            "sessionCapabilities": caps,
        }})
    elif method == "session/list":
        assert native and history_client and set(params) <= {"cwd", "cursor"}
        if (root / "needs-login").exists():
            send(id=request, error={"code": -32000, "message": "Authentication required",
                                   "data": {"syntheticSensitiveValue": "must-stay-in-runtime"}})
        elif (root / "empty-native-list").exists() or params.get("cwd", str(native_dir)) != str(native_dir):
            send(id=request, result={"sessions": []})
        elif "cursor" not in params:
            send(id=request, result={"sessions": [{"sessionId": "native-first", "cwd": str(native_dir),
                                                  "title": "First CLI conversation"}], "nextCursor": "page : α"})
        else:
            assert params["cursor"] == "page : α"
            rows = [{"sessionId": "native-extra", "cwd": str(native_dir),
                     "title": "Extra directories", "additionalDirectories": [str(root)]}]
            if not (root / "native-disappeared").exists():
                source = root if (root / "native-moved").exists() else native_dir
                rows.insert(0, {"sessionId": "native-selected", "cwd": str(source),
                                "title": "Selected CLI conversation", "updatedAt": "2026-01-02T00:00:00Z"})
            extra = {"nextCursor": params["cursor"]} if (root / "native-loop").exists() else {}
            send(id=request, result={"sessions": rows, **extra})
    elif method == "session/load" and history_client and not catalog_client:
        session_id = params["sessionId"]
        assert session_id in {"native-first", "native-selected"}
        assert params == {"sessionId": session_id, "cwd": str(native_dir), "mcpServers": []}
        if (root / "native-hold-load").exists():
            (root / "native-load-entered").touch()
            deadline = monotonic() + 8
            while not (root / "native-release-load").exists() and monotonic() < deadline:
                sleep(0.02)
            assert (root / "native-release-load").exists()
        if (root / "load-fails").exists():
            send(id=request, error={"code": -32002, "message": "Session not found"})
            continue
        if not (root / "native-empty-history").exists():
            update("user_message_chunk", messageId="external-user", content={"type": "text", "text": "Original CLI question"})
            update("user_message_chunk", messageId="external-user", content={"type": "image", "mimeType": "image/png", "data": "synthetic"})
            update("agent_thought_chunk", content={"type": "text", "text": "Original CLI thought"})
            update("tool_call", toolCallId="historic-tool", title="Historical tool title", rawInput={"private": "do not copy raw tool payload"})
            update("agent_message_chunk", messageId="external-answer", content={"type": "text", "text": "Historic "})
            update("agent_message_chunk", messageId="external-answer", content={"type": "text", "text": "CLI answer"})
        if (root / "native-other-id").exists():
            send(id=request, result={"sessionId": "wrong-identity"})
        elif (root / "native-request-permissions").exists():
            send(id="history-permission", method="session/request_permission", params={"sessionId": session_id, "options": [
                {"kind": "allow_once", "name": "Allow", "optionId": "once"},
            ], "toolCall": {"toolCallId": "historic-tool", "title": "Unexpected import command"}})
            send(id="history-file", method="fs/read_text_file", params={"sessionId": session_id, "path": str(root / "do-not-read")})
            send(id=request, result={})
        else:
            send(id=request, result={})
    elif method == "session/options":
        assert (root / "preview-options").exists()
        assert "mcpServers" not in params and params["cwd"] == str(Path.cwd())
        assert params.get("sessionId", session_id) == session_id
        send(id=request, result={"configOptions": options()})
    elif method in {"session/new", "session/load", "session/resume"}:
        if catalog_client and (root / "hold-catalog").exists():
            (root / "catalog-entered").touch()
            deadline = monotonic() + 8
            while not (root / "catalog-release").exists() and monotonic() < deadline:
                sleep(0.02)
        assert params["cwd"] == str(Path.cwd())
        if method != "session/new":
            forks = json.loads(forks_file.read_text()) if forks_file.exists() else []
            assert not history_client or catalog_client
            assert params["sessionId"] in {"synthetic-provider-session", "synthetic-settings-catalog", *forks, *(native_ids if native else [])}
            session_id = params["sessionId"]
        if not (root / "preview-options").exists():
            assert "configOptions" not in params
        if (root / "needs-login").exists():
            send(id=request, error={"code": -32000, "message": "Authentication required",
                                   "data": {"syntheticSensitiveValue": "must-stay-in-runtime"}})
        elif method != "session/new" and (root / "load-fails").exists():
            send(id=request, error={"code": -32002, "message": "Session not found"})
        elif catalog_client and method == "session/new" and (root / "lose-catalog-new").exists():
            # The request got to the agent but its creating reply was lost.
            break
        elif params.get("configOptions") and (root / "deny-preview-choice").exists():
            send(id=request, error={"code": 403, "message": "Permission denied"})
        else:
            for choice in params.get("configOptions", []):
                if not (root / "ignore-preview-choice").exists():
                    apply_choice(choice)
            if params.get("configOptions") and (root / "lose-preview-receipt").exists():
                break
            if method == "session/load":
                chunk("historical replay")
            result = {"configOptions": options()}
            if method == "session/new":
                result["sessionId"] = session_id
            send(id=request, result=result)
    elif method == "session/fork":
        assert prompt is None and not (root / "no-fork").exists()
        assert params == {"sessionId": session_id, "cwd": str(Path.cwd()), "mcpServers": []}
        forks = json.loads(forks_file.read_text()) if forks_file.exists() else []
        fork = f"synthetic-fork-{len(forks) + 1}"
        forks_file.write_text(json.dumps([*forks, fork]))
        send(id=request, result={"sessionId": fork})
    elif method == "session/close":
        if history_client:
            assert params == {"sessionId": session_id}
            if (root / "native-close-fails").exists() or (catalog_client and (root / "catalog-close-fails").exists()):
                send(id=request, error={"code": -32603, "message": "Synthetic close failure"})
            else:
                send(id=request, result={})
            continue
        assert params["sessionId"] != session_id
        assert params["sessionId"] in json.loads(forks_file.read_text())
        if (root / "fail-fork-close").exists():
            send(id=request, error={"code": -32603, "message": "Synthetic close failure"})
        else:
            send(id=request, result={})
    elif method == "session/set_config_option":
        assert prompt is None
        assert params["sessionId"] == session_id
        if (root / "hold-config").exists():
            with settings_lock:
                assert config_pending is None
                cancel = Event()
                config_pending = (request, cancel)
                Thread(target=delayed_config, args=(request, params, cancel), daemon=True).start()
        else:
            complete_config(request, params)
    elif method == "$/cancel_request":
        with settings_lock:
            assert config_pending and params == {"requestId": config_pending[0]} and request is None
            request, cancel = config_pending
            cancel.set()
            config_pending = None
        send(id=request, error={"code": -32800, "message": "Request cancelled"})
    elif method == "session/prompt":
        if prompt is not None and hold_active:
            assert params["sessionId"] == session_id
            steer_text = params["prompt"][0]["text"]
            if (root / "steer-reject").exists():
                send(id=request, error={"code": -32603, "message": "Cannot steer right now"})
            elif (root / "steer-deferred").exists():
                with prompt_lock:
                    deferred_steer = (request, steer_text)
            else:
                chunk(f"steered: {steer_text}")
                send(id=request, result={"stopReason": "end_turn"})
            continue
        assert prompt is None
        assert params["sessionId"] == session_id
        text = params["prompt"][0]["text"]
        prompt = request
        if text == "hold-turn":
            hold_active = True
            hold_cancel.clear()
            hold_id = request

            def run_hold():
                global prompt, hold_active, deferred_steer
                chunk("pre-steer ")
                (root / "turn-entered").touch()
                while not hold_cancel.wait(0.02):
                    if (root / "release-turn").exists():
                        break
                if hold_cancel.is_set():
                    with prompt_lock:
                        send(id=hold_id, result={"stopReason": "cancelled"})
                        if deferred_steer is not None:
                            send(id=deferred_steer[0], result={"stopReason": "cancelled"})
                            deferred_steer = None
                        prompt = None
                        hold_active = False
                    return
                with prompt_lock:
                    pending_steer = deferred_steer
                    deferred_steer = None
                if pending_steer is not None:
                    send(id=hold_id, result={"stopReason": "end_turn"})
                    sleep(0.05)
                    chunk(f"post-steer: {pending_steer[1]}")
                    send(id=pending_steer[0], result={"stopReason": "end_turn"})
                else:
                    chunk("hold-done")
                    send(id=hold_id, result={"stopReason": "end_turn"})
                with prompt_lock:
                    prompt = None
                    hold_active = False

            Thread(target=run_hold, daemon=True).start()
            continue
        if text == "quota":
            send(id=prompt, error={"code": 429, "message": "rate limit"})
        elif text == "disconnect":
            chunk("partial")
            raise SystemExit(7)
        elif text == "settings-event":
            apply_choice({"configId": "mode", "value": "plan"})
            update("config_option_update", configOptions=options())
            chunk("pushed settings")
            send(id=prompt, result={"stopReason": "end_turn"})
        elif text.startswith("with image"):
            assert any(block.get("type") == "image" and block.get("mimeType") == "image/png"
                       for block in params["prompt"])
            chunk("Fixture received the image")
            update("usage_update", used=128, size=4096)
            send(id=prompt, result={"stopReason": "end_turn"})
        elif text in {"ask-choice", "ask-decline", "ask-cancel"}:
            send(id="url-form", method="elicitation/create", params={
                "sessionId": session_id, "mode": "url", "message": "Synthetic URL request",
                "url": "https://invalid.invalid/",
            })
            send(id="free-form", method="elicitation/create", params={
                "sessionId": session_id, "mode": "form", "message": "Synthetic unsupported field",
                "requestedSchema": {"type": "object", "properties": {"secrets": {"type": "string"}}},
            })
            send(id="choice", method="elicitation/create", params={
                "sessionId": session_id, "mode": "form", "message": "Choose a synthetic review method",
                "requestedSchema": {"type": "object", "properties": {
                    "strategy": {"type": "string", "enum": ["fast", "careful"], "title": "Strategy"},
                }, "required": ["strategy"]},
            })
            continue
        elif text in {"approve", "deny", "cancel"}:
            if text == "approve" and bypass:
                chunk("live bypass")
                send(id=prompt, result={"stopReason": "end_turn"})
                prompt = None
                continue
            chunk("live ")
            update("agent_thought_chunk", content={"type": "text", "text": "thinking"})
            update("tool_call", toolCallId="tool", title="Synthetic shell", status="pending")
            send(id="file", method="fs/read_text_file", params={"sessionId": session_id, "path": "ignored"})
            send(id="permission", method="session/request_permission", params={
                "sessionId": session_id,
                "toolCall": {"toolCallId": "tool", "rawInput": {"command": "synthetic"}},
                "options": [
                    {"kind": "allow_always", "name": "Allow forever", "optionId": "forever"},
                    {"kind": "allow_once", "name": "Allow", "optionId": "once"},
                    {"kind": "reject_once", "name": "Deny", "optionId": "deny"},
                ],
            })
            continue
        elif text == "timeout":
            continue
        else:
            chunk("hello ")
            chunk(text)
            send(id=prompt, result={"stopReason": "end_turn"})
        prompt = None
    elif method == "session/cancel":
        assert "id" not in msg and params == {"sessionId": session_id}
        if hold_active:
            hold_cancel.set()
            continue
        send(id=prompt, result={"stopReason": "cancelled"})
        prompt = None
    elif request == "history-permission":
        assert msg["result"] == {"outcome": {"outcome": "cancelled"}}
    elif request == "history-file":
        assert msg["error"]["code"] == -32601
    elif request == "permission" and msg["result"]["outcome"]["outcome"] == "selected":
        option = msg["result"]["outcome"]["optionId"]
        assert option in {"once", "deny"}
        update("tool_call_update", toolCallId="tool", status="completed" if option == "once" else "failed")
        chunk(option)
        send(id=prompt, result={"stopReason": "end_turn"})
        prompt = None
    elif request == "url-form":
        assert msg["error"]["code"] == -32602
    elif request == "free-form":
        assert msg["result"] == {"action": "cancel"}
    elif request == "choice":
        response = msg["result"]
        action = response["action"]
        if action == "accept":
            assert response["content"] == {"strategy": "careful"}
        else:
            assert action in {"decline", "cancel"} and "content" not in response
        if text != "ask-cancel":
            chunk(f"Fixture choice: {action}")
            send(id=prompt, result={"stopReason": "end_turn"})
            prompt = None
record(event="eof")
