"""The multi-step bench jobs, written against small interfaces so they run with fakes in tests:

  calibration   per identity: seed face -> 4 IP-Adapter sibling photos (recipe "siblings", default; or
                one 2x2 sheet -> 4 tiles, recipe "sheet") -> usable identities -> tau (ArcFace, SFace)
                -> cal-v1.json
  candidates    seed face -> 14 sibling renders with drift replacement -> gates -> staging manifest
  dev subject   a smoke-only subject (never publishable) for a quick real-GPU check of the plumbing

A `maker` needs: plain(prompt, seed, size=, steps=) -> PIL image and
sibling(seed_face, prompt, seed, scale=, size=, steps=) -> PIL image.
"""

from __future__ import annotations

import json
import os
import re
import time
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
# "siblings" (default): seed face + 4 IP-Adapter sibling photos per identity, the subjects' proven path.
# "sheet": one plain SDXL 2x2 sheet cut into 4 tiles. Kept for comparison; 1 of 11 usable on the RTX 4050.
RECIPES: Final[tuple[str, ...]] = ("siblings", "sheet")
DEFAULT_RECIPE: Final[str] = "siblings"
CAL_SCALE: Final[float] = sj.PILOT_SCALE
# A seed face that is not one clear face cannot condition 4 siblings of one person: skip their renders.
SEED_FACE_FATAL: Final[frozenset[str]] = frozenset({"unreadable", "too_small", "no_face", "multiple_faces"})


class PoolMismatch(ValueError):
    """A saved pool was made with another recipe (or scale): never mix them in one tau."""


@dataclass
class CalPool:
    arcface: dict[str, list[np.ndarray]] = field(default_factory=dict)
    sface: dict[str, list[np.ndarray]] = field(default_factory=dict)
    refused: list[dict[str, Any]] = field(default_factory=list)
    made: int = 0  # identities attempted (sheets for the sheet recipe)
    recipe: str = DEFAULT_RECIPE
    scale: float | None = CAL_SCALE  # IP-Adapter scale (siblings only)


def pool_path_for(cal_dir: Path, recipe: str) -> Path:
    """Each recipe has its own pool file, so an old sheet pool is never resumed as siblings."""
    return cal_dir / ("cal-v1-pool.npz" if recipe == "sheet" else f"cal-v1-{recipe}-pool.npz")


def _check_recipe(recipe: str) -> None:
    if recipe not in RECIPES:
        raise ValueError(f"unknown calibration recipe {recipe!r} (one of {list(RECIPES)})")


def _identity_sources(maker: Any, faces: FaceAnalyzer, i: int, pool: CalPool
                      ) -> tuple[mk.Identity, int, list[sj.PhotoSource] | None, str | None]:
    """(identity, seed, the 4 photos, or None and why the seed face failed)."""
    ident = mk.calibration_identity(i)
    if pool.recipe == "sheet":
        seed = mk.CAL_SEED_BASE + i
        img = maker.plain(mk.sheet_prompt(ident), seed, size=mk.SHEET_SIZE, steps=mk.SHEET_STEPS)
        return ident, seed, mk.tiles_as_sources(img, ident, seed), None
    seed = mk.cal_seed_face_seed(i)
    seed_face = maker.plain(mk.seed_face_prompt(ident), seed, size=mk.SIBLING_SIZE, steps=mk.SIBLING_STEPS)
    checked = sj.analyze_sources([sj.PhotoSource(mk.to_webp(seed_face), f"cal-seed:{seed}")], faces)[0]
    reject = checked.facts.quality_reject
    if reject in SEED_FACE_FATAL:
        return ident, seed, None, f"seed face has no single clear face ({reject}); its 4 siblings were not rendered"
    assert pool.scale is not None
    return ident, seed, mk.calibration_siblings(maker, ident, i, seed_face, scale=pool.scale), None


