"""Sync to the database and object storage, and publishing, with a fake connection and fake S3."""

from __future__ import annotations

import json
from contextlib import contextmanager
from pathlib import Path

import pytest

from clipcart_bench import publish, sync
from clipcart_bench.ledger import read_state, write_json_atomic


class FakeCursor:
    def __init__(self, conn):
        self.conn = conn
        self.rowcount = 1

    def execute(self, sql, params=None):
        self.conn.log.append(("execute", sql, params))
        self.rowcount = self.conn.rowcount

    def executemany(self, sql, rows):
        self.conn.log.append(("executemany", sql, list(rows)))

    def fetchone(self):
        return self.conn.fetch


class FakeConn:
    def __init__(self, fetch=("id",), rowcount=1):
        self.log, self.transactions, self.fetch, self.rowcount = [], 0, fetch, rowcount

    @contextmanager
    def transaction(self):
        self.transactions += 1
        self.log.append(("begin",))
        yield
        self.log.append(("commit",))

    def cursor(self):
        return FakeCursor(self)


class FakeS3:
    def __init__(self):
        self.puts = []

    def put(self, key, data, content_type):
        assert content_type == "image/webp" and data[:4] == b"RIFF"
        self.puts.append(key)


@pytest.fixture(scope="module")
def run3_template(tmp_path_factory, bench_set):
    """A finished fake run, made once: 3 subjects x closeup/profile x 1 seed x 2 methods = 12 images."""
    import benchcli

    tmp = tmp_path_factory.mktemp("run3")
    with pytest.MonkeyPatch.context() as mp:
        b = benchcli.make_bench(mp, tmp, bench_set)
        assert b.main(["run", "--mode", "smoke", "--name", "e2e-bench-sync", "--no-warmup",
                       "--subjects", "S01", "S02", "S03"]) == 0
    return b.home / "runs" / "e2e-bench-sync"


@pytest.fixture
def run3(run3_template, tmp_path):
    import shutil

    d = tmp_path / "e2e-bench-sync"
    shutil.copytree(run3_template, d)
    return d


def set_meta(run_dir: Path, code: str, **kw):
    p = run_dir / "meta.json"
    meta = json.loads(p.read_text())
    meta["subjects"][code].update(kw)
    write_json_atomic(p, meta)


def as_quick(run_dir: Path, dirty=False):
    st = read_state(run_dir)
    st["config"]["mode"] = "quick"
    st["config"]["git_dirty"] = dirty
    write_json_atomic(run_dir / "run.json", st)


# ------------------------------------------------------------------ sync
def test_sync_is_one_transaction_and_idempotent(run3):
    conn, s3 = FakeConn(), FakeS3()
    res = sync.sync_run(conn, s3, run3, batch=5)
    assert conn.transactions == 1 and res["rows"] == 12 and res["uploaded"] == 24
    rid = sync.run_uuid("e2e-bench-sync", read_state(run3)["configSha256"])
    assert res["runId"] == rid
    assert all(k.startswith(f"bench/{rid}/") for k in s3.puts) and len(set(s3.puts)) == 24
    kinds = [x[0] for x in conn.log]
    assert kinds[0] == "begin" and kinds[-1] == "commit"
    assert "SET LOCAL search_path TO public" in conn.log[1][1]
    run_params = conn.log[2][2]
    assert run_params["id"] == rid and run_params["mode"] == "smoke" and run_params["image_count"] == 12
    batches = [x for x in conn.log if x[0] == "executemany"]
    assert [len(b[2]) for b in batches] == [5, 5, 2]
    assert "ON CONFLICT (run_id, subject_code, prompt_id, base_model, face_method, seed) DO NOTHING" in batches[0][1]
    # second sync: no new uploads, same rows (the DB keeps one copy through ON CONFLICT), same run id
    conn2, s3b = FakeConn(), FakeS3()
    res2 = sync.sync_run(conn2, s3b, run3)
    assert res2["uploaded"] == 0 and s3b.puts == [] and res2["runId"] == rid and res2["rows"] == 12


