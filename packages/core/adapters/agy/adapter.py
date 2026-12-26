"""Antigravity CLI behind Pan's serialized stream adapter contract."""

from __future__ import annotations

import json
import os
from pathlib import Path
import re
import shutil
import subprocess
from tempfile import TemporaryDirectory

from packages.jobs.window import command_window_options

from ...config import resolve_pan_python_argv
from ...platform import is_windows
from ..mcp import _pan_module_for_entry, build_mcp_servers

from .config_options import BYPASS_MODE

LABEL = "AGY (Google Antigravity CLI)"
INSTALL_HINT = "Install the official Antigravity CLI on the Pan host and make agy available on PATH."
MCP_ENV = "PAN_AGY_MCP_SERVERS"


def _isolated_probe(command: list[str], *args: str) -> subprocess.CompletedProcess | None:
    try:
        with TemporaryDirectory(prefix="pan-agy-probe-") as home:
            env = {k: v for k, v in os.environ.items() if k.upper() in {
                "PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "LANG",
            }}
            env.update(dict.fromkeys((
                "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME",
                "XDG_DATA_HOME", "XDG_CACHE_HOME", "TMPDIR", "TEMP", "TMP",
            ), home))
            return subprocess.run(
                [*command, *args], cwd=home, env=env,
                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT, timeout=4, **command_window_options(),
            )
    except (OSError, subprocess.TimeoutExpired):
        return None


def acp_help_error(command: list[str]) -> str | None:
    """Check the documented help surface without opening an ACP session."""
    if not command or not shutil.which(command[0]):
        return "Official Antigravity CLI (agy) was not found."
    if is_windows() and Path(command[0]).suffix.lower() != ".exe":
        return "AGY requires the official native agy.exe."
    help_result = _isolated_probe(command, "acp", "--help")
    if help_result is None:
        return "AGY could not run agy acp --help."
    if help_result.returncode or not re.search(rb"\bacp\b[^\r\n]*\[flags\]", help_result.stdout, re.I):
        return "This Antigravity CLI version does not expose agy acp."
    return None


def acp_bypass_error(command: list[str]) -> str | None:
    """Check that agy acp --help advertises --dangerously-skip-permissions."""
    if not command or not shutil.which(command[0]):
        return "Official Antigravity CLI (agy) was not found."
    if is_windows() and Path(command[0]).suffix.lower() != ".exe":
        return "AGY requires the official native agy.exe."
    help_result = _isolated_probe(command, "acp", "--help")
    if help_result is None:
        return "AGY could not run agy acp --help."
    if help_result.returncode or b"--dangerously-skip-permissions" not in help_result.stdout:
        return "This Antigravity CLI version does not expose --dangerously-skip-permissions for agy acp."
    return None


def _name_values(values: dict) -> list[dict]:
    return [{"name": name, "value": value} for name, value in values.items()]


