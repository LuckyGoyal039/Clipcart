"""Contracts the sweeper shares with other code (text checks, no DB):
- the overdue rule is a verbatim copy of the Modal sweep's (SQL text, code, reason, message, 30 minutes);
- the stuck-job writes are the same as PgRepo.reset_stale's;
- the orphan key patterns match every key the app and the workers write.
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

from clipcart_local import policy
from clipcart_local import sweeper as S
from clipcart_local import sweeper_sql as Q

PYTHON_DIR = Path(__file__).resolve().parents[2]
WORKER_SRC = PYTHON_DIR / "worker" / "src"
if str(WORKER_SRC) not in sys.path:
    sys.path.insert(0, str(WORKER_SRC))
REPO = PYTHON_DIR.parent
DB_PY = PYTHON_DIR / "local_gpu" / "src" / "clipcart_local" / "db.py"
STORAGE_TS = REPO / "apps" / "web" / "src" / "server" / "storage.ts"


def norm(sql: str) -> str:
    return " ".join(sql.split())


def test_overdue_sql_is_identical_to_modal():
    from clipcart_worker.cloud import constants, queue_sql

    assert norm(Q.FAIL_OVERDUE_JOBS_SQL) == norm(queue_sql.FAIL_OVERDUE_JOBS_SQL)
    assert norm(Q.FAIL_OVERDUE_GENERATIONS_SQL) == norm(queue_sql.FAIL_OVERDUE_GENERATIONS_SQL)
    assert Q.QUEUE_TIMEOUT_CODE == queue_sql.QUEUE_TIMEOUT_CODE
    assert Q.QUEUE_TIMEOUT_REASON == queue_sql.QUEUE_TIMEOUT_REASON
    assert Q.QUEUE_TIMEOUT_MESSAGE == queue_sql.QUEUE_TIMEOUT_MESSAGE
    assert Q.QUEUE_TIMEOUT_MIN == constants.QUEUE_TIMEOUT_MIN == 30


def test_reset_writes_match_pgrepo_reset_stale():
    db_text = DB_PY.read_text(encoding="utf-8")
    assert Q.WORKER_LOST_ERROR in db_text and Q.WORKER_LOST_ERROR in Q.STUCK_SQL and Q.WORKER_LOST_ERROR in Q.STUCK_SQL_NO_HB
    assert Q.WORKER_LOST_MESSAGE in db_text and Q.WORKER_LOST_MESSAGE in Q.FAIL_GENERATION_SQL
    # the SET list of reset_stale, word for word
    m = re.search(r"UPDATE jobs SET(\s+status = CASE.*?)WHERE status = 'running' AND type", db_text, re.S)
    assert m is not None
    assert norm(m.group(1)) in norm(Q.STUCK_SQL)
    # both generation writes, as the concatenated Python strings in db.py
    flat = re.sub(r'"\s*\n\s*"', "", db_text)
    assert Q.REQUEUE_GENERATION_SQL in flat
    assert Q.FAIL_GENERATION_SQL in flat


def test_stuck_rule_scope():
    for sql in (Q.STUCK_SQL, Q.STUCK_SQL_NO_HB):
        n = norm(sql)
        assert "j.type = 'generate'" in n
        assert "NOT LIKE 'modal:%%'" in n
        assert "j.locked_by <> %(me)s" in n
        assert "FOR UPDATE OF j SKIP LOCKED" in n
        assert "COALESCE(g.updated_at, j.locked_at) < now() - interval '10 minutes'" in n  # progress guard
    assert "h.last_seen_at < now() - interval '120 seconds'" in norm(Q.STUCK_SQL)
    assert "interval '90 minutes'" in norm(Q.STUCK_SQL)


def test_pending_upload_rules_only_touch_pending_upload():
    assert "status = 'pending_upload'" in Q.PENDING_UPLOADS_SQL and "interval '1 day'" in Q.PENDING_UPLOADS_SQL
    assert "status = 'pending_upload'" in Q.DELETE_PENDING_UPLOAD_SQL


def test_key_patterns_match_the_writers():
    user, char, gen, photo = "AbCdEf123456XYZ", "11111111-1111-4111-8111-111111111111", \
        "22222222-2222-4222-8222-222222222222", "33333333-3333-4333-8333-333333333333"
    # the GPU workers (policy.image_key / thumb_key)
    for i in range(4):
        assert S.parse_key(policy.image_key(user, char, gen, i))[0] == "generation"
        assert S.parse_key(policy.thumb_key(user, char, gen, i))[0] == "generation"
    # ... and for a generation with no character (plain text-to-image): u/{uid}/gen/{gid}/..., no char part
    for i in range(4):
        for key in (policy.image_key(user, None, gen, i), policy.thumb_key(user, None, gen, i)):
            assert key.startswith(f"u/{user}/gen/{gen}/")
            kind, parts = S.parse_key(key)
            assert kind == "generation" and parts["gen"] == gen and "char" not in parts
    # the web app (keys.photo in storage.ts) for every content type it accepts
    ts = STORAGE_TS.read_text(encoding="utf-8")
    assert "photo: (userId: string, characterId: string, photoId: string, contentType: string) =>" in ts
    assert "`u/${userId}/c/${characterId}/photos/${photoId}.${EXT_BY_TYPE[contentType] ?? \"bin\"}`" in ts
    for ext in ("jpg", "png", "webp", "bin"):
        assert S.parse_key(f"u/{user}/c/{char}/photos/{photo}.{ext}")[0] == "photo"
    # Track A's analysis thumbnails: u/{uid}/c/{cid}/photos/{pid}-thumb.webp
    assert S.parse_key(f"u/{user}/c/{char}/photos/{photo}-thumb.webp")[0] == "photo"



def test_generation_prefix_matches_the_web():
    """keys.generationPrefix in storage.ts (used to delete a generation's files) has both layouts the worker writes."""
    ts = STORAGE_TS.read_text(encoding="utf-8")
    assert "generationPrefix: (userId: string, characterId: string | null, generationId: string) =>" in ts
    assert "characterId ? `u/${userId}/c/${characterId}/gen/${generationId}/` : `u/${userId}/gen/${generationId}/`" in ts
    user, char, gen = "AbCdEf123456XYZ", "11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"
    assert policy.image_key(user, char, gen, 0).startswith(f"u/{user}/c/{char}/gen/{gen}/")
    assert policy.image_key(user, None, gen, 0).startswith(f"u/{user}/gen/{gen}/")
