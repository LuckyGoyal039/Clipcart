"""Hostile V3: the generate_video job with camera / intensity / end-frame settings (fakes from test_video_job; no DB,
no ffmpeg run).

- An engine that lacks a capability refuses the job (final, before ANY download) - the rollout's last line.
- Every tampered settings value fails the job as a final invalid_payload, never a crash and never a download.
- The end frame is looked up (scoped) before any download; a missing one is SOURCE_MISSING.
- Logs carry no prompt and no storage key.
"""

from __future__ import annotations

import uuid

import pytest
from test_video_job import SRC_KEY, VID, FakeVideoEngine, add_video, keys, no_ffmpeg, tmp_root, vrt  # noqa: F401

import imgutil
from clipcart_core.video import api as vapi
from clipcart_core.video import ffmpeg
from clipcart_core.video.kenburns import KenBurnsEngine
from clipcart_local import video_job

END_ID = str(uuid.uuid4())
END_KEY = "u/user-1/c/char-1/gen/g2/0.webp"


def _count_gets(rt):
    calls: list[str] = []
    real = rt.storage.get

    def get(key):
        calls.append(key)
        return real(key)

    rt.storage.get = get
    return calls


def _missing_is_not_found(rt):
    """The real S3Storage raises StorageNotFound for a missing key (the shared FakeStorage raises plain StorageError)."""
    from clipcart_local.storage import StorageNotFound

    real = rt.storage.get

    def get(key):
        if key not in rt.storage.objects:
            raise StorageNotFound("NoSuchKey")
        return real(key)

    rt.storage.get = get


def _with_end(rt):
    rt.storage.objects[END_KEY] = (imgutil.encode(imgutil.face_like_rgb(800, 800), "WEBP"), "image/webp")
    rt.vrepo.end_sources[END_ID] = END_KEY


V3_END = {"v": 1, "camera": "dolly_in", "intensity": 70, "end": {"kind": "generation_image", "imageId": END_ID}}


# --------------------------------------------------------------------------- an engine that lacks a capability
@pytest.mark.parametrize("settings,why", [
    ({"v": 1, "camera": "dolly_in", "intensity": 50}, "camera"),
    ({"v": 1, "camera": "auto", "intensity": 50, "end": {"kind": "generation_image", "imageId": END_ID}}, "end"),
    ({"v": 1, "camera": "handheld", "intensity": 0, "end": {"kind": "character_photo", "photoId": END_ID}}, "both"),
])
def test_legacy_engine_refuses_v3_settings_before_any_download(vrt, no_ffmpeg, settings, why):  # noqa: F811
    _with_end(vrt)
    vrt.video_engine = FakeVideoEngine(capabilities=vapi.LEGACY_CAPABILITIES)
    gets = _count_gets(vrt)
    res = video_job.process_video(vrt, add_video(vrt, video={"settings": settings}))
    assert res.status == "failed", why
    assert res.failure.code == "VALIDATION_FAILED" and res.failure.reason == "unsupported_setting" and not res.failure.retryable
    assert gets == [], f"downloaded {gets} for a job this engine cannot make"
    assert vrt.vrepo.events == [], "the end lookup ran for a refused job"
    assert vrt.video_engine.calls == 0
    v = vrt.repo.videos[VID]
    assert v["status"] == "failed" and v["error_code"] == "VALIDATION_FAILED"


def test_engine_with_junk_capabilities_attribute_is_treated_as_legacy(vrt, no_ffmpeg):  # noqa: F811
    eng = FakeVideoEngine()
    eng.capabilities = {"cameras": list(vapi.CAMERAS), "endFrame": True}  # a dict, not VideoCapabilities
    vrt.video_engine = eng
    res = video_job.process_video(vrt, add_video(vrt, video={"settings": {"v": 1, "camera": "orbit_left", "intensity": 50}}))
    assert res.status == "failed" and res.failure.reason == "unsupported_setting"


def test_legacy_engine_still_renders_v2_rows_and_ignores_intensity(vrt, no_ffmpeg, capsys):  # noqa: F811
    eng = FakeVideoEngine(capabilities=vapi.LEGACY_CAPABILITIES)
    vrt.video_engine = eng
    res = video_job.process_video(vrt, add_video(vrt, video={"motion": "pan_left", "settings": {"v": 1, "camera": "zoom_out", "intensity": 95}}))
    assert res.status == "succeeded"
    assert eng.requests[-1].camera == "zoom_out" and eng.requests[-1].intensity == 50
    out = capsys.readouterr()
    assert "intensity_ignored" in out.out + out.err


def test_narrowed_engine_refuses_only_what_it_lacks(vrt, no_ffmpeg):  # noqa: F811
    from clipcart_core.video.kenburns import capabilities_for

    caps = capabilities_for(frozenset({"zoompan", "tmix"}))  # no xfade, no perspective
    vrt.video_engine = FakeVideoEngine(capabilities=caps)
    res = video_job.process_video(vrt, add_video(vrt, video={"settings": {"v": 1, "camera": "orbit_right", "intensity": 50}}))
    assert res.status == "failed" and res.failure.reason == "unsupported_setting"
    vrt.repo.videos.clear()
    vrt.repo.jobs.clear()
    res = video_job.process_video(vrt, add_video(vrt, video={"settings": {"v": 1, "camera": "whip_pan", "intensity": 50}}))
    assert res.status == "succeeded"


# ------------------------------------------------------------------------------------------- tampered settings
TAMPERED = [
    [], "x", 7, {"v": 9}, {"camera": "spin"}, {"camera": None}, {"intensity": "80"}, {"intensity": 80.0},
    {"intensity": True}, {"intensity": -5}, {"end": 5}, {"end": []}, {"end": {"kind": "video"}},
    {"end": {"kind": "generation_image", "imageId": "../../etc/passwd"}},
    {"end": {"kind": "generation_image", "imageId": END_ID, "photoId": END_ID}},
]


