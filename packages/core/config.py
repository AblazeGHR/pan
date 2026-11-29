"""Pan configuration system."""

import copy
import json
import logging
import os
import shutil
import sys
import time
from pathlib import Path

CONFIG_FILE = Path(__file__).resolve().parent.parent.parent / "config.json"

# The root manifest owns project templates/characters and self-describes the
# Pan MCP servers, so a root-only load (e.g. a new user pointing at
# ``manifest.json``) is immediately usable. The package manifest re-declares
# the first-party MCP servers with the same resolved config; when both are
# loaded the later entry wins by the loader's dedup rule, so the default
# catalog stays free of duplicates. Keep both in the committed default so a
# clean worktree without a local config.json has the same core catalog as the
# normal main configuration. User-supplied plugin_manifests still replaces
# this list, allowing explicit [] to disable all manifests.
DEFAULT_PLUGIN_MANIFESTS = ["manifest.json", "packages/mcp/manifest.json"]

DEFAULT_CONFIG: dict = {
    # Data retention is opt-in. A null day count means never clean; there is
    # deliberately no implicit duration. Jobs settings belong to config.jobs.
    "data_retention": {
        "workdirs": {"enabled": False, "days": None},
        "sessions": {"enabled": False, "days": None},
        "attachments": {"enabled": False, "days": None},
        "qq_history": {"enabled": False, "days": None},
        "qq_media": {"enabled": False, "days": None},
        "pan_logs": {"enabled": False, "days": None},
    },
    # Pan itself and first-party MCP servers use this interpreter.  Keep the
    # value empty by default so the resolver can fall back to PAN_PYTHON and
    # then the interpreter running the current Pan process.
    "python": "",
    "cbc_import": {
        "min_message_count": 5,
        "max_sessions_shown": 30,
        "exclude_workdir_patterns": [],
        "project_dir_exact_match": False,
        "import_recent_days": 30,
        "min_resume_bytes": 200,
    },
    "cbc": {
        # 默认模型。可选值参见 adapter.py 的 supported_models
        "model": "deepseek-v4-flash",
        # 默认权限模式："" | "default" | "acceptEdits" | "bypassPermissions" | "plan" | "dontAsk" | "auto"
        "permission_mode": "bypassPermissions",
        # 默认是否开启 thinking（cbc alwaysThinkingEnabled）
        "always_thinking_enabled": False,
        # 默认 effort 级别："" | "none" | "off" | "auto" | "low" | "medium" | "high" | "xhigh" | "max" | "ultracode"
        "effort": "",
    },
    # Worker 生命周期管理
    "worker": {
        # 静默超时（秒）：running/queued 状态下持续无任何 stdout 输出超过该值时 kill
        # （stream Worker 由 watchdog 判定；任务运行时长另有 task_timeout_sec）。
        "timeout_sec": 300,
        # 空闲回收（秒）：idle 状态（任务完成）持续超过该值时回收进程。held/zombie 跳过。
        "idle_sec": 300,
    },
    # 定时任务插件（packages/scheduler）：到点把任务文本派发给目标 session
    "scheduler": {
        # 是否启用调度循环；关闭后只读 API 仍可用，但不会自动派发。
        "enabled": True,
        # 扫描周期（秒）
        "tick_sec": 1,
        # 错过触发的宽限（秒）；超出后按任务 misfirePolicy（fire_now / skip）处理
        "misfire_grace_sec": 300,
        # 同时派发的任务数上限
        "max_concurrent_dispatch": 5,
        # cron 求值所用的默认时区（任务 schedule 未指定 timezone 时用）
        "default_timezone": "Asia/Shanghai",
    },
    # Retention rules for the unified Jobs registry. Disabled by default.
    "jobs": {
        "completedRetention": {
            "enabled": False,
            "days": None,
        },
        "failedRetention": {
            "enabled": False,
            "days": None,
        },
        "timedOutRetention": {
            "enabled": False,
            "days": None,
        },
        "cancelledRetention": {
            "enabled": False,
            "days": None,
        },
        "logFileRetention": {
            "enabled": False,
            "days": None,
        },
    },
    # 本地日志（main.py 启动时配置）：文件大小/天轮转 + console 双输出
    "logging": {
        # 日志级别：DEBUG/INFO/WARNING/ERROR
        "level": "INFO",
        # 日志文件路径（相对路径以仓库根为基准）
        "file": "data/logs/pan.log",
        # 单文件大小上限（字节），超过即轮转
        "max_bytes": 10485760,
        # 保留的轮转日志份数
        "backup_count": 7,
        # 是否同时在控制台输出
        "console": True,
        # 整文件轮转（rename 后开新文件，不 truncate 活跃文件）：
        # pan-console.out.log / pan-console.err.log（主进程 stdout/stderr 转发）
        "console_max_bytes": 20971520,
        "console_backup_count": 3,
        # data/logs/session-errors.jsonl（错误样本 JSONL）
        "session_error_max_bytes": 20971520,
        "session_error_backup_count": 3,
    },
    "kimi": {
        "model": "moonshot-cn/kimi-k2.6",
        "permission_mode": "",
        "always_thinking_enabled": False,
        "effort": "",
    },
    "claude": {
        # 默认模型。空字符串 = 不传 --model，由 claude 用其配置的默认模型
        # （如 claude-opus-4-8）。显式设置后传给 `claude --model`。
        "model": "",
        # 默认权限模式："" | "default" | "acceptEdits" | "bypassPermissions" |
        # "plan" | "auto" | "dontAsk" | "manual"。
        # 非交互模式下默认 bypassPermissions 以避免权限确认挂起。
        "permission_mode": "bypassPermissions",
        # claude 在 -p + --verbose 下自动产出 thinking 块，无独立开关。
        "always_thinking_enabled": False,
        # 默认 reasoning effort（--effort）："" | low | medium | high | xhigh | max
        "effort": "",
        # 非交互模式下的权限回调 MCP 工具。仅当 session 同时挂载 pan MCP
        # server 时自动传入 --permission-prompt-tool；bypassPermissions 不会触发它。
        "permission_prompt_tool": "mcp__pan__permission_prompt",
        # null = 从 `claude --help` 自动探测；vendor build 可显式设 true/false。
        "permission_prompt_tool_supported": None,
    },
    "opencode": {
        # 默认模型（provider/model）。可选值见 adapter.py 的 supported_models
        # （`opencode models` 解析 > 内置）。无配置时回退 opencode/big-pickle（免费、无需 key）。
        "model": "opencode/big-pickle",
        # 默认权限模式：""（沿用 opencode.json 配置）| "auto"（--auto 绕过 ask）
        "permission_mode": "",
        # 默认是否开启 thinking 显示（--thinking）
        "always_thinking_enabled": False,
        # 默认 reasoning effort（--variant）："" | minimal | low | medium | high | max
        "effort": "",
    },
    "codex": {
        # 默认模型。可选值见 adapter.py 的 supported_models；
        # 不填时自动识别（读 CODEX_HOME/models_cache.json / config.toml，否则兜底）。
        "model": "deepseek-ai/DeepSeek-V4-Flash",
        # 可选模型白名单（填=限制可选项，不填=自动识别）
        "models": [],
        # 默认权限模式：""（沿用 codex config）| "read-only" | "workspace-write" |
        # "bypass"（--dangerously-bypass-approvals-and-sandbox）| "approve"（自动批准）
        "permission_mode": "bypass",
        # 默认 reasoning effort（-c model_reasoning_effort）："" | low | medium | high
        "effort": "",
    },
    # 服务端口（环境变量 PAN_PORT 可覆盖）
    "port": 8768,
    # Windows scripts/start_pan.bat 启动时的窗口行为。旧配置缺失时显示。
    "startup": {
        "console_hidden": False,
    },
    # Built-in project + first-party Pan MCP manifests. External/private
    # manifests can be appended in config.json.
    "plugin_manifests": DEFAULT_PLUGIN_MANIFESTS,
    # Exact HTTPS origins for TLS-terminating proxies; never proxy credentials.
    "global_auth": {"origins": []},
    # Remote 通道默认配置
    "remote": {
        "enabled": False,
        "provider": "cloudflare",
        "quick_tunnel": True,
        "config_path": "",
        "binary_path": "",
        "status_port": 8769,
        # cloudflared 连接协议（隧道传输层）：auto（cloudflared 默认探测，
        # 优先 QUIC/UDP 7844）| quic | http2（纯 TCP，代理链不支持 UDP 时用）。
        # 默认 http2：实测走 mihomo(anytls Final) 等无 UDP 转发的代理时 QUIC
        # 握手不通，http2 稳定。空串 = 不注入（沿用 cloudflared 默认 auto）。
        "protocol": "http2",
    },
    # Independent authenticated MCP gateway + named tunnel; opt-in only.
    "tailscale": {"startupEnabled": False, "protocol": "http", "port": 8768},
    "lan": {"startupEnabled": False, "host": "", "port": 8780},
    "mcp_remote": {"enabled": False, "port": 9742, "public_hostname": "",
                   "access_issuer": "", "access_audience": "",
                   "config_path": "", "binary_path": ""},
    # QQ 模块（packages/qq/bot.py，NoneBot，跑在独立解释器上）
    "qq": {
        # QQ bot 独立解释器路径（单一事实源）。空串 = 走默认解析链：
        # PAN_QQ_PYTHON 环境变量 > 此处 > 平台默认（nt: E盘 miniforge / POSIX: python3）。
        # scripts/setup.bat 首次运行时会把探测结果写入此处。
        "python": "",
    },
    # Session legal-state behavior around Pan service Exit and startup.
    # Persisted in config.json so all browsers and server-side startup logic
    # share the same lifecycle policy.
    "session_lifecycle": {
        "exitStrategy": "ask",
        "startupPreference": "ask",
    },
    # 前端 App 设置（config.json 为单一真源，跨浏览器/会话一致）。
    # 由 GET/PUT /api/settings/ui 读写，前端 appSettingsStore 消费。
    "ui": {
        # 会话列表默认分组方式
        "defaultGroupBy": "none",
        # 是否显示侧栏 Session 分组循环按钮
        "showGroupBy": False,
        # 桌面端侧栏边缘的浮动折叠/展开把手（移动端不渲染；
        # 标题栏折叠按钮与折叠后导航栏的恢复按钮不受此设置影响）
        "showSidebarCollapseHandle": True,
        # 新建 Session 默认归入当前 Workspace
        "defaultNewSessionToCurrentWorkspace": True,
        # 是否显示 meta-agent（////by agent）消息
        "showMetaAgent": True,
        # 是否显示 task-agent（@@@@by agent）消息
        "showTaskAgent": True,
        # 是否显示 QQ（@@@@by qq）注入消息
        "showQQ": True,
        # 用户主动 Kill running/queued Worker 时是否向 manager 报告 error
        # （App Settings → Behavior；缺省/旧配置视为关闭）
        "reportWorkerKillErrors": False,
        # Behavior → Message auto force send：三类新入队消息是否自动复用
        # Force send 能力路由（system=Job 终态、ma=MA/管理器消息、
        # report=完成报告）。缺省三项全部关闭，保持既有排队行为。
        "sessionErrorBridge": True,
        "autoForceSend": {"system": False, "ma": False, "report": False},
        # 自动完成报告策略；summary 是独立策略，决定报告是否附带本轮输入
        # 正文的前 100 个 Unicode 字符（不调用模型）。四项来源开关默认全关，
        # 且不会继承插件的 auto_report_default。
        "autoReport": {"system": False, "ma": True, "user": False, "plugins": {},
                       "summary": {"system": False, "ma": False, "user": False, "plugins": {}}},
        # Terminal Behavior: explicit structured runtime classifications may
        # opt out of automatic manager reports. Missing entries preserve the
        # legacy report decision; history and terminal diagnostics are never
        # affected by this policy.
        "terminalBehavior": {"autoReportByErrorType": {}, "illegalByErrorType": []},
        # 是否通过 Toast 显示 Codex CLI 原生 warning
        "notifications": {
            "codexWarningToast": True,
            "lockerUnread": {"enabled": False, "system": False, "browser": False, "qqReport": False, "qqTargets": []},
            "newError": {"enabled": False, "system": False, "browser": False, "qqReport": False, "qqTargets": []},
            "completionBridge": {"system": True, "browser": False, "qqReport": False, "qqSubscribe": False, "qqTargets": []},
            # 全局未读记录策略（packages/core/unread_policy.py 的单一谓词）：
            # ["all"] 全部记录（旧配置默认）| ["none"] 不记录任何 Session |
            # ["bell-on"]/["bell-off"]/["pinned"] 的并集。空集合规范化为
            # ["none"]；bell-on 与 bell-off 互斥；all/none 独占。
            "unreadRecording": ["all"],
        },
    },
}


