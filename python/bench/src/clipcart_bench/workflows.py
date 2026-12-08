"""The multi-step bench jobs, written against small interfaces so they run with fakes in tests:

  calibration   sheets -> tiles -> usable identities -> tau (ArcFace and SFace) -> cal-v1.json
  candidates    seed face -> 14 sibling renders with drift replacement -> gates -> staging manifest
  dev subject   a smoke-only subject (never publishable) for a quick real-GPU check of the plumbing

A `maker` needs: plain(prompt, seed, size=, steps=) -> PIL image and
sibling(seed_face, prompt, seed, scale=, size=, steps=) -> PIL image.
"""

from __future__ import annotations

import json
import os
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Final

import numpy as np

from clipcart_bench import calibrate as cal
from clipcart_bench import store
from clipcart_bench import subject_maker as mk
from clipcart_bench import subjects as sj
from clipcart_bench.ledger import write_json_atomic
from clipcart_bench.prompts import canonical_sha256
from clipcart_core.face import FaceAnalyzer
from clipcart_core.photo_analysis import ANALYZER_VERSION
from clipcart_core.photo_set import decide

CAL_FIRST: Final[int] = 32
CAL_TOPUP: Final[int] = 16
PROVISIONAL_TAU: Final[float] = 0.28  # smoke only, when no calibration exists; flagged in the summary
PROVISIONAL_TAU_SFACE: Final[float] = 0.30


# --------------------------------------------------------------------------- calibration
@dataclass
class CalPool:
    arcface: dict[str, list[np.ndarray]] = field(default_factory=dict)
    sface: dict[str, list[np.ndarray]] = field(default_factory=dict)
    refused: list[dict[str, Any]] = field(default_factory=list)
    made: int = 0


def make_calibration_pool(maker: Any, faces: FaceAnalyzer, indices: Sequence[int], *, sface: sj.SFaceFn | None = None,
                          pool: CalPool | None = None, progress: Callable[[str], None] | None = None,
                          save_to: Path | None = None) -> CalPool:
    """Render and score sheets. With `save_to` the pool is saved after EVERY sheet, so a crash in a
    multi-hour run loses at most one sheet and `run_calibration` continues from `pool.made`."""
    pool = pool or CalPool()
    for i in indices:
        ident = mk.calibration_identity(i)
        seed = mk.CAL_SEED_BASE + i
        img = maker.plain(mk.sheet_prompt(ident), seed, size=mk.SHEET_SIZE, steps=mk.SHEET_STEPS)
        pool.made += 1
        photos = sj.analyze_sources(mk.tiles_as_sources(img, ident, seed), faces, sface=sface)
        why = None
        if not all(p.usable for p in photos):
            tiles = ", ".join(p.facts.quality_reject or ("ok" if p.usable else "no_embedding") for p in photos)
            why = f"a tile has no usable face ({tiles})"
        else:
            d = decide(ident.code, sj.photo_ins(photos))
            if len(d.accepted) != 4:
                why = f"decide accepts {len(d.accepted)} of 4 tiles as one person"
            elif sface is not None and any(p.sface_emb is None for p in photos):
                why = "no SFace embedding"
        if why:
            pool.refused.append({"identity": ident.code, "seed": seed, "reason": why})
        else:
            pool.arcface[ident.code] = [p.facts.embedding for p in photos]
            if sface is not None:
                pool.sface[ident.code] = [p.sface_emb for p in photos]
        if save_to is not None:
            save_pool(pool, save_to)
        if progress:
            progress(f"calibration sheet {ident.code}: {'refused: ' + why if why else 'ok'}")
    return pool


def save_pool(pool: CalPool, path: Path) -> None:
    arrays = {f"a__{k}": np.stack(v) for k, v in pool.arcface.items()}
    arrays.update({f"s__{k}": np.stack(v) for k, v in pool.sface.items()})
    meta = {"refused": pool.refused, "made": pool.made}
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    with open(tmp, "wb") as fh:  # a file object, so numpy does not add ".npz"; then an atomic swap
        np.savez(fh, meta=np.array(json.dumps(meta)), **arrays)
    os.replace(tmp, path)