def make_calibration_pool(maker: Any, faces: FaceAnalyzer, indices: Sequence[int], *, sface: sj.SFaceFn | None = None,
                          pool: CalPool | None = None, recipe: str | None = None, scale: float | None = None,
                          progress: Callable[[str], None] | None = None, save_to: Path | None = None) -> CalPool:
    """Render and score one identity per index (4 photos each). With `save_to` the pool is saved after
    EVERY identity, so a crash in a multi-hour run loses at most one identity and `run_calibration`
    continues from `pool.made`."""
    if pool is None:
        r = recipe or DEFAULT_RECIPE
        _check_recipe(r)
        pool = CalPool(recipe=r, scale=(CAL_SCALE if scale is None else scale) if r == "siblings" else None)
    elif recipe is not None and recipe != pool.recipe:
        raise PoolMismatch(f"the saved pool was made with recipe {pool.recipe!r}, not {recipe!r}")
    unit = "tile" if pool.recipe == "sheet" else "photo"
    for i in indices:
        t0 = time.monotonic()
        ident, seed, sources, why = _identity_sources(maker, faces, i, pool)
        pool.made += 1
        photos = sj.analyze_sources(sources, faces, sface=sface) if sources is not None else []
        if why is None and not all(p.usable for p in photos):
            each = ", ".join(p.facts.quality_reject or ("ok" if p.usable else "no_embedding") for p in photos)
            why = f"a {unit} has no usable face ({each})"
        elif why is None:
            d = decide(ident.code, sj.photo_ins(photos))
            if len(d.accepted) != 4:
                rej = ", ".join(f"{k} x{v}" for k, v in d.summary()["byReason"].items())
                why = f"decide accepts {len(d.accepted)} of 4 {unit}s as one person" + (f" ({rej})" if rej else "")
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
            progress(f"calibration {pool.recipe} {ident.code}: {'refused: ' + why if why else 'ok'}"
                     f" ({time.monotonic() - t0:.0f} s; {len(pool.arcface)} usable of {pool.made})")
    return pool


def save_pool(pool: CalPool, path: Path) -> None:
    arrays = {f"a__{k}": np.stack(v) for k, v in pool.arcface.items()}
    arrays.update({f"s__{k}": np.stack(v) for k, v in pool.sface.items()})
    meta = {"refused": pool.refused, "made": pool.made, "recipe": pool.recipe, "scale": pool.scale}
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    with open(tmp, "wb") as fh:  # a file object, so numpy does not add ".npz"; then an atomic swap
        np.savez(fh, meta=np.array(json.dumps(meta)), **arrays)
    os.replace(tmp, path)


def load_pool(path: Path) -> CalPool:
    with np.load(path, allow_pickle=False) as z:
        meta = json.loads(str(z["meta"]))
        # pools saved before the recipe was recorded can only be sheet pools
        pool = CalPool(refused=meta["refused"], made=meta["made"], recipe=meta.get("recipe", "sheet"),
                       scale=meta.get("scale"))
        for k in z.files:
            if k.startswith("a__"):
                pool.arcface[k[3:]] = list(z[k])
            elif k.startswith("s__"):
                pool.sface[k[3:]] = list(z[k])
    return pool


def calibration_record(pool: CalPool, *, b: int = cal.B_CAL, topped_up: bool = False) -> dict[str, Any]:
    arc = _calibrate_or_fail(pool.arcface, "arcface", b)
    common ={"recipe": pool.recipe, "identitiesMade": pool.made, "usableIdentities": len(pool.arcface),
              "refused": pool.refused, "toppedUp": topped_up}
    if pool.recipe == "sheet":
        unit = "tiles"
        pool_info = {**common, "sheetsMade": pool.made, "seedBase": mk.CAL_SEED_BASE, "sheetSize": mk.SHEET_SIZE,
                     "sheetSteps": mk.SHEET_STEPS}
        genuine_note = "Genuine tiles share the gallery's render: the TAR is an optimistic ceiling."
    else:
        unit = "photos"
        pool_info = {**common, "seedBase": mk.CAL_SIBLING_SEED_BASE, "maker": "sdxl+ip-adapter-plus-face",
                     "ipAdapterScale": pool.scale, "size": mk.SIBLING_SIZE, "steps": mk.SIBLING_STEPS,
                     "slots": list(mk.CAL_SIBLING_SLOTS), "photosPerIdentity": cal.TILES}
        genuine_note = ("Genuine photos are separate renders but share one seed face (the IP-Adapter image): "
                        "the TAR is an optimistic ceiling.")
    rec: dict[str, Any] = {
        "version": "cal-v1",
        "analyzerVersion": ANALYZER_VERSION,
        "statistic": f"cos(probe, unit mean of {cal.GALLERY_K} gallery {unit}), same as the bench's holdout centroid",
        "pool": pool_info,
        "arcface": arc,
        "sface": _calibrate_or_fail(pool.sface, "sface", b) if len(pool.sface) >= 2 else None,
        "notes": [
            "Impostor pairs share identities; CIs resample identities, so they reflect the real information.",
            genuine_note,
            "Never refit on bench results.",
        ],
    }
    rec["passed"] = bool(arc["passed"])
    rec["status"] = "passed" if rec["passed"] else "failed"
    rec["gate"] = {"minIdentities": cal.MIN_IDENTITIES, "minImpostors": cal.MIN_IMPOSTORS,
                   "maxTauCiWidth": cal.MAX_TAU_CI_WIDTH,
                   "tauCiWidth": {"arcface": tau_ci_width(rec["arcface"]), "sface": tau_ci_width(rec["sface"])}}
    return rec


