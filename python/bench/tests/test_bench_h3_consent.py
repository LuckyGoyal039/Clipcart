"""Hostile: consent and private/dev subjects end to end through the real CLI (fake runtime), then
sync and publish with the scopes the product computes TODAY (cli.scopes_today, the same call
sync_from_env / publish_from_env make).

Plan refs: R9 'Private subjects never leave the laptop: no DB row, no S3 object, and nothing in the
published summary'; §1.5 consent scopes (local default / public-numbers / public-images), 'Only the
sha256 and the date of the consent record are stored. Codes are S1xx, never names'; §3.2 subjectFar;
§1.3 G5; sync.py docstring 'a withdrawn or edited consent removes the subject from everything public'.
"""

from __future__ import annotations

import json
import re
import shutil

import pytest

import benchcli
import benchfakes as bf
import h3util as hu
from clipcart_bench import cli, publish, store, sync
from clipcart_bench import subjects as sj
from clipcart_bench import workflows as wf
from clipcart_bench.ledger import read_state

KEY_RE = re.compile(r"^bench/[0-9a-f-]{36}/S[0-9]{2,3}/(prompt_only|instantid)/[a-z_]+-[0-9]+-[0-9]+(-thumb)?\.webp$")


def _template(tmp_path_factory, bench_set, name, setup, subjects, extra=()):
    tmp = tmp_path_factory.mktemp(name)
    with pytest.MonkeyPatch.context() as mp:
        b = benchcli.make_bench(mp, tmp, bench_set)
        b.home.mkdir(parents=True, exist_ok=True)
        setup(b.home)
        code = b.main(["run", "--mode", "smoke", "--name", name, "--no-warmup", *extra,
                       *(["--subjects", *subjects] if subjects else [])])
    return tmp / "home", code


def _use(tpl, monkeypatch, tmp_path, bench_set, name):
    home_src, code = tpl
    shutil.copytree(home_src, tmp_path / "home")
    b = benchcli.make_bench(monkeypatch, tmp_path, bench_set)
    return b, b.home / "runs" / name, code


@pytest.fixture(scope="module")
def tpl_local(tmp_path_factory, bench_set):
    """S101: a distinct consented person whose record says `local`; run S01 + S101."""
    return _template(tmp_path_factory, bench_set, "h3-local",
                     lambda h: hu.make_private(h, identity=11, record_scope="local"), ["S01", "S101"])


@pytest.fixture(scope="module")
def tpl_lookalike(tmp_path_factory, bench_set):
    """S101: a consented `local` person who is the SAME identity as synthetic S01."""
    return _template(tmp_path_factory, bench_set, "h3-lookalike",
                     lambda h: hu.make_private(h, identity=1, record_scope="local"), ["S01", "S101"])


@pytest.fixture(scope="module")
def tpl_forged(tmp_path_factory, bench_set):
    """S101: the manifest claims public-images, the signed record says local."""
    return _template(tmp_path_factory, bench_set, "h3-forged",
                     lambda h: hu.make_private(h, identity=11, record_scope="local", claimed="public-images"),
                     ["S01", "S101"])


@pytest.fixture(scope="module")
def tpl_public(tmp_path_factory, bench_set):
    """S101 consented public-images; run S02 + S03 + S101."""
    return _template(tmp_path_factory, bench_set, "h3-public",
                     lambda h: hu.make_private(h, identity=11, record_scope="public-images"),
                     ["S02", "S03", "S101"])


@pytest.fixture(scope="module")
def tpl_private_synth(tmp_path_factory, bench_set):
    """A PRIVATE manifest entry labelled kind=synthetic (S07) with no consent record at all."""
    return _template(tmp_path_factory, bench_set, "h3-psynth",
                     lambda h: hu.make_private(h, "S07", identity=12, record_scope=None, claimed="public-images",
                                               kind="synthetic"), ["S01", "S07"])


def _summary(run_dir, variant="public"):
    return json.loads((run_dir / ("summary.json" if variant == "public" else "summary-local.json")).read_text())


