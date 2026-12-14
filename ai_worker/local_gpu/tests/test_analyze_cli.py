"""Edge cases from the hostile test round (track A, tester 3), kept as regression tests.

Hostile tester 3: the real CPU analyzer CLI (`clipcart-local-worker --types analyze_photos --once`) against the dev
DB and the real object store, with hostile photos. CPU only (no CUDA, no SDXL), restricted to this tester's user
(--user-email-like e2e-h3-%@test.clipcart.local) and to the one job it inserts (--job-id). Everything it creates
(user, character, photos, job, objects, thumbnails) is deleted at the end.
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

WORKTREE = Path(__file__).resolve().parents[3]
FIXTURES = WORKTREE / "ai_worker" / "core" / "tests" / "fixtures"

pytestmark = [pytest.mark.integration, pytest.mark.timeout(900)]

LOCAL_GPU = WORKTREE / "ai_worker" / "local_gpu"


def enc(im, fmt="PNG", **kw) -> bytes:
    buf = io.BytesIO()
    im.save(buf, format=fmt, **kw)
    return buf.getvalue()


class World(dict):
    def __repr__(self) -> str:  # never show the DB URL / clients in a failure report
        return f"World(uid={self.get('uid')!r})"


@pytest.fixture
def world():
    from clipcart_local import db
    from clipcart_local.config import Settings
    from clipcart_local.storage import S3Storage

    s = Settings.from_env()
    conn = db.connect(s.database_url)
    ts = int(time.time() * 1000)
    w = World(conn=conn, storage=S3Storage.from_settings(s), uid=f"e2e-h3-{ts}", email=f"e2e-h3-{ts}@test.clipcart.local",
              keys=[], jobs=[])
    conn.execute('INSERT INTO "user" (id, name, email) VALUES (%s, %s, %s)', (w["uid"], "H3 cli", w["email"]))
    w["cid"] = str(conn.execute(
        "INSERT INTO characters (user_id, name, consent_version, consent_accepted_at) VALUES (%s, 'h3-cli', 'h3', now()) "
        "RETURNING id", (w["uid"],)).fetchone()["id"])
    try:
        yield w
    finally:
        for k in w["keys"]:
            try:
                w["storage"].delete(k)
            except Exception:  # noqa: BLE001
                pass
        conn.execute("DELETE FROM jobs WHERE payload->>'characterId' = %s", (w["cid"],))
        conn.execute('DELETE FROM "user" WHERE id = %s', (w["uid"],))
        conn.close()


def add(w, minute: int, data: bytes | None) -> str:
    pid = str(uuid.uuid4())
    key = f"u/{w['uid']}/c/{w['cid']}/photos/{pid}.png"
    if data is not None:
        w["storage"].put(key, data, "image/png")
    w["keys"] += [key, f"u/{w['uid']}/c/{w['cid']}/photos/{pid}-thumb.webp"]
    w["conn"].execute(
        "INSERT INTO character_photos (id, character_id, storage_key, content_type, size_bytes, status, created_at) "
        "VALUES (%s, %s, %s, 'image/png', %s, 'uploaded', now() + make_interval(secs => %s))",
        (pid, w["cid"], key, max(1, len(data or b"x")), minute))
    return pid


def run_worker(w, jid) -> subprocess.CompletedProcess:
    cmd = [sys.executable, "-m", "clipcart_local.worker", "--types", "analyze_photos", "--once", "--no-wait-tables",
           "--user-email-like", "e2e-h3-%@test.clipcart.local", "--job-id", str(jid)]
    return subprocess.run(cmd, cwd=LOCAL_GPU, env=dict(os.environ), capture_output=True, text=True, timeout=600)


def test_real_cpu_analyzer_on_hostile_uploads(world):
    """Plan §1 rules + §3.3 on the real stack: a real 404 from the object store is `unreadable` (a fact, not a retry),
    corrupt bytes are `unreadable`, an EXIF-rotated phone photo is accepted (§5), two side-by-side faces are
    multiple_faces, a flat image is no_face, a re-encoded copy is a duplicate (§1.2), a different person is
    different_person; thumbnails exist as WebP (A9); job done with the §3.5 result; arcface_ref norm 1;
    the CPU analyzer never touched CUDA/SDXL (A10)."""
    w = world
    A = Image.open(FIXTURES / "synthetic_face_a.webp").convert("RGB")
    B = Image.open(FIXTURES / "synthetic_face_b.webp").convert("RGB")
    rot = A.transpose(Image.Transpose.ROTATE_90)
    exif = Image.Exif()
    exif[0x0112] = 6
    good_jpeg = enc(A, "JPEG", quality=90)
    ids = {
        "a": add(w, 0, enc(A)),
        "a_exif": add(w, 1, enc(rot, "JPEG", quality=92, exif=exif.tobytes())),
        "a_mirror": add(w, 2, enc(A.transpose(Image.Transpose.FLIP_LEFT_RIGHT))),
        "b": add(w, 3, enc(B)),
        "two": add(w, 4, enc(Image.fromarray(__import__("numpy").concatenate(
            [__import__("numpy").asarray(A), __import__("numpy").asarray(B.resize(A.size))], axis=1)))),
        "flat": add(w, 5, enc(Image.new("RGB", (600, 600), (120, 120, 120)))),
        "corrupt": add(w, 6, good_jpeg[: len(good_jpeg) // 3]),
        "missing": add(w, 7, None),
    }
    jid = w["conn"].execute(
        "INSERT INTO jobs (type, payload, request_id) VALUES ('analyze_photos', %s::jsonb, 'h3-cli') RETURNING id",
        (json.dumps({"characterId": w["cid"], "reason": "upload"}),)).fetchone()["id"]
    proc = run_worker(w, jid)
    tail = "\n".join(proc.stderr.splitlines()[-8:])
    assert proc.returncode == 0, tail
    assert "no_cuda" not in proc.stderr and "SdxlInstantIdEngine" not in proc.stderr
    rows = {str(r["id"]): r for r in w["conn"].execute(
        "SELECT id, status, reject_reason, role, analysis FROM character_photos WHERE character_id = %s", (w["cid"],))}
    got = {k: (rows[v]["status"], rows[v]["reject_reason"]) for k, v in ids.items()}
    job = w["conn"].execute("SELECT status, result, last_error FROM jobs WHERE id = %s", (jid,)).fetchone()
    assert job["status"] == "done", (job["status"], job["last_error"], tail)
    assert got["a"] == ("accepted", None)
    assert got["a_mirror"][0] == "accepted" or got["a_mirror"] == ("rejected", "duplicate")
    assert got["a_exif"] == ("rejected", "duplicate"), got  # same pixels as A once EXIF-transposed
    assert got["b"] == ("rejected", "different_person")
    assert got["two"] == ("rejected", "multiple_faces")
    assert got["flat"] == ("rejected", "no_face")
    assert got["corrupt"] == ("rejected", "unreadable")
    assert got["missing"] == ("rejected", "unreadable")
    r = job["result"]
    assert r["analyzed"] == 8 and r["referencePhotoId"] in (ids["a"], ids["a_mirror"])
    for k in ("a", "a_mirror", "b", "flat"):
        tk = rows[ids[k]]["analysis"].get("thumbKey")
        assert tk, k
        head = w["storage"].head(tk)
        assert head["ContentType"] == "image/webp" and 0 < head["ContentLength"] < 60_000
    assert "thumbKey" not in rows[ids["missing"]]["analysis"]
    n = w["conn"].execute("SELECT vector_norm(arcface_ref) AS n FROM characters WHERE id = %s", (w["cid"],)).fetchone()["n"]
    assert abs(n - 1.0) < 1e-4
