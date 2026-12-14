"""A generation with no character (plain text-to-image): no reference photo, keys under u/{user}/gen/, no score.

Also: a character without a usable photo only fails the methods that copy its face (instantid, lora_instantid).
"""

from __future__ import annotations

from conftest import CHAR, GEN, JOB, USER, FakeRepo
from clipcart_local import policy
from clipcart_local.worker import process_job


def _claim(repo: FakeRepo) -> dict:
    job = repo.claim()
    assert job is not None
    return job


def test_keys_without_a_character():
    assert policy.image_key(USER, None, GEN, 2) == f"u/{USER}/gen/{GEN}/2.webp"
    assert policy.thumb_key(USER, None, GEN, 2) == f"u/{USER}/gen/{GEN}/2-thumb.webp"
    assert policy.image_key(USER, CHAR, GEN, 2) == f"u/{USER}/c/{CHAR}/gen/{GEN}/2.webp"  # unchanged


def test_no_character_prompt_only_succeeds_without_a_score(repo, storage, runtime):
    repo.add(gen={"character_id": None, "face_method": "prompt_only", "num_images": 2}, photo=False)
    storage.fail_get = True  # nothing may be downloaded: there is no reference photo
    res = process_job(runtime, _claim(repo))
    assert res.status == "succeeded"
    for i in range(2):
        img = repo.images[(GEN, i)]
        assert img["storage_key"] == f"u/{USER}/gen/{GEN}/{i}.webp"
        assert img["thumb_key"] == f"u/{USER}/gen/{GEN}/{i}-thumb.webp"
        assert img["storage_key"] in storage.objects and img["thumb_key"] in storage.objects
        assert img["arcface_score"] is None and isinstance(img["face_detected"], bool)
    assert not any("/c/" in k for k in storage.objects if "/gen/" in k)
    assert repo.generations[GEN]["status"] == "succeeded"
    result = repo.jobs[JOB]["result"]
    assert result["arcface"] is None and [i["arcface"] for i in result["images"]] == [None, None]
    assert runtime.engine.calls[0]["embNorm"] is None and runtime.engine.calls[0]["faceMethod"] == "prompt_only"


def test_no_character_face_method_fails_final_before_any_download(repo, storage, runtime):
    repo.add(gen={"character_id": None, "face_method": "instantid"}, photo=False)
    storage.fail_get = True
    res = process_job(runtime, _claim(repo))
    assert res.status == "failed" and res.failure.reason == "no_reference_photo"
    assert repo.generations[GEN]["error_code"] == "VALIDATION_FAILED"
    assert repo.images == {} and runtime.engine.calls == []


def test_character_without_photo_still_runs_prompt_only_without_a_score(repo, storage, runtime):
    repo.add(gen={"face_method": "prompt_only"}, photo=False)
    res = process_job(runtime, _claim(repo))
    assert res.status == "succeeded"
    img = repo.images[(GEN, 0)]
    assert img["storage_key"] == f"u/{USER}/c/{CHAR}/gen/{GEN}/0.webp" and img["arcface_score"] is None


def test_character_with_photo_prompt_only_is_still_scored(repo, runtime):
    repo.add(gen={"face_method": "prompt_only"})
    assert process_job(runtime, _claim(repo)).status == "succeeded"
    assert isinstance(repo.images[(GEN, 0)]["arcface_score"], float)