def load_pool(path: Path) -> CalPool:
    with np.load(path, allow_pickle=False) as z:
        meta = json.loads(str(z["meta"]))
        pool = CalPool(refused=meta["refused"], made=meta["made"])
        for k in z.files:
            if k.startswith("a__"):
                pool.arcface[k[3:]] = list(z[k])
            elif k.startswith("s__"):
                pool.sface[k[3:]] = list(z[k])
    return pool


def calibration_record(pool: CalPool, *, b: int = cal.B_CAL, topped_up: bool = False) -> dict[str, Any]:
    arc = cal.calibrate(pool.arcface, metric="arcface", b=b)
    rec: dict[str, Any] = {
        "version": "cal-v1",
        "analyzerVersion": ANALYZER_VERSION,
        "statistic": f"cos(probe, unit mean of {cal.GALLERY_K} gallery tiles), same as the bench's holdout centroid",
        "pool": {"sheetsMade": pool.made, "usableIdentities": len(pool.arcface), "refused": pool.refused,
                 "toppedUp": topped_up, "seedBase": mk.CAL_SEED_BASE, "sheetSize": mk.SHEET_SIZE,
                 "sheetSteps": mk.SHEET_STEPS},
        "arcface": arc.to_json(),
        "sface": cal.calibrate(pool.sface, metric="sface", b=b).to_json() if len(pool.sface) >= 2 else None,
        "notes": [
            "Impostor pairs share identities; CIs resample identities, so they reflect the real information.",
            "Genuine tiles share the gallery's render: the TAR is an optimistic ceiling.",
            "Never refit on bench results.",
        ],
    }
    rec["passed"] = bool(arc.passed)
    return rec


def threshold_from_record(rec: Mapping[str, Any]) -> dict[str, Any]:
    """The summary's threshold block from a cal-v1.json record."""
    a, s = rec["arcface"], rec.get("sface") or {}
    return {
        "arcface": a["tau"], "arcfaceCi95": a["tau_ci95"], "sface": s.get("tau"), "sfaceCi95": s.get("tau_ci95"),
        "far": a["far_target"], "farObserved": a["far_observed"], "farObservedCi95": a["far_observed_ci95"],
        "tarCeiling": a["tar_ceiling"], "tarCeilingCi95": a["tar_ceiling_ci95"], "nImpostor": a["n_impostor"],
        "nGenuine": a["n_genuine"], "nIdentities": a["n_identities"], "provisional": False,
        "calibrationSha256": canonical_sha256(rec),
    }


def provisional_threshold() -> dict[str, Any]:
    return {"arcface": PROVISIONAL_TAU, "arcfaceCi95": None, "sface": PROVISIONAL_TAU_SFACE, "sfaceCi95": None,
            "far": 0.01, "farObserved": None, "farObservedCi95": None, "tarCeiling": None, "tarCeilingCi95": None,
            "nImpostor": 0, "nGenuine": 0, "nIdentities": 0, "provisional": True, "calibrationSha256": None}


def run_calibration(maker: Any, faces: FaceAnalyzer, out: Path, pool_path: Path, *, sface: sj.SFaceFn | None = None,
                    b: int = cal.B_CAL, progress: Callable[[str], None] | None = None) -> dict[str, Any]:
    """32 sheets; if the gate fails, ONE pre-declared top-up of 16; if it still fails, stop."""
    pool = load_pool(pool_path) if pool_path.exists() else CalPool()
    have = pool.made
    if have < CAL_FIRST:
        make_calibration_pool(maker, faces, range(have, CAL_FIRST), sface=sface, pool=pool, progress=progress,
                              save_to=pool_path)
    rec = calibration_record(pool, b=b)
    if not rec["passed"] and pool.made < CAL_FIRST + CAL_TOPUP:
        make_calibration_pool(maker, faces, range(pool.made, CAL_FIRST + CAL_TOPUP), sface=sface, pool=pool,
                              progress=progress, save_to=pool_path)
        rec = calibration_record(pool, b=b, topped_up=True)
    write_json_atomic(out, rec)
    return rec


# --------------------------------------------------------------------------- candidates
@dataclass
class Built:
    ident: mk.Identity
    result: sj.SubjectResult
    photos: list[sj.AnalyzedPhoto]
    data: dict[str, bytes]
    log: sj.BuildLog
    seed_face_sha256: str


