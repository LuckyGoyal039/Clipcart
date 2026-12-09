"""Dry run (rolled back) of the sweeper's stuck_videos step; prints the job ids it WOULD reset as JSON.

Never applies anything and never prints connection details.
"""

from __future__ import annotations

import json

from clipcart_local import db
from clipcart_local.config import Settings
from clipcart_local.sweeper import SweepRepo

settings = Settings.from_env(None)
repo = SweepRepo(db.connect(settings.database_url), me="hv2-probe")
try:
    rows = repo.reset_stuck_videos(apply=False)
    print(json.dumps({"ids": [str(r["id"]) for r in rows], "status": {str(r["id"]): r["status"] for r in rows}}))
finally:
    repo.close()
