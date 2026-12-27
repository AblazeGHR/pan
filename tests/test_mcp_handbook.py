"""Pan skill routing, live handbook and MCP discovery contracts."""

import asyncio
import json
import re
import ast
import sys
from pathlib import Path

import pytest

# Importing FastMCP requires the real optional environment.  A missing
# python-dotenv is an environment skip, never a product failure; do not shim
# the dependency because this file is meant to test the real MCP module.
pytest.importorskip("dotenv", reason="python-dotenv is required for FastMCP handbook tests")
pytest.importorskip("mcp", reason="FastMCP package is required for MCP handbook tests")

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import packages.mcp.server as mcp_server

PROJECT_ROOT = Path(__file__).resolve().parent.parent
SKILL_PATH = PROJECT_ROOT / "docs" / "skills" / "pan" / "SKILL.md"
MCP_SERVER_PATH = PROJECT_ROOT / "packages" / "mcp" / "server.py"

def _mcp_tool_names_from_ast() -> list[str]:
    """Return every top-level function currently decorated with @mcp.tool."""
    tree = ast.parse(MCP_SERVER_PATH.read_text(encoding="utf-8"), str(MCP_SERVER_PATH))
    names = []
    for node in tree.body:
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        for decorator in node.decorator_list:
            target = decorator.func if isinstance(decorator, ast.Call) else decorator
            if (
                isinstance(target, ast.Attribute)
                and isinstance(target.value, ast.Name)
                and target.value.id == "mcp"
                and target.attr == "tool"
            ):
                names.append(node.name)
                break
    return names


# Keep this inventory derived from the source registration decorators.  It
# automatically covers newly added tools instead of silently omitting them
# from handbook/docstring checks, and explicitly includes codex_quota.
TOOL_NAMES = _mcp_tool_names_from_ast()
TOOLS = tuple(getattr(mcp_server, name) for name in TOOL_NAMES)

from packages.mcp import handbook
from packages.plugins.mcp import create_server
from scripts.check_pan_skill_tools import listed_tools, source_tools


def test_reads_skill_file_single_source():
    result = mcp_server.pan_handbook()
    assert result["ok"] and result["name"] == "pan" and result["section"] == "start"
    assert result["path"] == str(SKILL_PATH)
    assert result["content"] == SKILL_PATH.read_text(encoding="utf-8")
    description = result["content"].splitlines()[2]
    for cue in ("调用 Pan 工具", "任务、报告或通知", "普通对话"):
        assert cue in description


@pytest.mark.parametrize("section", handbook.SECTIONS)
def test_all_topics_are_reachable_and_links_local(section):
    result = mcp_server.pan_handbook(section)
    assert result["ok"]
    path = Path(result["path"])
    assert path == SKILL_PATH.parent / handbook.SECTIONS[section]
    assert result["content"] == path.read_text(encoding="utf-8")
    if section != "start":
        entry = mcp_server.pan_handbook()["content"]
        assert f"`{section}`" in entry and f"({handbook.SECTIONS[section]})" in entry
    for link in re.findall(r"\]\(([^)]+)\)", result["content"]):
        if "://" not in link:
            resolved = (path.parent / link.split("#")[0]).resolve()
            assert resolved.is_relative_to(SKILL_PATH.parent) and resolved.is_file(), link
    for obsolete in ("订阅可用", "report_subscribe(", "轮询兜底", "monitor_workers.py",
                     "确认报告订阅", "订阅不可用", "订阅后派发", "轮询粒度"):
        assert obsolete not in result["content"]


@pytest.mark.parametrize("section", ["../ma", "SKILL.md", "/etc/passwd", "history", "cold-start-history",
                                    "references/ta.md", "C:/pan", "", None, ["ma"]])
def test_reject_unknown_sections(section):
    assert mcp_server.pan_handbook(section)["error"]["code"] == "unknown_section"


def test_host_override_is_live_and_does_not_mix_trees(monkeypatch, tmp_path):
    path = tmp_path / "SKILL.md"
    monkeypatch.setenv("PAN_SKILL_PATH", str(path))
    assert mcp_server.pan_handbook()["error"]["code"] == "skill_not_found"
    for text in ("first", "second"):
        path.write_text(text, encoding="utf-8")
        assert mcp_server.pan_handbook()["content"] == text
    assert mcp_server.pan_handbook("ma")["error"]["code"] == "skill_not_found"
    monkeypatch.setenv("PAN_SKILL_PATH", str(tmp_path / "secret.txt"))
    assert mcp_server.pan_handbook()["ok"] is False


def test_redirected_document_rejected(monkeypatch, tmp_path):
    path = tmp_path / "SKILL.md"
    path.write_text("original", encoding="utf-8")
    monkeypatch.setenv("PAN_SKILL_PATH", str(path))
    resolve = Path.resolve
    monkeypatch.setattr(Path, "resolve", lambda p, **kw: tmp_path / "other" if p == path else resolve(p, **kw))
    assert mcp_server.pan_handbook()["error"]["code"] == "skill_not_found"


def test_actual_tool_inventory_and_contracts():
    names = [tool.name for tool in asyncio.run(mcp_server.mcp.list_tools())]
    assert "codex_quota" in TOOL_NAMES
    assert {tool.__name__ for tool in TOOLS} == set(TOOL_NAMES)
    assert set(TOOL_NAMES) <= set(names)
    assert len(names) == len(set(names))
    assert sorted(names) == sorted(listed_tools()) == sorted(source_tools())
    assert "data/workdirs/<name>" in mcp_server.session_create.__doc__
    assert "////by agent" in mcp_server.worker_send.__doc__
    assert "batch-delete" in mcp_server.session_batch_delete.__doc__
    assert "roles=[]" in mcp_server.session_get.__doc__
    for tool in (mcp_server.agent_assign, mcp_server.worker_assign):
        assert "queued" in tool.__doc__ and "task_id" in tool.__doc__