def test_local_subjects_give_no_rows_no_objects_and_no_trace(run3):
    set_meta(run3, "S02", kind="consented", scope="local")
    s3 = FakeS3()
    p = sync.plan_sync(run3)
    assert {r[1] for r in p["rows"]} == {"S01", "S03"} and len(p["rows"]) == 8
    sync.sync_run(FakeConn(), s3, run3)
    assert not any("/S02/" in k for k in s3.puts)
    assert "S02" not in json.dumps(p["summary"]) and "S02" not in p["run"]["config"]


def test_public_numbers_subjects_have_rows_but_no_images(run3):
    set_meta(run3, "S03", kind="consented", scope="public-numbers")
    p = sync.plan_sync(run3)
    s03 = [r for r in p["rows"] if r[1] == "S03"]
    assert len(s03) == 4 and all(r[10] is None and r[11] is None for r in s03)
    assert all(r[2] == "consented" for r in s03)
    assert not any("/S03/" in k for _, k in p["uploads"])


def test_a_consent_can_only_shrink_never_grow(run3):
    # the run recorded S01 as public-images; a forged meta cannot widen another subject beyond its record
    set_meta(run3, "S02", kind="consented", scope="public-images")
    ledger = run3 / "ledger.jsonl"
    lines = [json.loads(x) for x in ledger.read_text().splitlines()]
    for r in lines:
        if r["subject"] == "S02":
            r["scope"] = "public-numbers"
    ledger.write_text("".join(json.dumps(r) + "\n" for r in lines))
    p = sync.plan_sync(run3)
    assert all(r[10] is None for r in p["rows"] if r[1] == "S02")


def test_current_scopes_follow_the_consent_records_on_disk(tmp_path, bench_set):
    from clipcart_bench import store
    from clipcart_bench.subjects import read_consent

    consent_dir = tmp_path / "consent"
    consent_dir.mkdir()
    rec = {"subjectCode": "S101", "scope": "public-numbers", "date": "2026-12-01",
           "statement": "I agree that my photos are used for the bench numbers only."}
    (consent_dir / "S101.json").write_text(json.dumps(rec))
    priv = tmp_path / "private.json"
    entry = {"code": "S101", "kind": "consented", "status": "accepted", "consentScope": "public-images",
             "consentSha256": read_consent(consent_dir / "S101.json").sha256}
    priv.write_text(json.dumps({"subjects": [entry]}))
    now = store.current_scopes(bench_set.manifest, priv, consent_dir)
    # synthetic subjects are public; the forged manifest scope (public-images) loses to the record
    assert now == {"S01": "public-images", "S02": "public-images", "S03": "public-images", "S101": "local"}
    entry["consentScope"] = "public-numbers"
    priv.write_text(json.dumps({"subjects": [entry]}))
    assert store.current_scopes(bench_set.manifest, priv, consent_dir)["S101"] == "public-numbers"
    (consent_dir / "S101.json").unlink()  # consent withdrawn
    assert store.current_scopes(bench_set.manifest, priv, consent_dir)["S101"] == "local"


def test_sync_narrows_scopes_to_today_and_never_widens(run3):
    set_meta(run3, "S03", kind="consented", scope="public-numbers")
    p = sync.plan_sync(run3, {"S01": "public-images", "S02": "public-numbers", "S03": "public-images"})
    assert all(r[10] is None for r in p["rows"] if r[1] in ("S02", "S03"))  # S03 is not widened
    assert all(r[10] is not None for r in p["rows"] if r[1] == "S01")
    p = sync.plan_sync(run3, {"S01": "public-images"})  # S02, S03 missing today -> local
    assert {r[1] for r in p["rows"]} == {"S01"} and "S03" not in json.dumps(p["summary"])