def illegal_queue_lock_behavior(config: dict | None = None) -> bool:
    """Return the global Illegal auto-lock policy with a safe legacy default."""
    if config is None:
        config = load_config()
    ui = config.get("ui") if isinstance(config, dict) else None
    behavior = ui.get("behavior") if isinstance(ui, dict) else None
    value = behavior.get("autoLockIllegalQueue") if isinstance(behavior, dict) else None
    return value is not False

COMPLETED_JOB_RETENTION_MIN_DAYS = 1
COMPLETED_JOB_RETENTION_MAX_DAYS = 36500
COMPLETED_JOB_RETENTION_DEFAULT = {"enabled": False, "days": None}
JOB_RETENTION_CONFIG_KEYS = {
    "completed": "completedRetention",
    "failed": "failedRetention",
    "timed_out": "timedOutRetention",
    "cancelled": "cancelledRetention",
    "logs": "logFileRetention",
}


def parse_retention_settings(section: object) -> tuple[dict, bool]:
    settings = dict(COMPLETED_JOB_RETENTION_DEFAULT)
    if not isinstance(section, dict):
        return settings, False
    valid = True
    if "enabled" in section:
        if type(section["enabled"]) is bool:
            settings["enabled"] = section["enabled"]
        else:
            valid = False
    if "days" in section:
        days = section["days"]
        if days is None:
            settings["days"] = None
        elif (type(days) is int
                and COMPLETED_JOB_RETENTION_MIN_DAYS <= days
                <= COMPLETED_JOB_RETENTION_MAX_DAYS):
            settings["days"] = days
        else:
            valid = False
    if not valid:
        settings["enabled"] = False
    return settings, valid


