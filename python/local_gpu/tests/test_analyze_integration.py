"""Real analyze_photos run on the CPU: dev DB + object storage + real face models (opt-in: -m integration).

Inserts a tagged test user (worker-test-analyze-<ts>@test.clipcart.local), a character and three
uploaded photos (fixture A, A mirrored, fixture B), runs
`clipcart-local-worker --types analyze_photos --once --job-id <job>` as a subprocess (no CUDA,
no SDXL, so it never competes with a running GPU worker), checks statuses, roles, arcface_ref and
thumbnails, then deletes every row and object it created (also on failure).
"""

from __future__ import annotations

import io
import json
import os
import subprocess
import sys
import time
import uuid
from pathlib import Path

import pytest
from PIL import Image

from test_integration import insert

pytestmark = [pytest.mark.integration, pytest.mark.timeout(900)]

FIXTURES = Path(__file__).resolve().parents[2] / "core" / "tests" / "fixtures"
LOCAL_GPU = Path(__file__).resolve().parents[1]


def _png(im: Image.Image) -> bytes:
    buf = io.BytesIO()
    im.save(buf, format="PNG")
    return buf.getvalue()


@pytest.fixture
def world():
    from clipcart_local import db
    from clipcart_local.config import Settings
    from clipcart_local.storage import S3Storage

    settings = Settings.from_env()
    conn = db.connect(settings.database_url)
    if db.PgRepo(conn, "integration-test").missing_tables():
        pytest.skip("tables missing")
    if conn.execute("SELECT to_regclass('public.character_photos') IS NOT NULL AND EXISTS (SELECT 1 FROM "
                    "information_schema.columns WHERE table_name='character_photos' AND column_name='analysis') AS ok"
                    ).fetchone()["ok"] is not True:
        pytest.skip("migration 0003 (photo analysis columns) not applied")
    storage = S3Storage.from_settings(settings)
    ts = int(time.time())
    w = {"conn": conn, "storage": storage, "keys": [], "jobs": [], "ts": ts,
         "user_id": f"worker-test-analyze-{ts}-{uuid.uuid4().hex[:8]}",
         "email": f"worker-test-analyze-{ts}-{uuid.uuid4().hex[:6]}@test.clipcart.local"}
    insert(conn, "public", "user", {"id": w["user_id"], "name": "Analyze Test", "email": w["email"]})
    char = insert(conn, "public", "characters", {"user_id": w["user_id"], "name": f"analyze-test-{ts}",
                                                 "consent_version": "worker-test", "consent_accepted_at": "now()"})
    w["cid"] = char["id"]
    try:
        yield w
    finally:
        for k in w["keys"]:
            try:
                storage.delete(k)
            except Exception:  # noqa: BLE001
                pass
        for jid in w["jobs"]:
            conn.execute("DELETE FROM jobs WHERE id = %s", (jid,))
        conn.execute('DELETE FROM "user" WHERE id = %s', (w["user_id"],))  # cascades to characters and photos
        left = conn.execute("SELECT count(*) AS n FROM characters WHERE user_id = %s", (w["user_id"],)).fetchone()
        conn.close()
        assert left["n"] == 0


def _add_photo(w, data: bytes, minute: int) -> uuid.UUID:
    pid = uuid.uuid4()
    key = f"u/{w['user_id']}/c/{w['cid']}/photos/{pid}.png"
    w["storage"].put(key, data, "image/png")
    w["keys"] += [key, f"u/{w['user_id']}/c/{w['cid']}/photos/{pid}-thumb.webp"]
    w["conn"].execute(
        "INSERT INTO character_photos (id, character_id, storage_key, content_type, size_bytes, status, created_at) "
        "VALUES (%s, %s, %s, 'image/png', %s, 'uploaded', now() + make_interval(secs => %s))",
        (pid, w["cid"], key, len(data), minute),
    )
    return pid


def _add_job(w, payload: dict) -> uuid.UUID:
    row = w["conn"].execute(
        "INSERT INTO jobs (type, payload, request_id) VALUES ('analyze_photos', %s::jsonb, %s) RETURNING id",
        (json.dumps(payload), f"worker-test-{w['ts']}"),
    ).fetchone()
    w["jobs"].append(row["id"])
    return row["id"]