# ------------------------------------------------------------------ local subjects
def test_local_subject_gives_no_rows_no_objects_no_trace_with_todays_scopes(tpl_local, monkeypatch, tmp_path,
                                                                             bench_set):
    b, run, code = _use(tpl_local, monkeypatch, tmp_path, bench_set, "h3-local")
    assert code == 0
    now = cli.scopes_today()
    assert now.get("S101", "local") == "local"
    p = sync.plan_sync(run, now)
    assert p["rows"] and {r[1] for r in p["rows"]} == {"S01"}
    assert not any("/S101/" in k for _, k in p["uploads"])
    for field in ("config", "calibration", "notes", "summary"):
        assert "S101" not in str(p["run"][field])
    assert "S101" not in json.dumps(p["summary"])
    conn, s3 = hu.FakeConn(), hu.StrictS3()
    sync.sync_run(conn, s3, run, scopes_now=now)
    assert all(KEY_RE.match(k) for k in s3.puts) and not any("S101" in k for k in s3.puts)
    assert not any(r[1] == "S101" for r in conn.rows())


def test_no_reference_picture_of_a_local_person_is_ever_written_for_publishing(tpl_local, monkeypatch, tmp_path,
                                                                                bench_set):
    """write_reference_thumbs: only subjects whose pictures may be shown get thumbs/ref-<code>.webp."""
    b, run, _ = _use(tpl_local, monkeypatch, tmp_path, bench_set, "h3-local")
    assert (run / "thumbs" / "ref-S01.webp").is_file()
    assert not (run / "thumbs" / "ref-S101.webp").exists()


def test_public_summary_written_by_the_run_has_no_trace_of_the_local_subject(tpl_local, monkeypatch, tmp_path,
                                                                             bench_set):
    b, run, _ = _use(tpl_local, monkeypatch, tmp_path, bench_set, "h3-local")
    pub, loc = _summary(run), _summary(run, "local")
    assert "S101" not in json.dumps(pub) and pub["subjectCount"] == 1
    assert loc["subjectCount"] == 2  # the local variant does see it (sanity: the subject was really run)
    assert all(p["pool"] != "consented" for p in pub["pools"])


def test_public_subject_far_is_not_computed_from_a_local_subject(tpl_lookalike, monkeypatch, tmp_path, bench_set):
    """R9: nothing of a private subject in the published summary. threshold.subjectFar (§3.2: train
    photos vs the OTHER subjects' arcface_ref) must be the public subjects' value only."""
    b, run, code = _use(tpl_lookalike, monkeypatch, tmp_path, bench_set, "h3-lookalike")
    if code != 0:
        return  # the run refused the pair: nothing can leak
    tau = json.loads((run / "meta.json").read_text())["threshold"]["arcface"]
    public = store.load_subjects(bench_set.manifest, bench_set.photo_root, hu.faces(), tau, sface=bf.FakeSFace())
    expected = store.subject_far(public, tau)[0]
    got = _summary(run)["threshold"]["subjectFar"]
    assert got == (None if expected is None else round(expected, 4)), (
        f"public subjectFar {got} differs from the public-subjects-only value {expected}: the local "
        "subject S101 changed a published number")


def test_public_threshold_warning_is_not_raised_by_a_local_subject(tpl_lookalike, monkeypatch, tmp_path, bench_set):
    """§3.2: 'If either [subjectFar, floorFar] is above 3%, the summary sets thresholdWarning' - for
    the PUBLIC summary that must be the public subjects' numbers (R9)."""
    b, run, code = _use(tpl_lookalike, monkeypatch, tmp_path, bench_set, "h3-lookalike")
    if code != 0:
        return
    meta = json.loads((run / "meta.json").read_text())
    tau = meta["threshold"]["arcface"]
    public = store.load_subjects(bench_set.manifest, bench_set.photo_root, hu.faces(), tau, sface=bf.FakeSFace())
    sf = store.subject_far(public, tau)[0]
    pub = _summary(run)
    expected = bool(meta["threshold"].get("warning")) or any(
        v is not None and v > 0.03 for v in [sf, *pub["threshold"]["floorFar"].values()])
    assert pub["threshold"]["warning"] == expected, (
        f"public warning={pub['threshold']['warning']} but public subjects alone give {expected} (subjectFar {sf})")