def job_retention_settings(config: dict | None = None) -> tuple[dict, dict[str, bool]]:
    """Return safe settings and per-rule validity for all Job/log retention."""
    if config is None:
        config = load_config()
    jobs = config.get("jobs", {}) if isinstance(config, dict) else None
    rules = {}
    validity = {}
    for rule, key in JOB_RETENTION_CONFIG_KEYS.items():
        section = jobs.get(key, {}) if isinstance(jobs, dict) else None
        rules[rule], validity[rule] = parse_retention_settings(section)
    return rules, validity


def completed_job_retention_settings(config: dict | None = None) -> tuple[dict, bool]:
    """Return safe retention settings and whether the persisted values are valid.

    Missing keys use the defaults for old config files. Explicitly malformed
    values are reported as invalid and resolve to safe defaults; in
    particular, malformed enable flags can never turn automatic deletion on.
    """
    if config is None:
        config = load_config()
    if not isinstance(config, dict):
        return dict(COMPLETED_JOB_RETENTION_DEFAULT), False
    jobs = config.get("jobs", {})
    if not isinstance(jobs, dict):
        return dict(COMPLETED_JOB_RETENTION_DEFAULT), False
    return parse_retention_settings(jobs.get("completedRetention", {}))


def _python_argv_from_value(value, source: str) -> tuple[list[str] | None, str | None]:
    """Normalize one configured Pan Python candidate without shell parsing."""
    if isinstance(value, str):
        command = value.strip()
        args: list[str] = []
    elif isinstance(value, dict):
        command = value.get("command")
        args = value.get("args", [])
        if not isinstance(command, str):
            return None, f"{source} command must be a non-empty string"
        if not isinstance(args, list) or not all(isinstance(arg, str) and arg for arg in args):
            return None, f"{source} args must be a string array"
        command = command.strip()
    elif isinstance(value, list):
        if not value or not all(isinstance(item, str) and item for item in value):
            return None, f"{source} must be a non-empty string or argv array"
        command, args = value[0].strip(), list(value[1:])
    else:
        return None, f"{source} must be a string or an argv array"

    if not command:
        return None, f"{source} command is empty"
    argv = [command, *args]
    # A path-looking value must point at a real executable entry.  Bare names
    # are resolved through PATH so `py`/`python` retain their launcher meaning.
    path_like = (
        Path(command).is_absolute()
        or "/" in command
        or "\\" in command
        or (len(command) > 1 and command[1] == ":")
        or command.lower().endswith((".exe", ".cmd", ".bat", ".com"))
    )
    if path_like:
        candidate = Path(command).expanduser()
        if not candidate.is_file():
            return None, f"{source} executable path is missing"
        if os.name == "nt" and candidate.suffix.lower() not in (".exe", ".com", ".cmd", ".bat"):
            return None, f"{source} path is not a Windows executable entry"
        if os.name != "nt" and not os.access(candidate, os.X_OK):
            return None, f"{source} executable path is not executable"
    elif shutil.which(command) is None:
        return None, f"{source} command is not available on PATH"
    return argv, None


