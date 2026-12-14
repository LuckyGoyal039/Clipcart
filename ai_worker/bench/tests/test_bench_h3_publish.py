"""Hostile: publish size/egress budget, smoke never publishable, sync uploads (fake S3, PUT only).

Plan refs: R8 (thumbs 256 px WebP, <= 40 KB each, <= 48 per run, committed to
apps/web/public/bench/<slug>/; no thumb proxy, no GetObject; full images uploaded and never
linked); §6 Publish (refuse > 48 files, any file over 40 KB, total over 1.5 MB; --go-live checks the
first thumb returns 200); §2 smoke 'never publishable'; R4 config_sha256; §4 step 5 'S3 uploads for
public subjects only'.
"""

from __future__ import annotations

import io
import json
import re

import pytest
from PIL import Image

import h3util as hu
from clipcart_bench import publish, sync
from clipcart_bench.ledger import read_state, write_json_atomic

KEY_RE = re.compile(r"^bench/[0-9a-f-]{36}/S[0-9]{2,3}/(prompt_only|instantid)/[a-z_]+-[0-9]+-[0-9]+(-thumb)?\.webp$")


def _dest(repo, slug="e2e-bench-h3"):
    return repo / publish.WEB_PUBLIC / slug


# ------------------------------------------------------------------ smoke never publishable
def test_an_unfinished_run_never_stages_and_syncs_without_a_summary(run3, tmp_path):
    hu.as_quick(run3)
    st = read_state(run3)
    st["status"] = "paused"
    write_json_atomic(run3 / "run.json", st)
    with pytest.raises(publish.PublishError, match="not done"):
        publish.stage(run3, tmp_path)
    p = sync.plan_sync(run3)
    assert p["run"]["status"] == "paused" and p["run"]["summary"] is None


def test_go_live_accepts_only_http_200_for_the_first_thumb():
    for code in (0, 204, 301, 302, 403, 500):
        conn = hu.FakeConn()
        with pytest.raises(publish.PublishError):
            publish.go_live(conn, "rid", "https://x/bench/s/a.webp", lambda u, c=code: c)
        assert conn.transactions == 0
    sql = publish.LIVE_SQL
    assert "mode <> 'smoke'" in sql and "NOT git_dirty" in sql and "status = 'done'" in sql


# ------------------------------------------------------------------ size budget
def _pad(path, size):
    data = path.read_bytes()
    assert len(data) <= size
    path.write_bytes(data + b"\0" * (size - len(data)))


def test_a_thumb_of_exactly_40000_bytes_passes_and_41000_is_refused_with_nothing_copied(run3, tmp_path):
    """§6: refuse if 'any file is over 40 KB' (40 KB read either as 40 000 or 40 960 bytes)."""
    hu.as_quick(run3)
    ref = run3 / "thumbs" / "ref-S01.webp"
    _pad(ref, 40_000)
    res = publish.stage(run3, tmp_path / "ok")
    assert (_dest(tmp_path / "ok") / "ref-S01.webp").stat().st_size == 40_000 and res["files"] == 5
    _pad(ref, 41_000)
    with pytest.raises(publish.PublishError, match="over"):
        publish.stage(run3, tmp_path / "big")
    assert not _dest(tmp_path / "big").exists()


def test_staged_thumbs_are_small_webp_and_within_every_budget(run3, tmp_path):
    """R8: 256 px WebP, <= 40 KB each, <= 48 files, total <= 1.5 MB."""
    hu.as_quick(run3)
    res = publish.stage(run3, tmp_path)
    files = list(_dest(tmp_path).iterdir())
    assert 0 < len(files) <= 48 and sum(f.stat().st_size for f in files) <= 1_500_000
    for f in files:
        b = f.read_bytes()
        assert b[:4] == b"RIFF" and b[8:12] == b"WEBP" and len(b) <= 40_000
        with Image.open(io.BytesIO(b)) as im:
            assert max(im.size) <= 256, (f.name, im.size)
    assert res["bytes"] == sum(f.stat().st_size for f in files)


