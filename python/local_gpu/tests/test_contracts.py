"""Edge cases from the hostile test round (track A, tester 1), kept as regression tests.

Hostile tester 1 (track A photo analysis): cross-file contract checks and the claim SQL under concurrency.

Run with the local worker venv (it has clipcart_core and clipcart_local):
  %LOCALAPPDATA%\\clipcart\\venv-gpu-a\\Scripts\\python.exe -m pytest <this dir> -p no:cacheprovider
DB tests need CLIPCART_ENV_FILE; they use their own e2e-h1p-* user and delete it afterwards.
"""

from __future__ import annotations

import json
import re
import threading
import time
import uuid
from pathlib import Path

import numpy as np
import pytest
import yaml

WT = Path(__file__).resolve().parents[3]
WEB = WT / "apps" / "web"
OPENAPI = yaml.safe_load((WT / "docs" / "api" / "openapi.yaml").read_text(encoding="utf-8"))


def _ts_tuple(text: str, name: str) -> list[str]:
    m = re.search(rf"{name}\s*=\s*\[(.*?)\]", text, re.S)
    assert m, name
    return re.findall(r'"([a-z_]+)"', m.group(1))


# ------------------------------------------------------------------------- enum contract (A8)
def test_reject_reasons_identical_in_core_db_schema_api_types_openapi_and_migration():
    from clipcart_core.photo_analysis import REJECT_REASONS

    schema_ts = (WEB / "src" / "db" / "schema.ts").read_text(encoding="utf-8")
    api_types = (WEB / "src" / "lib" / "api-types.ts").read_text(encoding="utf-8")
    m = re.search(r"export type RejectReason\s*=(.*?);", api_types, re.S)
    union = re.findall(r'"([a-z_]+)"', m.group(1))
    oa = [v for v in OPENAPI["components"]["schemas"]["Photo"]["properties"]["rejectReason"]["enum"] if v is not None]
    # The newest migration that (re)defines the CHECK is the one the DB runs (0003, widened by 0013 for too_small).
    migs = sorted(p for p in (WEB / "src" / "db" / "migrations").glob("*.sql")
                  if "character_photos_reject_reason_check" in p.read_text(encoding="utf-8"))
    mig = migs[-1].read_text(encoding="utf-8")
    check = re.search(r"reject_reason\"? IN\s*\((.*?)\)", mig, re.S | re.I)
    in_db = re.findall(r"'([a-z_]+)'", check.group(1))
    # Every reason has a label and a fix in the UI (lib/ui-config/photo-status.ts REJECT_TEXT).
    status_ts = (WEB / "src" / "lib" / "ui-config" / "photo-status.ts").read_text(encoding="utf-8")
    block = re.search(r"REJECT_TEXT[^=]*=\s*\{(.*?)\n\};", status_ts, re.S)
    labelled = re.findall(r"^\s+([a-z_]+): \{", block.group(1), re.M)
    want = sorted(REJECT_REASONS)
    assert sorted(labelled) == want
    assert sorted(_ts_tuple(schema_ts, "REJECT_REASONS")) == want
    assert sorted(union) == want
    assert sorted(oa) == want
    assert sorted(in_db) == want
    assert all(re.fullmatch(r"[a-z]+(_[a-z]+)*", r) for r in REJECT_REASONS)  # D15 snake_case


def test_reference_rule_a7_is_the_same_text_in_worker_and_web():
    from clipcart_local import db

    ts = (WEB / "src" / "server" / "photo-analysis.ts").read_text(encoding="utf-8")
    assert f'REFERENCE_WHERE_SQL = "{db.REFERENCE_WHERE}"' in ts
    assert f'REFERENCE_ORDER_SQL = "{db.REFERENCE_ORDER}"' in ts
    assert db.REFERENCE_ORDER == "quality DESC NULLS LAST, created_at, id"
    assert "role <> 'holdout'" in db.REFERENCE_WHERE and "status = 'accepted'" in db.REFERENCE_WHERE


def test_openapi_analyze_endpoint_declares_the_planned_contract():
    op = OPENAPI["paths"]["/api/v1/characters/{characterId}/photos/analyze"]["post"]
    assert set(op["responses"]) >= {"202", "401", "404", "422", "429"}
    assert op["requestBody"]["required"] is False
    ids = op["requestBody"]["content"]["application/json"]["schema"]["properties"]["photoIds"]
    schemas_ts = (WEB / "src" / "lib" / "schemas.ts").read_text(encoding="utf-8")
    max_photos = int(re.search(r"MAX_PHOTOS_PER_CHARACTER = (\d+)", schemas_ts).group(1))
    assert (ids["minItems"], ids["maxItems"]) == (1, max_photos)
    ok = op["responses"]["202"]["content"]["application/json"]["schema"]
    assert set(ok["required"]) == {"jobId", "photos"}