def resolve_pan_python_argv() -> list[str]:
    """Resolve the argv prefix used to launch Pan-owned Python processes.

    Priority is config.json top-level ``python``, then ``PAN_PYTHON``, then
    ``sys.executable``.  Invalid configured candidates are never returned;
    they produce a source-only warning and the next candidate is tried.
    """
    configured = load_config().get("python")
    candidates = ((configured, "config.json python"),
                  (os.environ.get("PAN_PYTHON"), "PAN_PYTHON"))
    argv, _source = _resolve_pan_python_candidate(candidates)
    return argv or [sys.executable]


def _resolve_pan_python_candidate(candidates) -> tuple[list[str] | None, str | None]:
    for value, source in candidates:
        if value is None or (isinstance(value, str) and not value.strip()):
            continue
        argv, error = _python_argv_from_value(value, source)
        if argv is not None:
            return argv, source
        # Do not include the configured value: PAN_PYTHON/config may contain
        # paths or tokens that should not appear in logs or API responses.
        logging.getLogger(__name__).warning("Ignoring invalid %s (%s); trying next Pan Python", source, error)
    return None, None


def resolve_pan_python() -> str:
    """Return the command component of :func:`resolve_pan_python_argv`."""
    return resolve_pan_python_argv()[0]


def resolve_pan_python_info() -> dict[str, str | int]:
    """Return non-sensitive resolver metadata for diagnostics/reload APIs."""
    candidates = ((load_config().get("python"), "config.json"),
                  (os.environ.get("PAN_PYTHON"), "PAN_PYTHON"))
    argv, source = _resolve_pan_python_candidate(candidates)
    if argv is None:
        argv, source = [sys.executable], "sys.executable"
    return {"source": source, "argvLength": len(argv)}