def test_real_cpu_analysis_end_to_end(world):
    w = world
    a = Image.open(FIXTURES / "synthetic_face_a.webp").convert("RGB")
    b = Image.open(FIXTURES / "synthetic_face_b.webp").convert("RGB")
    pa = _add_photo(w, _png(a), 0)
    pm = _add_photo(w, _png(a.transpose(Image.Transpose.FLIP_LEFT_RIGHT)), 1)
    pb = _add_photo(w, _png(b), 2)
    jid = _add_job(w, {"characterId": str(w["cid"]), "reason": "upload"})

    cmd = [sys.executable, "-m", "clipcart_local.worker", "--types", "analyze_photos", "--once", "--no-wait-tables",
           "--job-id", str(jid)]
    t0 = time.time()
    proc = subprocess.run(cmd, cwd=LOCAL_GPU, env=dict(os.environ), capture_output=True, text=True, timeout=600)
    tail = "\n".join(proc.stderr.splitlines()[-12:])
    assert proc.returncode == 0, f"worker exited {proc.returncode}:\n{tail}"
    assert "no_cuda" not in proc.stderr and "SdxlInstantIdEngine" not in proc.stderr

    conn = w["conn"]
    rows = {r["id"]: r for r in conn.execute(
        "SELECT id, status, reject_reason, role, quality, analysis, arcface_embedding IS NOT NULL AS emb, analyzed_at "
        "FROM character_photos WHERE character_id = %s", (w["cid"],)).fetchall()}
    job = conn.execute("SELECT * FROM jobs WHERE id = %s", (jid,)).fetchone()
    assert job["status"] == "done", f"{job['status']} {job['last_error']}\n{tail}"
    assert (rows[pa]["status"], rows[pa]["role"]) == ("accepted", "train")
    assert (rows[pm]["status"], rows[pm]["role"]) == ("accepted", "train")
    assert (rows[pb]["status"], rows[pb]["reject_reason"], rows[pb]["role"]) == ("rejected", "different_person", "unassigned")
    for p in (pa, pm):
        assert rows[p]["emb"] and rows[p]["quality"] > 0 and rows[p]["analyzed_at"] is not None
        head = w["storage"].head(rows[p]["analysis"]["thumbKey"])
        assert head["ContentType"] == "image/webp" and head["ContentLength"] > 0
    ref = conn.execute("SELECT arcface_ref IS NOT NULL AS ok, vector_norm(arcface_ref) AS n FROM characters WHERE id = %s",
                       (w["cid"],)).fetchone()
    assert ref["ok"] and abs(ref["n"] - 1.0) < 1e-3
    r = job["result"]
    assert (r["analyzed"], r["accepted"], r["rejected"]) == (3, 2, 1) and r["referencePhotoId"] in (str(pa), str(pm))
    print(json.dumps({"wallS": round(time.time() - t0, 1), "result": r}))


def test_one_running_analyze_job_per_character(world):
    from clipcart_local import db
    from clipcart_local.config import Settings

    w = world
    j1 = _add_job(w, {"characterId": str(w["cid"]), "reason": "upload"})
    j2 = _add_job(w, {"characterId": str(w["cid"]), "reason": "upload"})
    url = Settings.from_env().database_url
    r1 = db.PgRepo(db.connect(url), "integration-test:1", types=("analyze_photos",), email_like=w["email"])
    r2 = db.PgRepo(db.connect(url), "integration-test:2", types=("analyze_photos",), email_like=w["email"])
    try:
        first = r1.claim()
        assert first is not None and first["id"] in (j1, j2)
        assert r2.claim() is None  # the other waiting job of the same character is held back
        r1.release(first, None)
        again = r2.claim()
        assert again is not None
        r2.release(again, None)
        # another user's jobs are never claimed through the email filter
        other = db.PgRepo(db.connect(url), "integration-test:3", types=("analyze_photos",), email_like="nobody@nowhere.invalid")
        assert other.claim() is None
        other.conn.close()
    finally:
        r1.conn.close()
        r2.conn.close()
