"""Read the versioned Pan skill through a fixed, public document catalog."""

import os
from pathlib import Path


SKILL_ROOT = Path(__file__).resolve().parents[2] / "docs" / "skills" / "pan"
SECTIONS = {
    "start": "SKILL.md",
    "ma": "references/ma.md",
    "ta": "references/ta.md",
    "sessions": "references/sessions.md",
    "jobs": "references/jobs.md",
    "cards": "references/cards.md",
    "handoff": "references/handoff.md",
    "http-api": "references/http-api.md",
    "ws-protocol": "references/ws-protocol.md",
    "obligations": "references/obligations.md",
    "user-guide": "references/user-guide.md",
    "tools": "references/tools.md",
    "maintenance": "references/maintenance.md",
}

PAN_SKILL_INSTRUCTIONS = (
    "即将调用 Pan 工具，或收到 Pan 任务、报告或通知时，先读本地 Pan skill 对应入口。"
    'MA 直接读 references/ma.md，缺失时先用 pan_handbook(section="ma")。'
    "TA 读 references/ta.md，其他情况查 SKILL.md，缺失时用 pan_handbook。"
    "预计超过三分钟的非交互式命令，即使原计划使用 Shell，也要在选择执行工具前先读 references/jobs.md，"
    '缺失时用 pan_handbook(section="jobs")。'
    "普通对话无需预读，读取手册本身不递归触发。\n"
    "Before using a Pan tool or handling a Pan task, report or notice, read the local Pan skill. "
    'Managers start at references/ma.md or pan_handbook(section="ma") if missing. '
    "For non-interactive commands expected to exceed three minutes, even in a shell, "
    'read references/jobs.md or pan_handbook(section="jobs") before choosing a tool. '
    "Ordinary conversation needs no preload. Handbook reads are exempt."
)
PAN_SKILL_POINTER = (
    '调用前读 Pan skill。MA 直接读 references/ma.md，缺失时用 pan_handbook(section="ma")。'
    " Read the Pan skill before use, or pan_handbook if missing."
)


def read_section(section: str) -> dict:
    relative = SECTIONS.get(section) if isinstance(section, str) else None
    if relative is None:
        return {"ok": False, "error": {"code": "unknown_section", "message": "Unknown handbook section."}}

    # Only the host sets the entry location. Tool input never supplies a path.
    configured = os.environ.get("PAN_SKILL_PATH")
    root = SKILL_ROOT
    if configured:
        entry = Path(configured).absolute()
        if entry.name != "SKILL.md":
            return _unavailable()
        # A configured installation can live beneath a shared skills junction.
        try:
            root = entry.parent.resolve(strict=True)
        except (OSError, RuntimeError, ValueError):
            return _unavailable()
    elif not root.exists():
        root = Path(__file__).resolve().parents[2] / ".codebuddy" / "skills" / "pan"
    path = root / relative
    try:
        # A fixed selector alone does not constrain a symlink or directory junction.
        if path.resolve(strict=True) != path or not path.is_file():
            return _unavailable()
        content = path.read_text(encoding="utf-8")
    except (OSError, RuntimeError, UnicodeError):
        return _unavailable()
    return {"ok": True, "name": "pan", "section": section, "path": str(path), "content": content}


def _unavailable() -> dict:
    return {"ok": False, "error": {"code": "skill_not_found", "message": "Handbook section is unavailable."}}
