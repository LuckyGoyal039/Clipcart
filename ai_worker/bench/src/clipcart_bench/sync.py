"""Copy a finished (or paused) run from the local ledger to Neon and object storage.

Never during a run: only this command touches the network. Rules:
  - subjects with consent scope `local` (and dev subjects) produce NO row, NO object and nothing in
    the public summary;
  - `public-numbers` subjects get rows without image keys; only `public-images` subjects' images
    and thumbnails are uploaded (PUT only: ingress is free, nothing is ever read back, so no egress);
  - the database part is ONE transaction: upsert the run (its id is a uuid5 of name + config hash,
    so a re-sync hits the same row), then REPLACE its results (delete, insert in batches of 200), so a
    consent withdrawn or narrowed since the last sync removes those rows and image_count always
    equals the stored rows; afterwards objects that are no longer allowed are deleted from storage;
  - a published run is never rewritten (unpublish first);
  - a run name that already exists with ANOTHER config hash is refused.
A failed sync never changes the local run; run it again.
"""

from __future__ import annotations

import json
import re
import uuid
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any, Final, Protocol

from clipcart_bench.config import RunConfig
from clipcart_bench.ledger import Ledger, read_state, write_json_atomic
from clipcart_bench.store import narrower
from clipcart_bench.subjects import allows_images, allows_rows

BATCH: Final[int] = 200
PREFIX: Final[str] = "bench"
NAMESPACE: Final[uuid.UUID] = uuid.UUID("6f1c2b7e-3c1a-4f7e-9a51-0c1ab5e1c0de")
SYNCED_FILE: Final[str] = "synced-objects.json"
_SCHEMA: Final[re.Pattern[str]] = re.compile(r"^[a-z_][a-z0-9_]{0,62}$")

RESULT_COLS: Final[tuple[str, ...]] = (
    "run_id", "subject_code", "subject_kind", "prompt_id", "prompt_category", "base_model", "face_method", "seed",
    "status", "error_code", "storage_key", "thumb_key", "face_detected", "identity_pass", "arcface_score",
    "arcface_ref_score", "sface_score", "clip_score", "face_pose", "kps_dist", "pose_copy", "run_ms", "cost_usd",
)

RUN_SQL: Final[str] = """
INSERT INTO eval_runs (id, name, mode, status, git_commit, git_dirty, prompt_set_version, subject_set, calibration,
                       config, config_sha256, gpu_type, cost_basis, image_count, failed_count, total_cost_usd, summary,
                       notes, started_at, finished_at)
VALUES (%(id)s::uuid, %(name)s, %(mode)s, %(status)s, %(git_commit)s, %(git_dirty)s, %(prompt_set_version)s,
        %(subject_set)s, %(calibration)s::jsonb, %(config)s::jsonb, %(config_sha256)s, %(gpu_type)s, %(cost_basis)s,
        %(image_count)s, %(failed_count)s, %(total_cost_usd)s::numeric, %(summary)s::jsonb, %(notes)s,
        COALESCE(%(started_at)s::timestamptz, now()), %(finished_at)s::timestamptz)
ON CONFLICT (name) DO UPDATE SET status = EXCLUDED.status, image_count = EXCLUDED.image_count,
    failed_count = EXCLUDED.failed_count, total_cost_usd = EXCLUDED.total_cost_usd, summary = EXCLUDED.summary,
    finished_at = EXCLUDED.finished_at
  WHERE eval_runs.config_sha256 = EXCLUDED.config_sha256 AND eval_runs.id = EXCLUDED.id AND NOT eval_runs.published
RETURNING id
"""

_CASTS: Final[dict[str, str]] = {"run_id": "::uuid", "face_pose": "::jsonb", "cost_usd": "::numeric"}
RESULT_SQL: Final[str] = (
    f"INSERT INTO eval_results ({', '.join(RESULT_COLS)}) "
    f"VALUES ({', '.join('%s' + _CASTS.get(c, '') for c in RESULT_COLS)}) "
    "ON CONFLICT (run_id, subject_code, prompt_id, base_model, face_method, seed) DO NOTHING"
)


class SyncError(Exception):
    pass