def test_openapi_complete_description_says_up_to_5_holdouts_n_div_4():
    desc = OPENAPI["paths"]["/api/v1/characters/{characterId}/photos/complete"]["post"]["description"]
    assert "up to 5" in desc and "n // 4" in desc


def test_openapi_character_readiness_and_photo_fields_match_plan():
    ch = OPENAPI["components"]["schemas"]["Character"]["properties"]
    assert "holdout" in ch["photos"]["properties"]
    r = ch["readiness"]["properties"]
    assert {"referencePhotoId", "state", "canUseInstantId", "canTrainLora", "readyLoraId"} <= set(r)
    assert r["state"]["enum"] == ["analyzing", "ready", "needs_photos"]
    ph = OPENAPI["components"]["schemas"]["Photo"]["properties"]
    assert {"analysis", "isReference", "analysisError"} <= set(ph)
    assert set(ph["analysis"]["properties"]) == {"detScore", "faceSize", "sharpness", "pose", "quality"}


# ---------------------------------------------------------------- worker accepts web payloads
def test_worker_accepts_every_payload_shape_the_web_enqueues():
    from clipcart_local.analyze import parse_payload

    cid = str(uuid.uuid4())
    pid = str(uuid.uuid4())
    for reason in ("upload", "delete", "reanalyze", "backfill"):
        assert parse_payload({"characterId": cid, "reason": reason})[2] is None
    # zod z.uuid() accepts upper case, the web stores the ids as sent
    out = parse_payload({"characterId": cid, "reason": "reanalyze", "photoIds": [pid.upper()]})
    assert out[2] is None and out[1] == [pid]
    # the migration's backfill payload: characterId as text, no photoIds
    assert parse_payload({"characterId": cid.upper(), "reason": "backfill"})[0] == cid


def test_worker_accepts_a_web_merged_payload_with_more_than_100_photo_ids():
    """enqueueAnalysis merges photoIds into the waiting job without a bound (uploads + deletes while it
    waits). The worker must not turn that into a final VALIDATION failure (PLAN §6: no stuck photos)."""
    from clipcart_local.analyze import parse_payload

    ids = [str(uuid.uuid4()) for _ in range(120)]
    _, got, err = parse_payload({"characterId": str(uuid.uuid4()), "reason": "upload", "photoIds": ids})
    assert err is None, err
    assert got == ids


@pytest.mark.parametrize(
    "payload",
    [
        None,
        [],
        "x",
        {},
        {"characterId": 5},
        {"characterId": "not-a-uuid"},
        {"characterId": str(uuid.UUID(int=1)), "reason": "bogus"},
        {"characterId": str(uuid.UUID(int=1)), "photoIds": "abc"},
        {"characterId": str(uuid.UUID(int=1)), "photoIds": [1]},
        {"characterId": str(uuid.UUID(int=1)), "photoIds": ["nope"]},
    ],
)
def test_bad_payload_is_a_final_validation_failure_not_a_retry(payload):
    """PLAN §3.1 / §6: 'A bad payload is a final VALIDATION failure' (no retry forever)."""
    from clipcart_local.analyze import invalid_payload_failure, parse_payload

    _, _, err = parse_payload(payload)
    assert err is not None
    f = invalid_payload_failure(err)
    assert f.code == "VALIDATION_FAILED"
    assert f.retryable is False


# --------------------------------------------------------------------- pgvector codec (PLAN §3)
def test_to_vec_refuses_wrong_dims_nan_and_unnormalized_and_round_trips():
    from clipcart_local.photos_db import from_vec, to_vec

    rng = np.random.default_rng(1)
    v = rng.normal(size=512)
    v /= np.linalg.norm(v)
    back = from_vec(to_vec(v))
    assert back.shape == (512,) and abs(float(np.linalg.norm(back)) - 1) < 1e-4
    for bad in (v[:511], np.append(v, 0.0), v * 2, np.full(512, np.nan), np.zeros(512)):
        with pytest.raises(ValueError):
            to_vec(bad)
    w = v.copy()
    w[3] = np.inf
    with pytest.raises(ValueError):
        to_vec(w)
    for txt in ("[]", "[1,2,3]", "1,2", "[" + ",".join(["nan"] * 512) + "]"):
        with pytest.raises(ValueError):
            from_vec(txt)


