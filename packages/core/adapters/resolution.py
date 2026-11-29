"""执行模式解析（adapter 声明的 ``execution_modes`` + Session ``output_mode``）。

Pan 现在的 Worker 只有一种执行方式：**stream**（常驻进程 + stdin/stdout，可带
MCP）。逐任务 spawn 短进程的 Oneshot 执行模式已彻底退役，因此本模块只做两件事：

- ``available_execution_modes``：adapter 声明的可用驱动方式（当前恒为
  ``["stream"]``），供 API/校验展示与拒绝退役值；
- ``resolve_execution_mode``：把持久化的历史配置解析成实际模式。历史 Session /
  模板里可能残留 ``adapter_config.output_mode == "oneshot"``，它不在可用模式内，
  因此**始终收敛到 stream**——旧配置继续可加载、按 stream 执行，不需要任何数据
  迁移。未知/非法值同样收敛到 stream。

退役记录见 ``docs/archive/oneshot-execution-retirement.md``。
"""

from __future__ import annotations

from .base import CliAdapter

STREAM = "stream"

# 退役的模式名。仅用于识别历史持久化值（解析时收敛到 stream、写入时拒绝），
# 不再对应任何实现。
RETIRED_ONESHOT = "oneshot"


def available_execution_modes(adapter: CliAdapter) -> list[str]:
    """Worker 可用的执行模式；当前恒为 ``["stream"]``。

    即使某个第三方 adapter 仍声明了退役模式，也不对外提供（不进入可选值）。
    """
    return [mode for mode in (getattr(adapter, "execution_modes", None) or [STREAM])
            if mode != RETIRED_ONESHOT]


def resolve_execution_mode(adapter: CliAdapter, s) -> str:
    """给定 adapter 与 Session，返回实际使用的执行模式（恒为 ``"stream"``）。

    保留显式请求的读取只为兼容历史持久化值：``output_mode`` 可能是
    ``"oneshot"``（退役）、``"stream"``、空或任意非法残留。退役/非法值一律
    收敛到 stream，因此旧 Session 与模板无需迁移即可继续加载和执行。
    """
    modes = available_execution_modes(adapter)
    if not modes:
        # 没有可用驱动方式的 adapter 无法承载 Worker；明确失败而不是静默选一个。
        raise ValueError("Adapter declares no usable execution mode")
    requested = ""
    if s is not None:
        ac = getattr(s, "adapter_config", None) or {}
        requested = ac.get("output_mode") or ""
    requested = str(requested).strip()
    if requested in modes:
        return requested
    return STREAM