class Storage(Protocol):
    def put(self, key: str, data: bytes, content_type: str) -> None: ...

    def delete(self, key: str) -> None: ...


DELETE_RESULTS_SQL: Final[str] = "DELETE FROM eval_results WHERE run_id = %s::uuid"


def run_uuid(name: str, config_sha256: str) -> str:
    return str(uuid.uuid5(NAMESPACE, f"{name}|{config_sha256}"))


def object_keys(run_id: str, rec: Mapping[str, Any]) -> tuple[str, str]:
    base = f"{PREFIX}/{run_id}/{rec['subject']}/{rec['faceMethod']}/{rec['promptId']}-{int(rec['seed'])}"
    return f"{base}.webp", f"{base}-thumb.webp"


def _scope(rec: Mapping[str, Any], subjects: Mapping[str, Mapping[str, Any]]) -> str:
    """The stricter of the run-time scope and today's scope (a consent can only shrink)."""
    meta = subjects.get(rec["subject"], {})
    if meta.get("kind") not in ("synthetic", "consented") or meta.get("devOnly"):
        return "local"
    return narrower(rec.get("scope", "local"), meta.get("scope", "local"))


def apply_current_scopes(run_dir: Path, scopes_now: Mapping[str, str] | None) -> None:
    """Narrow the run's recorded scopes to what the manifests and consent records allow TODAY (a
    withdrawn or edited consent removes the subject from everything public). Never widens."""
    if scopes_now is None:
        return
    p = Path(run_dir) / "meta.json"
    meta = json.loads(p.read_text(encoding="utf-8"))
    for code, m in meta["subjects"].items():
        m["scope"] = narrower(m.get("scope", "local"), scopes_now.get(code, "local"))
    write_json_atomic(p, meta)


def plan_sync(run_dir: Path, scopes_now: Mapping[str, str] | None = None) -> dict[str, Any]:
    """Everything sync will write, computed locally (no network). Used by sync and by tests."""
    apply_current_scopes(run_dir, scopes_now)
    from clipcart_bench.cli import write_summaries  # local import: cli imports heavy optional bits lazily

    state = read_state(run_dir)
    if state is None:
        raise SyncError(f"no run in {run_dir}")
    meta = json.loads((Path(run_dir) / "meta.json").read_text(encoding="utf-8"))
    conf = RunConfig.model_validate(state["config"])
    rid = run_uuid(conf.name, state["configSha256"])
    recs = Ledger(run_dir).load()
    subjects = meta["subjects"]
    rows: list[tuple[Any, ...]] = []
    uploads: list[tuple[str, str]] = []  # (local relative path, key)
    for r in sorted(recs.values(), key=lambda x: x["key"]):
        scope = _scope(r, subjects)
        if not allows_rows(scope):
            continue
        key = thumb = None
        if r["status"] == "succeeded" and allows_images(scope) and r.get("image"):
            key, thumb = object_keys(rid, r)
            uploads += [(r["image"], key), (r["thumb"], thumb)]
        rows.append((
            rid, r["subject"], subjects[r["subject"]]["kind"], r["promptId"], r["category"], r["baseModel"],
            r["faceMethod"], int(r["seed"]), r["status"], r.get("errorCode"), key, thumb, bool(r.get("faceDetected")),
            bool(r.get("identityPass")), r.get("arcface"), r.get("arcfaceRef"), r.get("sface"), r.get("clip"),
            json.dumps(r["facePose"]) if r.get("facePose") is not None else None, r.get("kpsDist"), r.get("poseCopy"),
            int(r.get("runMs") or 0), f"{float(r.get('costUsd') or 0):.6f}",
        ))
    summary = write_summaries(run_dir, run_id=rid)["public"]
    run = {
        "id": rid, "name": conf.name, "mode": conf.mode, "status": state["status"], "git_commit": conf.git_commit,
        "git_dirty": conf.git_dirty, "prompt_set_version": conf.prompt_set_version, "subject_set": conf.subject_set,
        "calibration": json.dumps(meta["threshold"], sort_keys=True), "config": json.dumps(summary["config"],
                                                                                         sort_keys=True),
        "config_sha256": state["configSha256"], "gpu_type": str(state.get("gpuType", "")),
        "cost_basis": str(state.get("costBasis", "")), "image_count": len(rows),
        "failed_count": sum(1 for x in rows if x[8] == "failed"),
        "total_cost_usd": f"{sum(float(x[22]) for x in rows):.4f}",
        "summary": json.dumps(summary, sort_keys=True) if state["status"] == "done" else None,
        "notes": "; ".join(conf.notes) or None, "started_at": state.get("createdAt"),
        "finished_at": state.get("finishedAt"),
    }
    return {"run": run, "rows": rows, "uploads": uploads, "summary": summary}


