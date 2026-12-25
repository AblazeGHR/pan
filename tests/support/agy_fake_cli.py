"""Credential-free ACP v1 synthetic executable. Uses pipes and local files only."""

import json
import os
from pathlib import Path
import sys
from threading import Event, Lock, Thread


if sys.argv[1:] == ["acp", "--help"]:
    print("Usage: agy acp [flags]\nStart the Agent Client Protocol (ACP) stdio server")
    raise SystemExit
if sys.argv[1:] == ["--version"]:
    print("1.6.4")
    raise SystemExit

root = Path(os.environ["AGY_FIXTURE_ROOT"])
assert not {"GOOGLE_API_KEY", "GEMINI_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS"} & os.environ.keys()
assert Path.home() == root / "home"
assert "PAN_AGY_MCP_SERVERS" not in os.environ
session_id = "synthetic-provider-session"
settings_file = root / "settings.json"
forks_file = root / "forked-sessions.json"
settings_lock = Lock()
config_pending = None
output_lock = Lock()


def record(**event):
    with (root / "wire.jsonl").open("a", encoding="utf-8") as out:
        out.write(json.dumps({"pid": os.getpid(), **event}) + "\n")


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
        "model": "fixture-small", "thought_level": "quick", "mode": "default",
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


assert sys.argv[1:] == ["acp"]
record(event="started")
prompt = None
for line in sys.stdin:
    msg = json.loads(line)
    assert msg["jsonrpc"] == "2.0"
    method, params, request = msg.get("method"), msg.get("params"), msg.get("id")
    record(method=method, id=request, params=params, result=msg.get("result"), error=msg.get("error"))
    if method == "initialize":
        assert params["protocolVersion"] == 1
        assert params["clientCapabilities"] == {"elicitation": {"form": {}}}
        caps = {"resume": {}} if (root / "resume").exists() else {}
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
    elif method == "session/options":
        assert (root / "preview-options").exists()
        assert "mcpServers" not in params and params["cwd"] == str(Path.cwd())
        assert params.get("sessionId", session_id) == session_id
        send(id=request, result={"configOptions": options()})
    elif method in {"session/new", "session/load", "session/resume"}:
        assert params["cwd"] == str(Path.cwd())
        if method != "session/new":
            forks = json.loads(forks_file.read_text()) if forks_file.exists() else []
            assert params["sessionId"] in ["synthetic-provider-session", *forks]
            session_id = params["sessionId"]
        if not (root / "preview-options").exists():
            assert "configOptions" not in params
        if (root / "needs-login").exists():
            send(id=request, error={"code": -32000, "message": "Authentication required",
                                   "data": {"syntheticSensitiveValue": "must-stay-in-runtime"}})
        elif method != "session/new" and (root / "load-fails").exists():
            send(id=request, error={"code": -32002, "message": "Session not found"})
        else:
            for choice in params.get("configOptions", []):
                apply_choice(choice)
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
        assert prompt is None
        assert params["sessionId"] == session_id
        text = params["prompt"][0]["text"]
        prompt = request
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
        send(id=prompt, result={"stopReason": "cancelled"})
        prompt = None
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
