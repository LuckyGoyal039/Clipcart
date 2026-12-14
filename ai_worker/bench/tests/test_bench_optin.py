"""Opt-in tests with REAL models. Never part of the default run.

  -m localmodels   SFace on the committed fixtures (needs `clipcart-bench fetch-models`; CPU only)
  -m benchgpu      the real smoke: dev subject + smoke run on the laptop GPU (stop the local worker;
                   run with the local GPU venv: <venv-gpu>/Scripts/python -m pytest bench/tests/test_bench_optin.py -m benchgpu)
"""

from __future__ import annotations

import json

import numpy as np
import pytest

from clipcart_bench import bench_weights as bw


@pytest.mark.localmodels
def test_sface_self_similarity_and_genuine_above_impostor(local_models, fixture_paths):
    if not bw.check(local_models).ok:
        pytest.skip("bench scoring models missing: clipcart-bench fetch-models")
    from clipcart_bench.scorers import OnnxSFace
    from clipcart_core.face import InsightFaceAnalyzer
    from clipcart_core.images import load_reference
    from clipcart_core.scoring import primary_face

    faces = InsightFaceAnalyzer(local_models)
    sface = OnnxSFace(bw.bench_dir(local_models) / bw.SFACE_DEST)

    def emb(rgb):
        f = primary_face(faces.detect(rgb))
        assert f is not None
        return sface(rgb, f.kps)

    a = load_reference(fixture_paths["a"].read_bytes()).rgb
    b = load_reference(fixture_paths["b"].read_bytes()).rgb
    ea, ea_flip, eb = emb(a), emb(np.ascontiguousarray(a[:, ::-1])), emb(b)
    genuine, impostor = float(ea @ ea_flip), float(ea @ eb)
    assert genuine > 0.8, genuine
    assert genuine > impostor, (genuine, impostor)


@pytest.mark.benchgpu
@pytest.mark.localmodels
def test_real_smoke_on_the_laptop_gpu(local_models, tmp_path, monkeypatch, capsys):
    pytest.importorskip("clipcart_local.worker", reason="run with the local GPU venv")
    from clipcart_bench import cli

    monkeypatch.setenv("CLIPCART_BENCH_HOME", str(tmp_path))
    assert cli.main(["subjects", "dev", "--steps", "8"]) == 0
    capsys.readouterr()
    code = cli.main(["run", "--mode", "smoke", "--name", "smoke-gpu-test", "--dev-subject"])
    out = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
    assert code == 0 and out["status"] == "done" and out["failed"] == 0
    s = json.loads((tmp_path / "runs" / "smoke-gpu-test" / "summary-local.json").read_text())
    rows = {m["faceMethod"]: m for m in s["leaderboard"]}
    assert rows["instantid"]["faceDetectRate"] == 1.0
    if "prompt_only" in rows:
        assert rows["instantid"]["arcfaceMean"] > rows["prompt_only"]["arcfaceMean"]
