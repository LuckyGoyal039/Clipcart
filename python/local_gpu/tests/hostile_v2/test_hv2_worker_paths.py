"""Hostile V2: the generate_video job around partial uploads and failing cleanups (fakes from test_video_job; no DB,
no ffmpeg)."""

from __future__ import annotations

import pytest
from test_video_job import SRC_KEY, VID, add_video, keys, no_ffmpeg, tmp_root, vrt  # noqa: F401  (fixtures)

from clipcart_local import video_job
from clipcart_local.db import LostLock
from clipcart_local.storage import StorageError


def test_final_storage_error_leaves_no_partial_upload_behind(vrt, no_ffmpeg):  # noqa: F811
    """The 3rd STORAGE_ERROR is final: the video is `failed` and has no keys. Its prefix must not keep the mp4 that
    was uploaded before the poster upload failed (the orphan sweeper keeps files of a live video row forever)."""
    vrt.storage.fail_put_suffix = "poster.webp"
    res = video_job.process_video(vrt, add_video(vrt, job={"attempts": 3}))
    assert res.status == "failed" and res.failure.code == "STORAGE_ERROR"
    v = vrt.repo.videos[VID]
    assert v["status"] == "failed" and v.get("storage_key") is None
    left = sorted(vrt.storage.objects.keys() - {SRC_KEY})
    assert left == [], f"files left under a failed video: {left}"


def test_retryable_storage_error_then_cancel_leaves_no_file(vrt, no_ffmpeg):  # noqa: F811
    """A retry-waiting video is `queued` and can be cancelled by the user. Its first attempt's mp4 must not stay."""
    vrt.storage.fail_put_suffix = "poster-thumb.webp"
    res = video_job.process_video(vrt, add_video(vrt))
    assert res.status == "waiting"
    vrt.repo.videos[VID]["status"] = "canceled"  # what POST /cancel does to a queued video with a waiting job
    left = sorted(vrt.storage.objects.keys() - {SRC_KEY})
    assert left == [], f"files left under a canceled video: {left}"


def test_lost_lock_cleanup_survives_a_failing_delete(vrt, no_ffmpeg):  # noqa: F811
    """LostLock after the upload deletes the keys best effort: a failing delete must not replace LostLock."""
    job = add_video(vrt)
    vrt.vrepo.before_finish = lambda: vrt.repo.videos.pop(VID)

    def bad_delete(key):
        raise StorageError("EndpointConnectionError")

    vrt.storage.delete = bad_delete
    with pytest.raises(LostLock):
        video_job.process_video(vrt, job)


def test_lost_lock_cleanup_deletes_every_uploaded_key(vrt, no_ffmpeg):  # noqa: F811
    job = add_video(vrt)
    vrt.vrepo.before_finish = lambda: vrt.repo.videos.pop(VID)
    with pytest.raises(LostLock):
        video_job.process_video(vrt, job)
    for k in keys():
        assert k not in vrt.storage.objects
