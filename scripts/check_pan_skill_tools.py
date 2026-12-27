"""Check that the Pan skill lists every registered Pan MCP tool.

This is intentionally stdlib-only and derives the authoritative set from
the registration modules rather than maintaining a second hand-written list.
"""

from __future__ import annotations

import ast
import pathlib
import re
import sys


ROOT = pathlib.Path(__file__).resolve().parents[1]
SOURCES = [ROOT / "packages" / "mcp" / name for name in ("server.py", "terminal_tools.py")]
CATALOG = ROOT / "docs" / "skills" / "pan" / "references" / "tools.md"


def source_tools() -> list[str]:
    names = []
    for source in SOURCES:
        tree = ast.parse(source.read_text(encoding="utf-8"), filename=str(source))
        for node in ast.walk(tree):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and any(
                isinstance(decorator, ast.Call) and ast.unparse(decorator.func) == "mcp.tool"
                for decorator in node.decorator_list
            ):
                names.append(node.name)
    return names


def listed_tools() -> list[str]:
    return re.findall(r"`([a-z][a-z0-9_]*)`", CATALOG.read_text(encoding="utf-8"))


def main() -> int:
    actual, listed = source_tools(), listed_tools()
    missing, extra = sorted(set(actual) - set(listed)), sorted(set(listed) - set(actual))
    if not actual or missing or extra or len(set(actual)) != len(actual) or len(set(listed)) != len(listed):
        print(f"FAIL: missing={missing}, extra={extra}, registered={len(actual)}, listed={len(listed)}")
        return 1
    print(f"PASS: {len(actual)} unique core tools match the catalog")
    return 0


if __name__ == "__main__":
    sys.exit(main())