def test_a_forged_manifest_scope_is_local_at_run_time_and_never_synced(tpl_forged, monkeypatch, tmp_path,
                                                                        bench_set):
    """§1.5 the scope is the signed record's; 'a forged consentScope' (§7 hostile targets)."""
    b, run, code = _use(tpl_forged, monkeypatch, tmp_path, bench_set, "h3-forged")
    assert code == 0
    meta = json.loads((run / "meta.json").read_text())
    assert meta["subjects"]["S101"]["scope"] == "local"
    for scopes in (None, cli.scopes_today()):
        p = sync.plan_sync(run, scopes)
        assert not any(r[1] == "S101" for r in p["rows"])
    assert not (run / "thumbs" / "ref-S101.webp").exists()


def test_a_private_subject_labelled_synthetic_is_never_synced_or_published(tpl_private_synth, monkeypatch, tmp_path,
                                                                            bench_set):
    """Only the committed set may hold synthetic people (§1.2 storage; check_committed_manifest).
    A private photo set relabelled kind=synthetic must not bypass consent at sync or publish."""
    b, run, code = _use(tpl_private_synth, monkeypatch, tmp_path, bench_set, "h3-psynth")
    assert code == 0
    now = cli.scopes_today()
    p = sync.plan_sync(run, now)
    assert not any(r[1] == "S07" for r in p["rows"]) and not any("/S07/" in k for _, k in p["uploads"])
    assert "S07" not in json.dumps(p["summary"])
    hu.as_quick(run)
    repo = tmp_path / "repo"
    with pytest.raises(publish.PublishError):
        publish.stage(run, repo, scopes_now=now)
    assert not any("S07" in x.name for x in repo.rglob("*"))


# ------------------------------------------------------------------ consent changes after the run
def test_public_consent_rows_exist_then_vanish_when_the_record_is_withdrawn(tpl_public, monkeypatch, tmp_path,
                                                                            bench_set):
    b, run, code = _use(tpl_public, monkeypatch, tmp_path, bench_set, "h3-public")
    assert code == 0
    now = cli.scopes_today()
    assert now["S101"] == "public-images"
    assert any(r[1] == "S101" and r[10] for r in sync.plan_sync(run, now)["rows"])  # sanity
    (b.home / "subjects-private" / "consent" / "S101.json").unlink()
    now2 = cli.scopes_today()
    assert now2.get("S101", "local") == "local"
    p = sync.plan_sync(run, now2)
    assert not any(r[1] == "S101" for r in p["rows"]) and not any("/S101/" in k for _, k in p["uploads"])
    assert "S101" not in json.dumps(p["summary"])


def test_an_edited_consent_record_counts_as_withdrawn(tpl_public, monkeypatch, tmp_path, bench_set):
    """effective_scope: 'a missing, changed or mismatched record means local'."""
    b, run, _ = _use(tpl_public, monkeypatch, tmp_path, bench_set, "h3-public")
    rec = b.home / "subjects-private" / "consent" / "S101.json"
    d = json.loads(rec.read_text())
    d["statement"] += " (edited later)"
    rec.write_text(json.dumps(d))
    assert cli.scopes_today().get("S101", "local") == "local"
    assert not any(r[1] == "S101" for r in sync.plan_sync(run, cli.scopes_today())["rows"])