@pytest.mark.parametrize("settings", TAMPERED, ids=[repr(s)[:50] for s in TAMPERED])
def test_tampered_settings_fail_final_without_download(vrt, no_ffmpeg, settings):  # noqa: F811
    _with_end(vrt)
    gets = _count_gets(vrt)
    res = video_job.process_video(vrt, add_video(vrt, video={"settings": settings}))
    assert res.status == "failed", settings
    assert res.failure.code == "VALIDATION_FAILED" and not res.failure.retryable, res.failure
    assert gets == [] and vrt.vrepo.events == []


@pytest.mark.parametrize("seed", [-1, -(2**62)])
def test_negative_seed_row_is_not_a_crash(vrt, no_ffmpeg, monkeypatch, seed):  # noqa: F811
    """videos.seed is a bigint with no CHECK. V2 rendered any seed. With the real Ken Burns v2 engine a negative seed
    must end the job cleanly (rendered, or a final failure) - never an exception out of process_video, which the
    loop turns into WORKER_CRASHED and retries."""
    eng = KenBurnsEngine()
    eng._tools = ffmpeg.Tools("ffmpeg-not-run", "ffprobe-not-run")
    monkeypatch.setattr(ffmpeg, "run_ffmpeg", lambda args, n, ctx, **k: (ctx.tmp_dir / "video.mp4").write_bytes(b"x" * 100))
    vrt.video_engine = eng
    res = video_job.process_video(vrt, add_video(vrt, video={"seed": seed, "settings": {"v": 1, "camera": "zoom_in", "intensity": 50}}))
    assert res.status in ("succeeded", "failed")
    if res.status == "failed":
        assert not res.failure.retryable


# ---------------------------------------------------------------------------------------- end-frame lookups
def test_end_frame_of_another_user_or_character_is_source_missing_without_download(vrt, no_ffmpeg):  # noqa: F811
    """The fake repo models the scoped lookup: an id that is not this user's and character's has no row."""
    gets = _count_gets(vrt)
    res = video_job.process_video(vrt, add_video(vrt, video={"settings": V3_END}))
    assert res.status == "failed" and res.failure.code == "SOURCE_MISSING" and res.failure.reason == "end_source_deleted"
    assert gets == []


def test_deleted_start_and_end_report_the_start_first(vrt, no_ffmpeg):  # noqa: F811
    res = video_job.process_video(vrt, add_video(vrt, video={"settings": V3_END, "source_image_id": None}))
    assert res.status == "failed" and res.failure.code == "SOURCE_MISSING" and res.failure.reason != "end_source_deleted"


def test_end_file_gone_is_final_source_missing(vrt, no_ffmpeg):  # noqa: F811
    vrt.vrepo.end_sources[END_ID] = END_KEY  # row present, object missing
    _missing_is_not_found(vrt)
    res = video_job.process_video(vrt, add_video(vrt, video={"settings": V3_END}))
    assert res.status == "failed" and res.failure.code == "SOURCE_MISSING" and not res.failure.retryable
    assert all(k not in vrt.storage.objects for k in keys())


@pytest.mark.parametrize("data,reason", [
    (b"", "end_source_unreadable"),
    (b"<svg/>", "end_source_unreadable"),
    (imgutil.encode(imgutil.face_like_rgb(40, 40), "PNG"), "end_source_too_small"),
])
def test_bad_end_image_is_a_final_end_reason(vrt, no_ffmpeg, data, reason):  # noqa: F811
    vrt.storage.objects[END_KEY] = (data, "image/png")
    vrt.vrepo.end_sources[END_ID] = END_KEY
    res = video_job.process_video(vrt, add_video(vrt, video={"settings": V3_END}))
    assert res.status == "failed" and res.failure.reason == reason and res.failure.code == "VALIDATION_FAILED"
    assert "end image" in res.failure.message.lower()


def test_logs_never_carry_the_prompt_or_storage_keys(vrt, no_ffmpeg, capsys):  # noqa: F811
    _with_end(vrt)
    res = video_job.process_video(vrt, add_video(vrt, video={"settings": V3_END, "prompt": "TOPSECRET prompt"}))
    assert res.status == "succeeded"
    # and a failing end download logs no key either
    vrt.repo.videos.clear()
    vrt.repo.jobs.clear()
    del vrt.storage.objects[END_KEY]
    _missing_is_not_found(vrt)
    res2 = video_job.process_video(vrt, add_video(vrt, video={"settings": V3_END, "prompt": "TOPSECRET prompt"}))
    assert res2.status == "failed"
    out = capsys.readouterr()
    text = out.out + out.err
    assert "TOPSECRET" not in text and END_KEY not in text and SRC_KEY not in text
    line = next(ln for ln in text.splitlines() if "job_claimed" in ln)
    assert "dolly_in" in line and "70" in line


@pytest.mark.parametrize("d", [1, 10])
def test_db_legal_duration_outside_the_engine_set_is_final_not_a_crash(vrt, no_ffmpeg, d):  # noqa: F811
    """videos.duration_s allows 1..10; the API only 3..5. V2 rendered such a (seeded) row; V3 refuses it as an
    unsupported setting. Either way it must be final and download nothing."""
    gets = _count_gets(vrt)
    res = video_job.process_video(vrt, add_video(vrt, video={"duration_s": d}))
    assert res.status in ("succeeded", "failed")
    if res.status == "failed":
        assert not res.failure.retryable and gets == []
