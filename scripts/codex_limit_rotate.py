#!/usr/bin/env python3
"""Compatibility entry point for the plugin-owned rotation implementation."""
import sys
from pathlib import Path

if __name__ == '__main__':
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    from packages.cc_switch_bridge.rotation import main
    raise SystemExit(main())
else:
    from packages.cc_switch_bridge import rotation
    sys.modules[__name__] = rotation