def build_identity(maker: Any, faces: FaceAnalyzer, index: int, *, tau: float, scale: float,
                   sface: sj.SFaceFn | None = None, tau_sface: float | None = None,
                   identities: Sequence[mk.Identity] = mk.IDENTITIES, size: int = mk.SIBLING_SIZE,
                   steps: int = mk.SIBLING_STEPS) -> Built:
    ident = identities[index]
    seed_face = maker.plain(mk.seed_face_prompt(ident), mk.seed_face_seed(index), size=size, steps=steps)
    seed_face_bytes = mk.to_webp(seed_face)
    base = mk.sibling_renderer(maker, ident, index, seed_face, scale=scale, size=size, steps=steps)
    cache: dict[tuple[int, int], sj.PhotoSource] = {}

    def render(slot: int, attempt: int) -> sj.PhotoSource:
        if (slot, attempt) not in cache:
            cache[(slot, attempt)] = base(slot, attempt)
        return cache[(slot, attempt)]

    res, photos, log = sj.build_candidate(ident.code, render, faces, tau, sface=sface, tau_sface=tau_sface)
    by_ra = {(s.recipe["slot"], s.recipe["attempt"]): s for s in cache.values()}
    data = {p.id: by_ra[(p.recipe["slot"], p.recipe["attempt"])].data for p in photos}
    sf_sha = sj.file_sha256(seed_face_bytes)
    if any(p.sha256 == sf_sha or p.recipe.get("seed") == mk.seed_face_seed(index) for p in photos):
        raise sj.SubjectError(f"{ident.code}: the seed face ended up in the photo set")
    return Built(ident, res, photos, data, log, sf_sha)


def stage_built(b: Built, manifest: Path, photo_root: Path, *, scale: float) -> dict[str, Any]:
    idx = next(i for i, x in enumerate(mk.IDENTITIES) if x.code == b.ident.code)
    return store.freeze_subject(
        manifest, photo_root, b.ident.code, kind="synthetic", scope="public-images", descriptor=b.ident.coarse,
        photos=b.photos, data=b.data, result=b.result, recipe=mk.recipe(b.ident, idx, scale=scale),
        extra={"seedFaceSha256": b.seed_face_sha256}, set_name="subjects-v1",
    )


# --------------------------------------------------------------------------- dev subject (smoke only)
DEV_CODE: Final[str] = "S90"
DEV_SCENES: Final[tuple[str, ...]] = tuple(
    f"photo of a person, {a}, {e}, {bg}, {light}"
    for a, light, bg, _c, e in mk.SIBLING_SLOTS[:13]
)


def build_dev_subject(generate: Callable[[str, int], bytes | None], reference: bytes, faces: FaceAnalyzer, *,
                      tau: float, manifest: Path, photo_root: Path, sface: sj.SFaceFn | None = None
                      ) -> tuple[sj.SubjectResult, dict[str, Any]]:
    """Reference photo + 13 renders made by `generate(prompt, seed)` (the laptop's InstantID run_job).
    Gates are measured and recorded but NOT enforced (devOnly): InstantID-made photos copy the
    reference pose and favour InstantID, so this subject may only ever feed a smoke run."""
    sources = [sj.PhotoSource(reference, "dev-reference", {"slot": -1})]
    for k, scene in enumerate(DEV_SCENES):
        seed = 9_000_000 + k
        data = generate(scene, seed)
        if data is not None:
            sources.append(sj.PhotoSource(data, f"dev-instantid:{seed}", {"slot": k, "seed": seed, "scene": scene}))
    photos = sj.analyze_sources(sources, faces, sface=sface)
    res = sj.decide_subject(DEV_CODE, photos, tau, enforce=False)
    data = {p.id: s.data for p, s in zip(photos, sources, strict=True)}
    entry = store.freeze_subject(manifest, photo_root, DEV_CODE, kind="dev", scope="local",
                                 descriptor="a person", photos=photos, data=data, result=res, dev_only=True,
                                 extra={"note": "smoke-only dev subject; never publishable"},
                                 set_name="subjects-dev")
    return res, entry