def test_narrowing_to_public_numbers_removes_the_pictures_on_restage(tpl_public, monkeypatch, tmp_path, bench_set):
    b, run, _ = _use(tpl_public, monkeypatch, tmp_path, bench_set, "h3-public")
    hu.as_quick(run)
    for c in ("S02", "S03"):
        hu.set_meta(run, c, scope="public-numbers")  # so S101 is the subject the grid shows
    repo = tmp_path / "repo"
    first = publish.stage(run, repo, scopes_now=cli.scopes_today())
    dest = repo / publish.WEB_PUBLIC / "h3-public"
    assert any("S101" in x.name for x in dest.iterdir())  # sanity: S101 was pictured
    rec = hu.write_consent(b.home / "subjects-private" / "consent", "S101", "public-numbers", "2026-12-07")
    hu.set_private_entry(b.home, "S101", consentScope="public-numbers", consentSha256=rec.sha256)
    assert cli.scopes_today()["S101"] == "public-numbers"
    again = publish.stage(run, repo, scopes_now=cli.scopes_today())
    assert not any("S101" in x.name for x in dest.iterdir())
    assert not any(s["subjectCode"] == "S101" for s in again["summary"]["samples"])
    assert first["files"] > 0


def test_a_withdrawn_subjects_staged_pictures_do_not_survive_a_refused_restage(tpl_public, monkeypatch, tmp_path,
                                                                                bench_set):
    """§6 publish --stage copies thumbs into apps/web/public/bench/<slug>/ (they get committed and
    served). After consent is withdrawn, re-staging refuses (< 3 public subjects) - and the withdrawn
    person's pictures must not stay staged in the web app (R9: never leaves the laptop)."""
    b, run, _ = _use(tpl_public, monkeypatch, tmp_path, bench_set, "h3-public")
    hu.as_quick(run)
    for c in ("S02", "S03"):
        hu.set_meta(run, c, scope="public-numbers")
    repo = tmp_path / "repo"
    publish.stage(run, repo, scopes_now=cli.scopes_today())
    dest = repo / publish.WEB_PUBLIC / "h3-public"
    assert any("S101" in x.name for x in dest.iterdir())
    (b.home / "subjects-private" / "consent" / "S101.json").unlink()
    with pytest.raises(publish.PublishError, match="public subjects"):
        publish.stage(run, repo, scopes_now=cli.scopes_today())
    left = [x.name for x in dest.iterdir()] if dest.exists() else []
    assert not any("S101" in n for n in left), f"withdrawn subject still staged for the web: {left}"


# ------------------------------------------------------------------ dev subjects
def _dev_setup(forge: bool):
    def setup(home):
        man = home / "subjects-private" / "subjects-dev.json"
        root = home / "subjects-private" / "subjects-dev"
        yaws = iter(hu.YAWS[1:] * 2)

        def generate(scene, seed):
            return bf.fake_photo(7, seed, yaw=next(yaws) if forge else 0.0)

        wf.build_dev_subject(generate, bf.fake_photo(7, 1, yaw=0.0), hu.faces(), tau=0.28, manifest=man,
                             photo_root=root)
        if forge:
            m = json.loads(man.read_text())
            m["subjects"][0].update(kind="synthetic", devOnly=False, consentScope="public-images")
            man.write_text(json.dumps(m))
    return setup


@pytest.mark.parametrize("forge", [False, True], ids=["dev", "dev-forged-as-synthetic"])
def test_dev_subject_runs_are_never_synced_or_published(forge, tmp_path_factory, bench_set, monkeypatch, tmp_path):
    """workflows.py: the dev subject 'may only ever feed a smoke run' and is 'never publishable'.
    Even a dev manifest relabelled synthetic/public must not reach the DB, storage or the web app."""
    name = f"h3-dev-{int(forge)}"
    tpl = _template(tmp_path_factory, bench_set, name, _dev_setup(forge), None, extra=["--dev-subject"])
    b, run, code = _use(tpl, monkeypatch, tmp_path, bench_set, name)
    assert code == 0, "the dev smoke run itself should work"
    now = cli.scopes_today()
    p = sync.plan_sync(run, now)
    assert p["rows"] == [] and p["uploads"] == []
    conn, s3 = hu.FakeConn(), hu.StrictS3()
    sync.sync_run(conn, s3, run, scopes_now=now)
    assert s3.puts == [] and conn.rows() == []
    hu.as_quick(run)
    with pytest.raises(publish.PublishError):
        publish.stage(run, tmp_path / "repo", scopes_now=now)