@pytest.mark.parametrize("projection", ["direct", "native"])
def test_real_mcp_initialize_discovery_and_fallback(projection, monkeypatch):
    import anyio
    from mcp import ClientSession
    from mcp.shared.memory import create_client_server_memory_streams

    calls = []
    original = mcp_server.read_section

    def observe(section):
        calls.append(section)
        return original(section)

    monkeypatch.setattr(mcp_server, "read_section", observe)

    async def rpc(message):
        assert message["operation"] in {"list", "core_enabled"}
        return {"enabled": True, "tools": []}

    async def connect():
        server = (create_server("native", core=True, rpc=rpc) if projection == "native"
                  else mcp_server.mcp._mcp_server)
        async with create_client_server_memory_streams() as (client_io, server_io):
            async with anyio.create_task_group() as group:
                group.start_soon(server.run, *server_io, server.create_initialization_options())
                async with ClientSession(*client_io) as client:
                    info = await client.initialize()
                    assert info.instructions == handbook.PAN_SKILL_INSTRUCTIONS
                    for cue in ("即将调用 Pan 工具", "任务、报告或通知", "pan_handbook", "普通对话无需预读"):
                        assert cue in info.instructions
                    tools = (await client.list_tools()).tools
                    assert {tool.name for tool in tools} == set(listed_tools())
                    for tool in tools:
                        doc = tool.description or ""
                        if tool.name != "pan_handbook":
                            assert doc.count(handbook.PAN_SKILL_POINTER) == 1
                        if tool.name in ("agent_assign", "worker_assign", "session_create", "session_get"):
                            for old in ("/ws/agent", "worker.result", "session_delete", "report_subscribe", "轮询"):
                                assert old not in doc
                    assert not calls
                    for section in ("ma", "ta", "start"):
                        reply = await client.call_tool("pan_handbook", {} if section == "start" else {"section": section})
                        assert not reply.isError
                        data = reply.structuredContent or json.loads(reply.content[0].text)
                        assert data == original(section)
                    assert calls == ["ma", "ta", "start"]
                    calls.clear()
                group.cancel_scope.cancel()

    asyncio.run(connect())
    asyncio.run(connect())  # A reconnect gets the same instructions without a warm-up read.


@pytest.mark.parametrize("view", ["native", "gateway", "standalone"])
def test_non_core_connections_have_no_pan_instruction(view):
    server = create_server(view, plugin="sample", core=False)
    assert not server.create_initialization_options().instructions


def test_ma_retains_personal_responsibility_and_minimal_task_context():
    ma = mcp_server.pan_handbook("ma")["content"]
    ta = mcp_server.pan_handbook("ta")["content"]
    for term in ("MA 本人执行", "不得转派", "自包含", "看不到 MA", "禁止直接转发用户原话",
                 "删去仅约束 MA 的信息", "独立验收", "不覆盖用户修改", "自动投递",
                 "结束当前回合", "查历史", "用户问进度", "禁止为等报告", "静默本身"):
        assert term in ma
    assert ma.startswith("# MA 入口")
    assert ma.index("不得转派") < ma.index("## TA 选择与派发")
    assert "最终回复中交付一次" in ta and "无需再发" in ta


def test_handbook_needs_no_session_preset():
    assert "session-templates" not in handbook.SECTIONS
    for section in handbook.SECTIONS:
        text = mcp_server.pan_handbook(section)["content"]
        assert not re.search(r"模板|session[_ -]?templates?", text, re.I), section


def test_long_commands_trigger_jobs_before_tool_selection():
    entry = mcp_server.pan_handbook()["content"]
    description = entry.splitlines()[2]
    body = entry.split("---", 2)[2]
    for text in (description, body, handbook.PAN_SKILL_INSTRUCTIONS):
        for cue in ("预计超过三分钟的非交互式命令", "Shell", "选择执行工具前", "references/jobs.md"):
            assert cue in text
    for text in (body, handbook.PAN_SKILL_INSTRUCTIONS):
        assert 'pan_handbook(section="jobs")' in text
    for role in ("ma", "ta"):
        text = mcp_server.pan_handbook(role)["content"]
        assert "选择执行工具前" in text and "(jobs.md)" in text


def test_jobs_require_background_execution_and_event_driven_waiting():
    jobs = mcp_server.pan_handbook("jobs")["content"]
    assert "预计超过三分钟的非交互式命令，必须使用 `agent_background_start`" in jobs
    assert "优先使用 `agent_background_start`" not in jobs
    for cue in ("需要交互或实时观察", "前台工具", "短命令可直接执行", "等待原始终态通知",
                "禁止为等结果反复轮询", "sleep", "可以定向查询", "退出码", "进程树"):
        assert cue in jobs


def test_manager_entry_does_not_depend_on_the_index(monkeypatch, tmp_path):
    for cue in (handbook.PAN_SKILL_INSTRUCTIONS, handbook.PAN_SKILL_POINTER,
                mcp_server.pan_handbook()["content"]):
        assert "references/ma.md" in cue
        assert 'pan_handbook(section="ma")' in cue
    parent = tmp_path / "references"
    parent.mkdir()
    (parent / "ma.md").write_text("# MA 入口", encoding="utf-8")
    monkeypatch.setattr(handbook, "SKILL_ROOT", tmp_path)
    assert mcp_server.pan_handbook("ma")["content"] == "# MA 入口"
    assert mcp_server.pan_handbook()["ok"] is False