def test_restage_removes_stale_files_and_stages_exactly_the_sample_set(run3, tmp_path):
    hu.as_quick(run3)
    d = _dest(tmp_path)
    d.mkdir(parents=True)
    (d / "S09__old.webp").write_bytes(b"RIFF....WEBPold")
    res = publish.stage(run3, tmp_path)
    names = {f.name for f in d.iterdir()}
    assert "S09__old.webp" not in names
    assert names == {s["thumbUrl"].rsplit("/", 1)[1] for s in res["summary"]["samples"]}


def test_the_budget_is_checked_on_unique_files_before_any_copy(run3, tmp_path, monkeypatch):
    hu.as_quick(run3)
    monkeypatch.setattr(publish, "MAX_TOTAL_BYTES", 10)
    with pytest.raises(publish.PublishError, match="total"):
        publish.stage(run3, tmp_path)
    assert not _dest(tmp_path).exists()


# ------------------------------------------------------------------ egress: nothing links to storage
def test_published_summary_links_only_committed_cdn_thumbs(run3, tmp_path):
    """R8: no thumb proxy, no GetObject, full images never linked; §7 e2e: no X-Amz- in the HTML."""
    hu.as_quick(run3)
    s = publish.stage(run3, tmp_path)["summary"]
    text = json.dumps(s)
    for bad in ("X-Amz-", "http://", "https://", "s3.", "bench/" + s["id"], "images/", "-thumb.webp"):
        assert bad not in text, bad
    for x in s["samples"]:
        assert x["thumbUrl"].startswith("/bench/e2e-bench-h3/")
        assert (tmp_path / "apps/web/public" / x["thumbUrl"].lstrip("/")).is_file()


def test_sync_only_puts_result_images_of_public_images_subjects(run3):
    """Ingress only (StrictS3 has no get/head/list); keys never carry names or local paths."""
    hu.set_meta(run3, "S03", kind="consented", scope="public-numbers")
    s3, conn = hu.StrictS3(), hu.FakeConn()
    res = sync.sync_run(conn, s3, run3)
    assert all(KEY_RE.match(k) for k in s3.puts), s3.puts
    assert not any("/S03/" in k for k in s3.puts)
    ok_public_images = [r for r in conn.rows() if r[1] in ("S01", "S02") and r[8] == "succeeded"]
    assert len(s3.puts) == 2 * len(ok_public_images) == res["objects"]
    assert not any("ref-" in k for k in s3.puts)  # reference photos are never uploaded


def test_failed_rows_have_no_object_keys_and_upload_nothing(run3):
    """§5: storage_key/thumb_key 'null for failed rows'."""
    led = run3 / "ledger.jsonl"
    lines = [json.loads(x) for x in led.read_text().splitlines()]
    victim = lines[0]
    victim.update(status="failed", errorCode="GPU_OUT_OF_MEMORY", image=None, thumb=None, arcface=None)
    led.write_text("".join(json.dumps(r) + "\n" for r in lines))
    s3, conn = hu.StrictS3(), hu.FakeConn()
    sync.sync_run(conn, s3, run3)
    row = next(r for r in conn.rows() if (r[1], r[3], r[6]) == (victim["subject"], victim["promptId"],
                                                                   victim["faceMethod"]))
    assert row[8] == "failed" and row[9] == "GPU_OUT_OF_MEMORY" and row[10] is None and row[11] is None
    assert len(s3.puts) == 22


def test_a_sync_interrupted_mid_upload_completes_on_the_next_run(run3):
    """sync.py: 'A failed sync never changes the local run; run it again.' The rerun must put every
    object (and never write the DB before the uploads failed)."""

    class Flaky(hu.StrictS3):
        __slots__ = ("n",)

        def __init__(self):
            super().__init__()
            self.n = 0

        def put(self, key, data, content_type):
            self.n += 1
            if self.n == 7:
                raise ConnectionError("network dropped")
            super().put(key, data, content_type)

    f, c1 = Flaky(), hu.FakeConn()
    with pytest.raises(ConnectionError):
        sync.sync_run(c1, f, run3)
    assert c1.transactions == 0
    s2 = hu.StrictS3()
    sync.sync_run(hu.FakeConn(), s2, run3)
    assert len(set(f.puts) | set(s2.puts)) == 24
    assert len(s2.puts) + len(f.puts) <= 24 + 20  # progress is checkpointed every 20 puts at the latest
