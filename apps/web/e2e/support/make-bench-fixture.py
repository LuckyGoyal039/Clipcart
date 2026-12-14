"""Writes apps/web/src/lib/leaderboard/fixture-run.json: a FAKE quick-mode run summary for tests and stories.

The numbers are invented (random draws below), but the JSON is made by the bench's own
`build_summary()` and validated by its `BenchmarkRun` model, so it has exactly the shape that
`clipcart-bench publish --stage` writes into eval_runs.summary. Never shown in production: the page
only renders summaries read from published eval_runs rows.

    cd ai_worker
    uv run --frozen --offline python ../apps/web/e2e/support/make-bench-fixture.py
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[3] / "ai_worker" / "bench" / "tests"))

from benchutil import make_config  # noqa: E402
from clipcart_bench.ledger import encode_vec  # noqa: E402
from clipcart_bench.summary import BenchmarkRun, build_summary  # noqa: E402

TAU = 0.31
SLUG = "fixture-quick"
SUBJECTS = ("S01", "S02", "S03", "S04")
SEEDS = (1001, 2002)
PROMPTS = tuple(f"{c}-1" for c in ("closeup", "upper_body", "full_body", "profile", "expression", "style",
                                    "lighting", "accessories"))
# per method: arcface mean, sd, face-detect rate, pose-copy rate, sface mean, clip mean, seconds, ref gap
METHOD = {
    "instantid": (0.52, 0.10, 0.97, 0.55, 0.43, 27.5, 46.0, 0.09),
    "prompt_only": (0.12, 0.06, 0.93, 0.04, 0.14, 30.2, 38.0, 0.01),
}
CAT_SHIFT = {"closeup": 0.06, "upper_body": 0.03, "full_body": -0.08, "profile": -0.07, "expression": 0.0,
             "style": -0.04, "lighting": 0.01, "accessories": -0.02}


def main() -> None:
    rng = np.random.default_rng(20261208)
    subj_eff = {s: rng.normal(0, 0.05) for s in SUBJECTS}
    base_emb = {(s, p): rng.normal(size=64) for s in SUBJECTS for p in PROMPTS}
    recs = {}
    for s in SUBJECTS:
        for p in PROMPTS:
            cat = p.rsplit("-", 1)[0]
            for seed in SEEDS:
                for m, (mu, sd, det, cp, sf, cl, sec, gap) in METHOD.items():
                    failed = rng.random() < 0.01
                    face = not failed and rng.random() < det
                    arc = float(np.clip(rng.normal(mu + subj_eff[s] + (CAT_SHIFT[cat] if m == "instantid" else 0), sd),
                                        -0.1, 0.9)) if face else None
                    copy = bool(face and rng.random() < (cp * (0.4 if cat == "profile" else 1)))
                    emb = base_emb[(s, p)] + rng.normal(scale=1.4 if m == "prompt_only" else 0.9, size=64)
                    emb = emb / np.linalg.norm(emb)
                    key = f"{s}|{p}|sdxl|{m}|{seed}"
                    recs[key] = {
                        "key": key, "subject": s, "pool": "synthetic", "promptId": p, "category": cat,
                        "baseModel": "sdxl", "faceMethod": m, "seed": seed,
                        "status": "failed" if failed else "succeeded", "faceDetected": face, "arcface": arc,
                        "arcfaceRef": None if arc is None else arc + gap + rng.normal(0, 0.02),
                        "identityPass": bool(arc is not None and arc >= TAU),
                        "sface": None if arc is None else float(np.clip(rng.normal(sf + subj_eff[s], 0.08), -0.1, 0.9)),
                        "sfacePass": bool(arc is not None and rng.random() < (0.8 if m == "instantid" else 0.05)),
                        "clip": None if failed else float(rng.normal(cl, 1.6)),
                        "poseCopy": copy if face else None, "kpsDist": 0.015 if copy else 0.12,
                        "runMs": int(rng.normal(sec, 3) * 1000), "costUsd": 0.0,
                        "otherScores": {o: float(rng.normal(0.08, 0.05)) for o in SUBJECTS if o != s} if face else {},
                        "clipEmb": encode_vec(emb), "facePose": None,
                    }
    conf = make_config("quick", name=SLUG, subjects=SUBJECTS, prompt_ids=PROMPTS, seeds=SEEDS,
                       git_commit="3f9c2a1d8e7b6c5a4f3e2d1c0b9a8f7e6d5c4b3a", subject_set="subjects-v1")
    threshold = {"arcface": TAU, "arcfaceCi95": [0.284, 0.339], "sface": 0.363, "sfaceCi95": [0.331, 0.401],
                 "far": 0.01, "farObserved": 0.0101, "farObservedCi95": [0.0062, 0.0151], "tarCeiling": 0.969,
                 "tarCeilingCi95": [0.906, 1.0], "nImpostor": 3968, "nGenuine": 32, "nIdentities": 32,
                 "provisional": False}
    subjects = {c: {"kind": "synthetic", "scope": "public-images", "ceiling": 0.71 + 0.02 * i}
                for i, c in enumerate(SUBJECTS)}
    state = {"finishedAt": "2026-12-08T23:41:07+00:00", "gpuType": "NVIDIA GeForce RTX 4050 Laptop GPU",
             "costBasis": "local_gpu (RTX 4050 Laptop)"}
    s = build_summary(recs, conf, subjects=subjects, threshold=threshold, state=state, subject_far=0.0123,
                      run_id="00000000-0000-4000-8000-000000000001", b=2000)
    out = s.model_dump(by_alias=True, mode="json")
    samples = []
    for p in PROMPTS:
        cat = p.rsplit("-", 1)[0]
        samples.append({"faceMethod": "reference", "subjectCode": "S01", "promptId": p, "category": cat, "seed": 1001,
                        "thumbUrl": f"/bench/{SLUG}/ref-S01.webp", "arcface": None, "pass": None})
        for m in ("prompt_only", "instantid"):
            r = recs[f"S01|{p}|sdxl|{m}|1001"]
            if r["status"] != "succeeded":
                continue
            samples.append({"faceMethod": m, "subjectCode": "S01", "promptId": p, "category": cat, "seed": 1001,
                            "thumbUrl": f"/bench/{SLUG}/S01__{p}__sdxl__{m}__1001.webp",
                            "arcface": None if r["arcface"] is None else round(r["arcface"], 4),
                            "pass": r["identityPass"]})
    out["samples"] = samples
    out = BenchmarkRun.model_validate(out).model_dump(by_alias=True, mode="json")
    dest = HERE.parents[1] / "src" / "lib" / "leaderboard" / "fixture-run.json"
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text(json.dumps(out, indent=1, sort_keys=True) + "\n", encoding="utf-8", newline="\n")
    print(dest, len(json.dumps(out)))


if __name__ == "__main__":
    main()