def test_dev_subjects_never_sync(run3):
    set_meta(run3, "S01", devOnly=True)
    assert not any(r[1] == "S01" for r in sync.plan_sync(run3)["rows"])


def test_a_name_clash_with_another_config_is_refused(run3):
    with pytest.raises(sync.SyncError, match="another config"):
        sync.sync_run(FakeConn(fetch=None), None, run3)


def test_bad_schema_names_are_refused(run3):
    with pytest.raises(sync.SyncError):
        sync.sync_run(FakeConn(), None, run3, schema="public; DROP TABLE x")


# ------------------------------------------------------------------ publish
def test_smoke_and_dirty_runs_are_never_published(run3, tmp_path):
    with pytest.raises(publish.PublishError, match="smoke"):
        publish.stage(run3, tmp_path)
    as_quick(run3, dirty=True)
    with pytest.raises(publish.PublishError, match="dirty"):
        publish.stage(run3, tmp_path)


def test_stage_copies_a_small_deterministic_sample_set(run3, tmp_path):
    as_quick(run3)
    res = publish.stage(run3, tmp_path)
    dest = tmp_path / "apps/web/public/bench/e2e-bench-sync"
    files = sorted(p.name for p in dest.iterdir())
    assert res["files"] == len(files) == 5  # 2 categories x 2 methods + one shared reference thumb
    assert len(json.loads((run3 / "summary.json").read_text())["samples"]) == 6
    assert all(p.stat().st_size <= publish.MAX_FILE_BYTES for p in dest.iterdir())
    s = json.loads((run3 / "summary.json").read_text())
    assert [x["faceMethod"] for x in s["samples"][:3]] == ["reference", "prompt_only", "instantid"]
    assert all(x["subjectCode"] == "S01" and x["thumbUrl"].startswith("/bench/e2e-bench-sync/") for x in s["samples"])
    assert s["id"] == res["runId"]
    again = publish.stage(run3, tmp_path)
    assert again["files"] == res["files"] and again["summary"]["samples"] == s["samples"]


def test_only_public_images_subjects_are_pictured(run3, tmp_path):
    as_quick(run3)
    set_meta(run3, "S01", kind="consented", scope="public-numbers")
    s = publish.stage(run3, tmp_path)["summary"]
    assert {x["subjectCode"] for x in s["samples"]} == {"S02"}


def test_publish_needs_three_public_subjects(run3, tmp_path):
    as_quick(run3)
    set_meta(run3, "S02", kind="consented", scope="local")
    with pytest.raises(publish.PublishError, match="only 2 public subjects"):
        publish.stage(run3, tmp_path)


def test_size_budget(run3, tmp_path, monkeypatch):
    as_quick(run3)
    monkeypatch.setattr(publish, "MAX_FILE_BYTES", 100)
    with pytest.raises(publish.PublishError, match="over 100 bytes"):
        publish.stage(run3, tmp_path)
    monkeypatch.setattr(publish, "MAX_FILE_BYTES", 40_000)
    monkeypatch.setattr(publish, "MAX_FILES", 3)
    with pytest.raises(publish.PublishError, match="max 3"):
        publish.stage(run3, tmp_path)
    monkeypatch.setattr(publish, "MAX_FILES", 48)
    monkeypatch.setattr(publish, "MAX_TOTAL_BYTES", 1000)
    with pytest.raises(publish.PublishError, match="total"):
        publish.stage(run3, tmp_path)


def test_go_live_checks_the_thumb_first():
    conn = FakeConn()
    with pytest.raises(publish.PublishError, match="404"):
        publish.go_live(conn, "rid", "https://x/bench/a.webp", lambda u: 404)
    assert conn.transactions == 0
    publish.go_live(conn, "rid", "https://x/bench/a.webp", lambda u: 200)
    assert conn.transactions == 1 and "published = true" in conn.log[1][1]
    with pytest.raises(publish.PublishError, match="not found"):
        publish.go_live(FakeConn(rowcount=0), "rid", "u", lambda u: 200)
