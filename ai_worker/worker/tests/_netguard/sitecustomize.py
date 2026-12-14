"""Loaded automatically by Python in T1 subprocesses (this directory is put first on PYTHONPATH).

Installs the same socket guard as the in-process tests, and at exit prints a marker line on stderr
if anything tried to reach the network, so the parent test can fail on it.
"""

import atexit
import os
import sys

if os.environ.get("CLIPCART_NETGUARD") == "1":
    sys.path.insert(0, os.environ["CLIPCART_NETGUARD_DIR"])
    import netguard

    netguard.install()

    def _report() -> None:
        if netguard.attempts:
            sys.stderr.write("CLIPCART-NETGUARD-BLOCKED " + repr(netguard.attempts[:5]) + "\n")

    atexit.register(_report)