# ------------------------------------------------------------------------- claim SQL on the DB
@pytest.fixture
def world():
    from clipcart_local import db
    from clipcart_local.config import Settings

    try:
        settings = Settings.from_env()
    except SystemExit as exc:
        pytest.skip(f"no env: {exc}")
    conn = db.connect(settings.database_url)
    ts = int(time.time() * 1000)
    w = {"conn": conn, "url": settings.database_url, "users": [], "jobs": [], "ts": ts}

    def new_user(tag: str) -> tuple[str, str, str]:
        uid = f"h1p-{tag}-{ts}-{uuid.uuid4().hex[:6]}"
        email = f"e2e-h1p-{tag}-{ts}-{uuid.uuid4().hex[:6]}@test.clipcart.local"
        conn.execute('INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) '
                     "VALUES (%s, 'H1 py', %s, false, now(), now())", (uid, email))
        w["users"].append(uid)
        cid = conn.execute("INSERT INTO characters (user_id, name, consent_version, consent_accepted_at) "
                           "VALUES (%s, %s, 'h1', now()) RETURNING id", (uid, f"h1p-{tag}-{ts}")).fetchone()["id"]
        return uid, email, str(cid)

    def add_job(cid: str) -> str:
        jid = conn.execute("INSERT INTO jobs (type, payload, request_id) VALUES ('analyze_photos', %s::jsonb, 'h1p') "
                           "RETURNING id", (json.dumps({"characterId": cid, "reason": "upload"}),)).fetchone()["id"]
        w["jobs"].append(jid)
        return str(jid)

    w["new_user"] = new_user
    w["add_job"] = add_job
    try:
        yield w
    finally:
        for jid in w["jobs"]:
            conn.execute("DELETE FROM jobs WHERE id = %s", (jid,))
        for uid in w["users"]:
            conn.execute('DELETE FROM "user" WHERE id = %s', (uid,))
        conn.close()


def _repo(w, name: str, email_like: str):
    from clipcart_local import db

    return db.PgRepo(db.connect(w["url"]), f"h1p-test:{name}", types=("analyze_photos",), email_like=email_like)


@pytest.mark.integration
def test_claim_holds_back_a_second_job_of_a_character_with_a_running_job(world):
    w = world
    _, email, cid = w["new_user"]("seq")
    j1, j2 = w["add_job"](cid), w["add_job"](cid)
    r1, r2 = _repo(w, "1", email), _repo(w, "2", email)
    try:
        first = r1.claim()
        assert first is not None and str(first["id"]) == j1  # oldest first
        assert r2.claim() is None  # A3: same character, one running
        w["conn"].execute("UPDATE jobs SET status = 'done' WHERE id = %s", (j1,))
        again = r2.claim()
        assert again is not None and str(again["id"]) == j2
    finally:
        r1.conn.close()
        r2.conn.close()


@pytest.mark.integration
def test_claim_email_filter_never_takes_another_users_job(world):
    w = world
    _, email_a, cid_a = w["new_user"]("fa")
    _, email_b, _ = w["new_user"]("fb")
    w["add_job"](cid_a)
    rb = _repo(w, "b", email_b)
    try:
        assert rb.claim() is None
    finally:
        rb.conn.close()


@pytest.mark.integration
@pytest.mark.parametrize("attempt", range(4))
def test_two_workers_claiming_at_the_same_instant_get_at_most_one_job_per_character(world, attempt):
    """PLAN §5: '2 PgRepos claiming concurrently get only one job per character' (A3)."""
    w = world
    _, email, cid = w["new_user"](f"race{attempt}")
    w["add_job"](cid)
    w["add_job"](cid)
    repos = [_repo(w, f"r{i}", email) for i in range(2)]
    barrier = threading.Barrier(2)
    got: list = [None, None]

    def go(i: int) -> None:
        barrier.wait()
        got[i] = repos[i].claim()

    threads = [threading.Thread(target=go, args=(i,)) for i in range(2)]
    try:
        for t in threads:
            t.start()
        for t in threads:
            t.join(30)
        claimed = [g for g in got if g is not None]
        running = w["conn"].execute(
            "SELECT count(*) AS n FROM jobs WHERE status = 'running' AND payload->>'characterId' = %s", (cid,)
        ).fetchone()["n"]
        assert len(claimed) <= 1 and running <= 1, f"claimed {len(claimed)} jobs of one character at once"
    finally:
        for r in repos:
            r.conn.close()
