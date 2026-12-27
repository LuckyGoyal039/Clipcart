"""Story scripts: several faces in one shot (coherency.cast_face_scores / identity_by_cast) and the script report
(ScriptSceneResult, script_coherency_json). A tiny fake analyzer: a "frame" is the list of face embeddings in it."""

from __future__ import annotations

import json

import numpy as np
import pytest

from clipcart_core.video import coherency as co

A = np.array([1.0, 0.0, 0.0], dtype=np.float32)
B = np.array([0.0, 1.0, 0.0], dtype=np.float32)
AB = (A + B) / np.linalg.norm(A + B)  # a face half-way between the two


class ListFaces:
    """detect -> the indices of the faces in a frame; score_embedding_norm -> that face's embedding."""

    def detect(self, frame):
        return list(range(len(frame)))

    def score_embedding_norm(self, frame, face):
        return frame[face]


def test_each_cast_member_takes_the_best_face_in_a_frame():
    frames = [[A, B], [B, A], [A, B]]
    scores = co.cast_face_scores(frames, {0: A, 1: B}, ListFaces())
    assert scores[0] == pytest.approx(1.0) and scores[1] == pytest.approx(1.0)


def test_median_over_frames_with_a_face_and_missing_members():
    frames = [[A], [], [AB], [A]]
    scores = co.cast_face_scores(frames, {0: A, 1: B, 2: None}, ListFaces())
    assert scores[0] == pytest.approx(1.0)  # median of 1, 0.707, 1 (the empty frame is skipped)
    assert scores[1] == pytest.approx(float(np.median([0.0, np.dot(AB, B), 0.0])), abs=1e-6)
    assert scores[2] is None  # no portrait face
    assert co.cast_face_scores([[], []], {0: A}, ListFaces()) == {0: None}  # no face in any frame
    assert co.cast_face_scores([[A]], {}, ListFaces()) == {}


def test_identity_by_cast():
    assert co.identity_by_cast([{0: 1.0, 1: None}, {0: 0.5}]) == pytest.approx(0.75)
    assert co.identity_by_cast([{0: None}, {}]) is None


def _result(status="ok", tries=1):
    return co.SceneResult(status, tries, 0.8, 0.0, False, False, "cut", None)


def test_script_scene_json():
    s = co.ScriptSceneResult(3, _result("weak", 2), "synced", 2, 0.61234)
    assert s.to_json() == {"index": 3, "ok": False, "fallback": False, "lipsync": "synced", "segments": 2,
                           "face": 0.612, "status": "weak", "tries": 2}
    with pytest.raises(ValueError):
        co.ScriptSceneResult(0, _result(), "maybe", 1, None)


def test_script_coherency_json_shape():
    scenes = [co.ScriptSceneResult(0, _result(), "synced", 1, 0.9),
              co.ScriptSceneResult(1, _result("fallback", 3), "none", 1, None)]
    partial = co.script_coherency_json(scenes, pictures=(3, 4), voices=(2, 2), identity=None, cut=None, final=False)
    assert partial["kind"] == "script" and partial["score"] is None and partial["cut"] is None
    assert partial["pictures"] == {"done": 3, "total": 4} and partial["voices"] == {"done": 2, "total": 2}
    assert partial["weak"] == 1 and [s["index"] for s in partial["scenes"]] == [0, 1]
    done = co.script_coherency_json(scenes, pictures=(4, 4), voices=(2, 2), identity=0.71234,
                                    cut={"line": 40, "lines": 90}, final=True)
    assert isinstance(done["score"], int) and 0 <= done["score"] <= 50  # half the scenes are fallbacks
    assert done["identity"] == 0.712 and done["cut"] == {"line": 40, "lines": 90}
    assert set(done) == {"kind", "v", "pictures", "voices", "scenes", "score", "identity", "weak", "cut"}
    json.dumps(done)  # numbers, booleans and fixed words only