def tau_ci_width(metric: Mapping[str, Any] | None) -> float | None:
    ci = (metric or {}).get("tau_ci95")
    return None if not ci else round(float(ci[1]) - float(ci[0]), 4)


# --------------------------------------------------------------------------- owner override
def accept_provisional(rec: Mapping[str, Any], *, reason: str, date: str, approved_by: str = "owner") -> dict[str, Any]:
    """A failed gate kept as a PROVISIONAL calibration, on the owner's explicit, recorded decision.
    The gate is not loosened: `passed` stays False, the failed checks and CI widths are written next
    to the reason, and every run on it says `calibrationStatus: provisional`."""
    reason = (reason or "").strip()
    if rec.get("passed"):
        raise ValueError("the calibration gate passed: there is nothing to accept as provisional")
    if not reason:
        raise ValueError("--accept-provisional needs --reason (why the owner accepts a failed gate)")
    if len(reason) > 1000:
        raise ValueError("--reason is longer than 1000 characters")
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", date):
        raise ValueError(f"bad date {date!r} (YYYY-MM-DD)")
    a = rec["arcface"]
    if a.get("tau") is None:
        raise ValueError("no tau to accept (too few usable identities)")
    s = rec.get("sface") or {}
    out = {**rec, "status": "provisional"}
    out["override"] = {
        "kind": "provisional", "approvedBy": approved_by, "date": date, "reason": reason,
        "failedChecks": {"arcface": list(a.get("problems", [])), "sface": list(s.get("problems", []))},
        "tauCiWidth": {"arcface": tau_ci_width(a), "sface": tau_ci_width(s or None)},
        "maxTauCiWidth": cal.MAX_TAU_CI_WIDTH,
    }
    return out


def calibration_status(rec: Mapping[str, Any]) -> str:
    """passed | provisional | failed. Provisional needs a failed gate AND a complete owner override."""
    status = rec.get("status", "passed" if rec.get("passed") else "failed")
    if rec.get("passed") and status == "passed":
        return "passed"
    o = rec.get("override") or {}
    if (status == "provisional" and not rec.get("passed") and o.get("kind") == "provisional"
            and str(o.get("reason", "")).strip() and o.get("approvedBy") and o.get("date")
            and rec.get("arcface", {}).get("tau") is not None):
        return "provisional"
    return "failed"


def _calibrate_or_fail(identities: Mapping[str, Sequence[Any]], metric: str, b: int) -> dict[str, Any]:
    """cal.calibrate as JSON; with fewer than 2 usable identities a failed gate, not a crash (so the
    top-up still runs and the refusal reasons still reach cal-v1.json)."""
    if len(identities) >= 2:
        return cal.calibrate(identities, metric=metric, b=b).to_json()
    n = len(identities)
    return {"metric": metric, "tau": None, "tau_ci95": None, "far_target": cal.FAR_TARGET, "far_observed": None,
            "far_observed_ci95": None, "tar_ceiling": None, "tar_ceiling_ci95": None, "n_identities": n,
            "n_impostor": 0, "n_genuine": 0, "gallery_k": cal.GALLERY_K, "bootstrap": {},
            "problems": [f"only {n} usable identities (need {cal.MIN_IDENTITIES})"], "passed": False}


