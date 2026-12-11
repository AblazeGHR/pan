"""Admission-only guard; historical argv remains available for owner detection."""
from pathlib import PurePosixPath


def reject(argv):
    for arg in argv:
        if (isinstance(arg, str) and PurePosixPath(arg.replace('\\', '/')).name.casefold()
                in {'codex_auto_rotate.py', 'codex_limit_rotate.py'}):
            raise ValueError('External rotation script retired; use CC Switch Bridge')