def sync_run(conn: Any, storage: Storage | None, run_dir: Path, *, schema: str = "public", batch: int = BATCH,
             scopes_now: Mapping[str, str] | None = None) -> dict[str, Any]:
    if not _SCHEMA.match(schema):
        raise SyncError("bad schema name")
    p = plan_sync(run_dir, scopes_now)
    run_dir = Path(run_dir)
    done_path = run_dir / SYNCED_FILE
    done: set[str] = set(json.loads(done_path.read_text())) if done_path.exists() else set()
    put = 0
    if storage is not None:
        for rel, key in p["uploads"]:
            if key in done:
                continue
            storage.put(key, (run_dir / rel).read_bytes(), "image/webp")
            done.add(key)
            put += 1
            if put % 20 == 0:
                write_json_atomic(done_path, sorted(done))
        write_json_atomic(done_path, sorted(done))
    with conn.transaction():
        cur = conn.cursor()
        cur.execute(f"SET LOCAL search_path TO {schema}, public")
        cur.execute(RUN_SQL, p["run"])
        got = cur.fetchone()
        if got is None:
            raise SyncError(f"run {p['run']['name']} exists with another config, or is already published")
        # Replace the run's rows: a subject whose consent was withdrawn or narrowed since the last
        # sync loses its rows (or its image keys), and image_count always equals the stored rows.
        cur.execute(DELETE_RESULTS_SQL, (p["run"]["id"],))
        for i in range(0, len(p["rows"]), batch):
            cur.executemany(RESULT_SQL, p["rows"][i : i + batch])
    removed = 0
    if storage is not None:
        # objects uploaded earlier that are no longer allowed (consent withdrawn or narrowed)
        keep = {key for _rel, key in p["uploads"]}
        for key in sorted(done - keep):
            storage.delete(key)
            done.discard(key)
            removed += 1
        write_json_atomic(done_path, sorted(done))
    return {"runId": p["run"]["id"], "rows": len(p["rows"]), "uploaded": put, "removed": removed,
            "objects": len(p["uploads"]), "status": p["run"]["status"]}


def connect_from_env(schema: str | None = None) -> tuple[Any, Any]:  # pragma: no cover - network
    """psycopg connection + S3 storage from CLIPCART_ENV_FILE (values are never printed)."""
    import psycopg
    from clipcart_local.config import Settings
    from clipcart_local.storage import S3Storage

    s = Settings.from_env()
    conn = psycopg.connect(s.database_url, connect_timeout=20, autocommit=True)
    return conn, S3Storage.from_settings(s)


def sync_from_env(run_dir: Path, *, schema: str = "public") -> dict[str, Any]:  # pragma: no cover - network
    from clipcart_bench.cli import scopes_today

    conn, storage = connect_from_env()
    try:
        return sync_run(conn, storage, run_dir, schema=schema, scopes_now=scopes_today())
    finally:
        conn.close()


def delete_runs(conn: Any, prefix: str, *, schema: str = "public") -> int:
    """Cleanup for tests and e2e: delete runs whose name starts with `prefix` (results cascade)."""
    if not _SCHEMA.match(schema) or not re.match(r"^[a-z0-9-]{3,}$", prefix):
        raise SyncError("bad schema or prefix")
    with conn.transaction():
        cur = conn.cursor()
        cur.execute(f"SET LOCAL search_path TO {schema}, public")
        cur.execute("DELETE FROM eval_runs WHERE name LIKE %s", (prefix + "%",))
        return int(cur.rowcount or 0)


__all__: Sequence[str] = ("sync_run", "plan_sync", "run_uuid", "object_keys", "delete_runs", "SyncError")
