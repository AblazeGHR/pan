"""Start the shared isolated HTTP harness with only the AGY binary substituted."""

import os
from pathlib import Path
import sys

from packages.core.adapters.agy.adapter import AgyAdapter
from packages.core import session
from tests.support.isolated_http_server import main


fixture = str(Path(__file__).with_name("agy_fake_cli.py").resolve())
root = Path(os.environ["AGY_FIXTURE_ROOT"])
os.environ["PAN_E2E_FAKE_CLI"] = str(Path(__file__).with_name("fake_stream_cli.py").resolve())


def fake_command(self):
    if (root / "missing").exists():
        return [str(root / "missing-agy")]
    return [sys._base_executable, str(root / "old") if (root / "old").exists() else fixture]


AgyAdapter.resolved_cli_argv = fake_command

from packages.web import server

server._ALLOWED_WORKDIR_ROOTS = [root]
replace_metadata = session._replace_session_metadata


def replace_synthetic_metadata(source, target):
    if (root / "native-fail-save").exists():
        raise OSError("synthetic metadata publication failure")
    return replace_metadata(source, target)


session._replace_session_metadata = replace_synthetic_metadata
main()
