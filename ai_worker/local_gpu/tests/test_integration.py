"""ONE real end-to-end run: dev DB + object storage + the laptop GPU (opt-in: `pytest -m integration`).

Inserts a tagged test user/character/photo/generation/job (email worker-test-<ts>@test.clipcart.local),
uploads fixture A as the photo, runs `clipcart-local-worker --once` as a subprocess, asserts the
generation succeeded with an image + thumbnail in storage and an ArcFace score, then deletes every
test row and object (also on failure).

CLIPCART_TEST_SCHEMA=worker_scratch runs it against a throwaway schema instead of public (only
used while the web app's migration had not created the tables yet).
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time
import uuid
from pathlib import Path
from typing import Any

import pytest

pytestmark = [pytest.mark.integration, pytest.mark.timeout(1800)]

FIXTURE_A = Path(__file__).resolve().parents[2] / "core" / "tests" / "fixtures" / "synthetic_face_a.webp"
LOCAL_GPU = Path(__file__).resolve().parents[1]


def _fill_value(col: str, dtype: str) -> Any:
    if dtype == "boolean":
        return False
    if dtype.startswith("timestamp") or dtype == "date":
        return "now()"
    if dtype in ("integer", "smallint", "bigint", "numeric", "real", "double precision"):
        return 0
    if dtype in ("json", "jsonb"):
        return "{}"
    return f"worker-test-{col}"


def insert(conn: Any, schema: str, table: str, values: dict[str, Any]) -> dict[str, Any]:
    """INSERT with the given values; any other NOT NULL column without a default gets a harmless value
    (the web app's Drizzle schema may have columns the design doc does not list)."""
    cols = conn.execute(
        """SELECT column_name, data_type FROM information_schema.columns
            WHERE table_schema = %s AND table_name = %s AND is_nullable = 'NO' AND column_default IS NULL
              AND is_generated = 'NEVER' AND identity_generation IS NULL""",
        (schema, table),
    ).fetchall()
    vals = dict(values)
    for c in cols:
        if c["column_name"] not in vals:
            vals[c["column_name"]] = _fill_value(c["column_name"], c["data_type"])
    names = list(vals)
    placeholders = ["now()" if vals[n] == "now()" else "%s" for n in names]
    params = [vals[n] for n in names if vals[n] != "now()"]
    sql = f'INSERT INTO "{schema}"."{table}" ({", ".join(f"{chr(34)}{n}{chr(34)}" for n in names)}) ' \
          f'VALUES ({", ".join(placeholders)}) RETURNING *'
    return conn.execute(sql, params).fetchone()


def test_real_job_end_to_end_on_the_gpu():
    from clipcart_local import db
    from clipcart_local.config import Settings
    from clipcart_local.storage import S3Storage

    schema = os.environ.get("CLIPCART_TEST_SCHEMA", "public")
    settings = Settings.from_env()
    conn = db.connect(settings.database_url)
    repo = db.PgRepo(conn, "integration-test", schema)
    missing = repo.missing_tables()
    if missing:
        pytest.skip(f"tables missing in schema {schema}: {missing}")
    user_table_ok = conn.execute("SELECT to_regclass(%s) AS r", (f'"{schema}"."user"',)).fetchone()["r"]
    assert user_table_ok, 'Better Auth "user" table is missing'

    storage = S3Storage.from_settings(settings)
    ts = int(time.time())
    user_id = f"worker-test-{ts}-{uuid.uuid4().hex[:8]}"
    keys: list[str] = []
    job_id = None
    try:
        insert(conn, schema, "user", {"id": user_id, "name": "Worker Test", "email": f"worker-test-{ts}@test.clipcart.local"})
        char = insert(conn, schema, "characters", {
            "user_id": user_id, "name": f"worker-test-{ts}", "consent_version": "worker-test",
            "consent_accepted_at": "now()",
        })
        cid = char["id"]
        photo_id = uuid.uuid4()
        photo_key = f"u/{user_id}/c/{cid}/photos/{photo_id}.webp"
        data = FIXTURE_A.read_bytes()
        storage.put(photo_key, data, "image/webp")
        keys.append(photo_key)
        insert(conn, schema, "character_photos", {
            "id": photo_id, "character_id": cid, "storage_key": photo_key, "content_type": "image/webp",
            "size_bytes": len(data), "status": "uploaded",
        })
        gen = insert(conn, schema, "generations", {
            "user_id": user_id, "character_id": cid, "base_model": "sdxl", "face_method": "instantid",
            "prompt": "portrait photo of a person in a park, natural light", "num_images": 1, "seed": 42,
            "settings": json.dumps({"steps": 20, "guidanceScale": 5, "width": 768, "height": 768,
                                    "identityStrength": 0.8}),
            "status": "queued", "stage": "queued", "progress": 0,
        })
        gid = gen["id"]
        keys += [f"u/{user_id}/c/{cid}/gen/{gid}/0.webp", f"u/{user_id}/c/{cid}/gen/{gid}/0-thumb.webp"]
        job = insert(conn, schema, "jobs", {"type": "generate", "status": "waiting",
                                             "payload": json.dumps({"generationId": str(gid)}),
                                             "request_id": f"worker-test-{ts}"})
        job_id = job["id"]

        env = dict(os.environ)
        cmd = [sys.executable, "-m", "clipcart_local.worker", "--once", "--no-wait-tables", "--job-id", str(job_id)]
        if schema != "public":
            cmd += ["--schema", schema]
        t0 = time.time()
        proc = subprocess.run(cmd, cwd=LOCAL_GPU, env=env, capture_output=True, text=True, timeout=1500)
        wall = time.time() - t0
        tail = "\n".join(proc.stderr.splitlines()[-15:])
        assert proc.returncode == 0, f"worker exited {proc.returncode}:\n{tail}"

        g = conn.execute(f'SELECT * FROM "{schema}".generations WHERE id = %s', (gid,)).fetchone()
        j = conn.execute(f'SELECT * FROM "{schema}".jobs WHERE id = %s', (job_id,)).fetchone()
        img = conn.execute(f'SELECT * FROM "{schema}".generation_images WHERE generation_id = %s', (gid,)).fetchone()
        assert g["status"] == "succeeded", f"{g['status']} {g['error_code']} {g['error_message']}\n{tail}"
        assert (g["stage"], g["progress"], g["gpu_type"]) == ("done", 100, "RTX 4050 (local)")
        assert float(g["cost_usd"]) == 0 and g["run_ms"] > 0 and g["cold_start_ms"] > 0
        assert g["started_at"] is not None and g["completed_at"] is not None
        assert j["status"] == "done" and j["finished_at"] is not None and j["attempts"] == 1
        assert img is not None and img["position"] == 0 and img["seed"] == 42
        assert (img["width"], img["height"]) == (768, 768)
        assert img["storage_key"] == keys[1] and img["thumb_key"] == keys[2]
        assert img["face_detected"] is True and img["arcface_score"] is not None
        for k in keys[1:]:
            head = storage.head(k)
            assert head["ContentType"] == "image/webp" and head["ContentLength"] > 0
            assert "max-age" in (head["CacheControl"] or "")
        print(json.dumps({"wallS": round(wall, 1), "runMs": g["run_ms"], "coldStartMs": g["cold_start_ms"],
                          "arcface": img["arcface_score"], "diagnostics": (j["result"] or {}).get("diagnostics")}))
    finally:
        for k in keys:
            try:
                storage.delete(k)
            except Exception:  # noqa: BLE001
                pass
        if job_id is not None:
            conn.execute(f'DELETE FROM "{schema}".jobs WHERE id = %s', (job_id,))
        conn.execute(f'DELETE FROM "{schema}"."user" WHERE id = %s', (user_id,))  # cascades to the rest
        left = conn.execute(f'SELECT count(*) AS n FROM "{schema}".characters WHERE user_id = %s', (user_id,)).fetchone()
        conn.close()
        assert left["n"] == 0
