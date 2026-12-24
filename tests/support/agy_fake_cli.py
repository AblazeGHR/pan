"""Credential-free ACP v1 synthetic executable. Uses pipes and local files only."""

import json
import os
from pathlib import Path
import sys


if sys.argv[1:] == ["acp", "--help"]:
    print("Usage: agy acp [flags]\nStart the Agent Client Protocol (ACP) stdio server")
    raise SystemExit
assert sys.argv[1:] == ["acp"]

root = Path(os.environ["AGY_FIXTURE_ROOT"])
assert not {"GOOGLE_API_KEY", "GEMINI_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS"} & os.environ.keys()
assert Path.home() == root / "home"
assert "PAN_AGY_MCP_SERVERS" not in os.environ
session_id = "synthetic-provider-session"


def record(**event):
    with (root / "wire.jsonl").open("a", encoding="utf-8") as out:
        out.write(json.dumps({"pid": os.getpid(), **event}) + "\n")


def send(**wire):
    print(json.dumps({"jsonrpc": "2.0", **wire}), flush=True)


def update(kind, **fields):
    send(method="session/update", params={"sessionId": session_id, "update": {
        "sessionUpdate": kind, **fields,
    }})


def chunk(text):
    update("agent_message_chunk", content={"type": "text", "text": text})


record(event="started")
prompt = None
for line in sys.stdin:
    msg = json.loads(line)
    assert msg["jsonrpc"] == "2.0"
    method, params, request = msg.get("method"), msg.get("params"), msg.get("id")
    record(method=method, id=request, params=params, result=msg.get("result"), error=msg.get("error"))
    if method == "initialize":
        assert params["protocolVersion"] == 1
        assert params["clientCapabilities"] == {}
        send(id=request, result={"protocolVersion": 1, "agentCapabilities": {
            "loadSession": not (root / "no-load").exists(),
            "mcpCapabilities": {"http": True},
            "sessionCapabilities": {"resume": {}} if (root / "resume").exists() else {},
        }})
    elif method == "session/new":
        assert params["cwd"] == str(Path.cwd())
        if (root / "needs-login").exists():
            send(id=request, error={"code": -32000, "message": "Authentication required",
                                   "data": {"syntheticSensitiveValue": "must-stay-in-runtime"}})
        else:
            send(id=request, result={"sessionId": session_id})
    elif method in {"session/load", "session/resume"}:
        assert params["sessionId"] == session_id
        assert params["cwd"] == str(Path.cwd())
        if (root / "load-fails").exists():
            send(id=request, error={"code": -32002, "message": "Session not found"})
        else:
            if method == "session/load":
                chunk("historical replay")
            send(id=request, result={})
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
record(event="eof")