class AgyAdapter:
    name = "agy"
    cli_label = LABEL
    cli_hint = INSTALL_HINT
    probe_cli = staticmethod(acp_help_error)
    probe_bypass_cli = staticmethod(acp_bypass_error)
    approval_method = "agy/permission"
    execution_modes = ["stream"]
    # Recovery of a Pan-bound ID still requires a fresh ACP capability handshake.
    supports_resume = True
    supports_fork = False
    supports_native_interrupt = True
    supports_native_steer = True
    supports_steer_receipt = True
    session_config_options = True  # Negotiated by the live Worker, scoped to one Session.
    default_model = ""
    supported_models: list[str] = []
    effort_values: list[str] = []
    permission_modes: list[dict] = []
    default_permission_mode = ""
    supported_settings: list[str] = []

    def __init__(self):
        from .catalog import Catalog
        self._catalog = Catalog()

    @staticmethod
    def _catalog_environment():
        return tuple(os.environ.get(key, "") for key in (
            "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
        ))

    def _catalog_identity(self):
        command = self.resolved_cli_argv()
        binary = shutil.which(command[0]) if command else None
        if not binary:
            return command, None
        try:
            stamp = Path(binary).stat()
        except OSError:
            return command, None
        scope = (tuple(command), str(Path(binary).resolve()), stamp.st_size, stamp.st_mtime_ns,
                 *self._catalog_environment())
        return command, scope

    def catalog(self, *, refresh=False) -> dict:
        command, scope = self._catalog_identity()
        if scope is None:
            self._catalog.invalidate()
            return {"catalogError": INSTALL_HINT}
        if refresh:
            self._catalog.invalidate()
        data = self._catalog.read(command, scope)
        if self._catalog_identity()[1] != scope:
            return {"catalogError": "The AGY runtime changed during discovery. Refresh options."}
        return data

    def invalidate_models_cache(self):
        self._catalog.invalidate()

    def cached_catalog(self):
        return self._catalog.peek_host(self._catalog_environment())

    def resolved_cli_argv(self) -> list[str]:
        return [shutil.which("agy") or "agy"]

    def base_args(self) -> list[str]:
        wrapper = Path(__file__).with_name("wrapper.py").resolve()
        return [*resolve_pan_python_argv(), "-u", str(wrapper)]

    def model_args(self, s) -> list[str]:
        return []

    def thinking_args(self, s) -> list[str]:
        return []

    def effort_args(self, s) -> list[str]:
        return []

    def permission_mode_args(self, s) -> list[str]:
        return []

    def resume_args(self, s) -> list[str]:
        return [f"--session-id={s.cli_session_id}"] if s.cli_session_id else []

    def fork_args(self, s=None) -> list[str]:
        return []

    def build_spawn_args(self, s, extra_args=None) -> list[str]:
        if extra_args:
            raise ValueError("AGY does not accept extra Worker launch arguments")
        command = self.resolved_cli_argv()
        error = self.probe_cli(command)
        if error:
            raise OSError(error)
        bypass = s.permission_mode == BYPASS_MODE
        if bypass:
            bypass_error = self.probe_bypass_cli(command)
            if bypass_error:
                raise OSError(bypass_error)
        wanted = {key: value for key, value in (
            ("model", s.model),
            ("mode", None if bypass else s.permission_mode),
            ("thought_level", s.adapter_config.get("effort")),
        ) if value}
        return [*self.base_args(), *self.resume_args(s), "--config-options=" + json.dumps(wanted),
                "--", *command, "acp", *(["--dangerously-skip-permissions"] if bypass else [])]

    def spawn_environment(self, s) -> dict[str, str]:
        servers = []
        for name, entry in build_mcp_servers(s).items():
            transport = entry.get("transport") or entry["type"]
            if transport in {"http", "streamable-http", "streamable_http"} and entry.get("url"):
                servers.append({"type": "http", "name": name, "url": entry["url"],
                                "headers": _name_values(entry.get("headers") or {})})
            elif transport == "stdio" and entry.get("command"):
                cwd = entry.get("cwd")
                if (cwd and Path(cwd).resolve() != Path(s.workdir or ".").resolve()
                        and not _pan_module_for_entry(name, entry)):
                    raise ValueError(f"AGY cannot set a separate working directory for MCP server {name!r}")
                servers.append({"name": name, "command": entry["command"],
                                "args": entry.get("args") or [],
                                "env": _name_values(entry.get("env") or {})})
            else:
                raise ValueError(f"AGY does not support the configured transport for MCP server {name!r}")
        return {**os.environ, MCP_ENV: json.dumps(servers, ensure_ascii=True)}

    def oneshot_args(self, s, text: str) -> list[str]:
        return []

    def encode_user_message(self, text: str) -> bytes:
        return json.dumps({"text": text}, ensure_ascii=False).encode("utf-8")

    def encode_user_message_with_parts(self, text: str, parts: list[dict]) -> bytes:
        attachments = [part for part in parts if isinstance(part, dict) and part.get("type") == "attachment"]
        return json.dumps({"text": text, "attachments": attachments}, ensure_ascii=False).encode("utf-8")

    def encode_control_message(self, control: dict) -> bytes:
        if control.get("type") == "interrupt":
            return b'{"type":"interrupt"}'
        if control.get("type") == "steer":
            text = str(control.get("text") or "").strip()
            if not text:
                raise ValueError("Steer text is required")
            return json.dumps({
                "type": "steer",
                "text": text,
                "requestId": control.get("requestId"),
            }, ensure_ascii=False).encode("utf-8")
        if control.get("type") == "permission_response":
            return json.dumps({key: control[key] for key in ("type", "request_id", "decision")}).encode()
        if control.get("type") == "elicitation_response":
            return json.dumps({key: control.get(key) for key in ("type", "request_id", "action", "content")}).encode()
        raise ValueError("Unsupported AGY control")

    def parse_event(self, line: str) -> dict | None:
        try:
            event = json.loads(line)
        except ValueError:
            return None
        return event if isinstance(event, dict) else None

    def event_type(self, event: dict) -> str:
        return event.get("type") or ""

    def is_init_event(self, event: dict) -> bool:
        return event.get("type") == "system" and event.get("subtype") == "init"

    def extract_session_id(self, event: dict) -> str | None:
        return event.get("session_id")

    def extract_model(self, event: dict) -> None:
        return None

    def is_assistant_event(self, event: dict) -> bool:
        return event.get("type") == "assistant" and event.get("final") is True

    def extract_assistant_blocks(self, event: dict) -> list[dict]:
        if "message" in event:
            tool = event["message"]["content"][0]
            return [{"role": "tool", "content": f'{tool["name"]}({json.dumps(tool["input"])})'}]
        return [{"role": event["role"], "content": event["content"]}]

    def is_result_event(self, event: dict) -> bool:
        return event.get("type") == "result"

    def is_result_error(self, event: dict) -> bool:
        return event.get("is_error") is True

    def extract_result_text(self, event: dict) -> str | None:
        return event.get("result")

    def takeover_command(self, s) -> list[str]:
        return []

    def standalone_terminal_command(self) -> list[str]:
        """Launch a fresh interactive TUI without joining the shared CLI server."""
        command = self.resolved_cli_argv()
        if not command or not shutil.which(command[0]):
            raise ValueError("agy-missing")
        if is_windows() and Path(command[0]).suffix.lower() != ".exe":
            raise ValueError("agy-native-binary-required")
        version = _isolated_probe(command, "--version")
        match = re.search(rb"(?<![\w.])v?(\d+)\.(\d+)\.\d+(?![\w.])", version.stdout) if (
            version is not None and version.returncode == 0
        ) else None
        if match is None or (int(match[1]), int(match[2])) < (1, 6):
            raise ValueError("agy-standalone-version-required")
        # The per-process UI setting keeps a new launch out of Agent View's
        # existing-conversation picker. No user defaults are written.
        return [*command, "--no-server", "--settings", '{"agentViewOnStart":false}']

    def enrich_after_result(self, s) -> None:
        return None
