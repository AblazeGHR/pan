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

read_catalog = AgyAdapter.catalog


def expiring_catalog(self, **kwargs):
    if not (root / "catalog-single-read").exists():
        return read_catalog(self, **kwargs)
    entered = root / "catalog-single-read-used"
    assert not entered.exists(), "This save attempted a second directory read"
    entered.touch()
    directory = read_catalog(self, **kwargs)
    # A concurrent reload or TTL expiry can drop the cache after read and
    # before validation. The request must use its own returned directory.
    self.invalidate_models_cache()
    return directory


AgyAdapter.catalog = expiring_catalog

from packages.web import server

server._ALLOWED_WORKDIR_ROOTS = [root]
replace_metadata = session._replace_session_metadata


def replace_synthetic_metadata(source, target):
    if (root / "native-fail-save").exists():
        raise OSError("synthetic metadata publication failure")
    return replace_metadata(source, target)


session._replace_session_metadata = replace_synthetic_metadata
main()