# ------------------------------------------------------------------ subjects add
def _photos_dir(tmp_path, identity=11, n=14):
    d = tmp_path / "photos"
    d.mkdir()
    for i in range(n):
        (d / f"p{i:02d}.webp").write_bytes(bf.fake_photo(identity, 500 + i, yaw=hu.YAWS[i]))
    return d


def _consent_file(tmp_path, code="S101", scope="public-numbers", statement=None):
    p = tmp_path / "consent-in.json"
    p.write_text(json.dumps({"subjectCode": code, "scope": scope, "date": "2026-12-02",
                             "statement": statement or hu.CONSENT_STATEMENT}))
    return p


@pytest.mark.parametrize("code,rec_code", [("S101", "S102"), ("Alice", "S101"), ("S05", "S05"), ("S101", "Bob")])
def test_subjects_add_refuses_mismatched_or_name_like_codes(bench, tmp_path, capsys, code, rec_code):
    """§1.5 'Codes are S1xx, never names'; the record must be for this code."""
    d = _photos_dir(tmp_path)
    c = _consent_file(tmp_path, rec_code)
    rc = bench.main(["subjects", "add", "--code", code, "--dir", str(d), "--consent", str(c),
                     "--descriptor", "a person in their 30s"])
    assert rc == cli.EXIT_REFUSED
    assert not (bench.home / "subjects-private" / "subjects-private.json").exists()


def test_subjects_add_has_no_scope_flag(bench, tmp_path):
    """§1.5: the scope comes from the consent record (cli.subjects_add: 'never from a flag')."""
    d = _photos_dir(tmp_path)
    c = _consent_file(tmp_path, scope="local")
    with pytest.raises(SystemExit):
        bench.main(["subjects", "add", "--code", "S101", "--dir", str(d), "--consent", str(c),
                    "--descriptor", "x", "--scope", "public-images"])


def _add(bench, tmp_path, monkeypatch, statement):
    monkeypatch.setattr(cli, "cpu_models", lambda: (hu.faces(), bf.FakeSFace()))
    monkeypatch.setattr(cli, "load_calibration", lambda mode: (wf.provisional_threshold(), None))
    d = _photos_dir(tmp_path)
    c = _consent_file(tmp_path, statement=statement)
    rc = bench.main(["subjects", "add", "--code", "S101", "--dir", str(d), "--consent", str(c),
                     "--descriptor", "a person in their 30s"])
    return rc


SECRET_NAME = "Priyanka Venkataraman-Holloway"


def test_subjects_add_manifest_keeps_only_code_hashes_and_consent_sha_and_date(bench, tmp_path, monkeypatch):
    rc = _add(bench, tmp_path, monkeypatch, f"I, {SECRET_NAME}, agree to the bench using my photos publicly.")
    assert rc == 0
    man = (bench.home / "subjects-private" / "subjects-private.json").read_text()
    assert SECRET_NAME not in man
    e = json.loads(man)["subjects"][0]
    assert e["code"] == "S101" and e["consentDate"] == "2026-12-02" and len(e["consentSha256"]) == 64
    assert e["consentScope"] == "public-numbers"
    assert cli.scopes_today()["S101"] == "public-numbers"


def test_subjects_add_stores_only_the_sha_and_date_of_the_consent_record(bench, tmp_path, monkeypatch):
    """§1.5 verbatim: 'Only the sha256 and the date of the consent record are stored.' The signed
    statement (which can carry the person's name) must not be copied into the bench home."""
    rc = _add(bench, tmp_path, monkeypatch, f"I, {SECRET_NAME}, agree to the bench using my photos publicly.")
    assert rc == 0
    hits = [str(p.relative_to(bench.home)) for p in bench.home.rglob("*") if p.is_file()
            and SECRET_NAME.encode() in p.read_bytes()]
    assert hits == [], f"the consent statement (with the person's name) is stored at {hits}"