def threshold_from_record(rec: Mapping[str, Any]) -> dict[str, Any]:
    """The summary's threshold block from a cal-v1.json record."""
    a, s = rec["arcface"], rec.get("sface") or {}
    return {
        "arcface": a["tau"], "arcfaceCi95": a["tau_ci95"], "sface": s.get("tau"), "sfaceCi95": s.get("tau_ci95"),
        "far": a["far_target"], "farObserved": a["far_observed"], "farObservedCi95": a["far_observed_ci95"],
        "tarCeiling": a["tar_ceiling"], "tarCeilingCi95": a["tar_ceiling_ci95"], "nImpostor": a["n_impostor"],
        "nGenuine": a["n_genuine"], "nIdentities": a["n_identities"], "provisional": False,
        "calibrationSha256": canonical_sha256(rec), **calibration_fields(rec),
    }


def calibration_fields(rec: Mapping[str, Any]) -> dict[str, Any]:
    """The calibration's status, tau CI widths and (provisional only) the owner's override."""
    status = calibration_status(rec)
    if status == "failed":
        raise ValueError("a failed calibration has no threshold (accept it as provisional or rerun it)")
    o = rec.get("override") or {}
    return {
        "calibrationStatus": status,
        "tauCiWidth": {"arcface": tau_ci_width(rec["arcface"]), "sface": tau_ci_width(rec.get("sface"))},
        "maxTauCiWidth": cal.MAX_TAU_CI_WIDTH,
        "calibrationOverride": ({"reason": o["reason"], "date": o["date"], "approvedBy": o["approvedBy"]}
                                if status == "provisional" else None),
    }


def provisional_threshold() -> dict[str, Any]:
    """No calibration at all (smoke only): a fixed tau, flagged. Not the owner's provisional override."""
    return {"arcface": PROVISIONAL_TAU, "arcfaceCi95": None, "sface": PROVISIONAL_TAU_SFACE, "sfaceCi95": None,
            "far": 0.01, "farObserved": None, "farObservedCi95": None, "tarCeiling": None, "tarCeilingCi95": None,
            "nImpostor": 0, "nGenuine": 0, "nIdentities": 0, "provisional": True, "calibrationSha256": None,
            "calibrationStatus": "none", "tauCiWidth": {"arcface": None, "sface": None},
            "maxTauCiWidth": cal.MAX_TAU_CI_WIDTH, "calibrationOverride": None}


def open_pool(pool_path: Path, recipe: str, scale: float | None = None) -> CalPool:
    """The saved pool (to resume) or a new one; refuses a pool made with another recipe or scale."""
    _check_recipe(recipe)
    want_scale = (CAL_SCALE if scale is None else scale) if recipe == "siblings" else None
    if not pool_path.exists():
        return CalPool(recipe=recipe, scale=want_scale)
    pool = load_pool(pool_path)
    if pool.recipe != recipe:
        raise PoolMismatch(f"{pool_path.name} was made with recipe {pool.recipe!r}, not {recipe!r}")
    if recipe == "siblings" and pool.scale != want_scale:
        raise PoolMismatch(f"{pool_path.name} was made at IP-Adapter scale {pool.scale}, not {want_scale}; "
                           "use the same scale or move the pool away")
    return pool


def run_calibration(maker: Any, faces: FaceAnalyzer, out: Path, pool_path: Path, *, sface: sj.SFaceFn | None = None,
                    b: int = cal.B_CAL, progress: Callable[[str], None] | None = None,
                    recipe: str = DEFAULT_RECIPE, scale: float | None = None) -> dict[str, Any]:
    """32 identities; if the gate fails, ONE pre-declared top-up of 16; if it still fails, stop.
    Resumes from the saved pool (one identity is the unit of saving)."""
    pool = open_pool(pool_path, recipe, scale)
    have = pool.made
    if have < CAL_FIRST:
        make_calibration_pool(maker, faces, range(have, CAL_FIRST), sface=sface, pool=pool, progress=progress,
                              save_to=pool_path)
    topup_started = pool.made > CAL_FIRST  # a crash during the top-up: finish all 16 before reading the gate
    if not topup_started:
        rec = calibration_record(pool, b=b)
        if rec["passed"]:
            write_json_atomic(out, rec)
            return rec
        if progress:
            progress(f"calibration gate failed after {pool.made} identities ({'; '.join(rec['arcface']['problems'])});"
                     f" the one pre-declared top-up of {CAL_TOPUP} starts")
    if pool.made < CAL_FIRST + CAL_TOPUP:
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