def load_config() -> dict:
    """Load configuration from config.json, deep-merged with defaults."""
    if not CONFIG_FILE.exists():
        return copy.deepcopy(DEFAULT_CONFIG)
    with open(CONFIG_FILE, "r", encoding="utf-8") as f:
        user_config = json.load(f)
    return _deep_merge(DEFAULT_CONFIG, user_config)


def resolve_pan_api_url() -> str:
    """Resolve the loopback API URL used by Pan-owned MCP child processes.

    Keep the precedence aligned with Pan startup: an explicit API URL wins,
    followed by the selected runtime port, then config.json and the default.
    The launcher pins its resolved port into the main process environment so
    later worker respawns keep using the instance that is already running.
    """
    api_url = os.environ.get("PAN_API_URL")
    if api_url:
        return api_url

    port = os.environ.get("PAN_PORT")
    if port is None or not str(port).strip():
        port = load_config().get("port", DEFAULT_CONFIG["port"])
    try:
        port_number = int(port)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"Pan port must be an integer, got {port!r}") from exc
    if not 1 <= port_number <= 65535:
        raise ValueError(f"Pan port is outside the valid range: {port_number}")
    return f"http://127.0.0.1:{port_number}"


def _deep_merge(base: dict, override: dict) -> dict:
    """Recursively merge override into base, returning a new dict."""
    result = dict(base)
    for k, v in override.items():
        if k in result and isinstance(result[k], dict) and isinstance(v, dict):
            result[k] = _deep_merge(result[k], v)
        else:
            result[k] = v
    return result


def read_config_file() -> dict:
    """Read the raw on-disk config.json WITHOUT merging defaults.

    Returns {} when the file is missing or not a JSON object — callers that
    want to preserve the exact file contents while updating a single top-level
    key (e.g. the settings API) should read through here and write back with
    save_config().
    """
    if not CONFIG_FILE.exists():
        return {}
    try:
        with open(CONFIG_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
    except (json.JSONDecodeError, OSError):
        return {}
    return data if isinstance(data, dict) else {}


def save_config(config: dict) -> None:
    """Persist `config` to config.json atomically (tmp + os.replace).

    The dict is written exactly as given — pass a merged ``load_config()``
    result to materialize every default, or a raw on-disk dict (from
    ``read_config_file()``) to change only the keys you touched. Writing to a
    temp file then ``os.replace``-ing it in means a crash mid-write never
    corrupts config.json.
    """
    CONFIG_FILE.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = CONFIG_FILE.with_suffix(".json.tmp")
    tmp_path.write_text(
        json.dumps(config, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    for attempt in range(8):
        try:
            os.replace(tmp_path, CONFIG_FILE)
            break
        except PermissionError as exc:
            # Windows readers/scanners can briefly deny atomic replacement.
            # Bounded retries preserve the original candidate; ordinary POSIX
            # permission errors and persistent failures remain explicit.
            if getattr(exc, "winerror", None) not in {5, 32, 33} or attempt == 7:
                raise
            time.sleep(.01 * (attempt + 1))
