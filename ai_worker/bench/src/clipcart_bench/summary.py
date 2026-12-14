"""The run summary, in the camelCase shape of the openapi `BenchmarkRun` (pydantic, no jsonschema).

Two variants from the same ledger:
  local   every subject (also `local`-scope consented people); stays on the laptop
  public  only subjects whose consent scope allows numbers; local subjects leave no trace
          (their rows, their refs in the floor and their ceiling are all left out)
"""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Iterable, Mapping, Sequence
from typing import Any, Final, Literal

import numpy as np
from pydantic import BaseModel, ConfigDict
from pydantic.alias_generators import to_camel

from clipcart_bench import metrics as mx
from clipcart_bench import stats
from clipcart_bench.config import RunConfig
from clipcart_bench.ledger import decode_vec
from clipcart_bench.prompts import CATEGORIES, POSE_CHANGE_CATEGORIES
from clipcart_bench.subjects import allows_rows

BASELINE: Final[str] = "prompt_only"
BOOT_METRICS: Final[tuple[str, ...]] = (
    "identityPassRate",
    "identityPassRateNoCopy",
    "arcfaceMean",
    "sfaceMean",
    "sfacePassRate",
    "clipMean",
    "faceDetectRate",
    "poseCopyRate",
)
PLAIN_METRICS: Final[tuple[str, ...]] = ("refGap", "floor", "floorFar", "failureRate")
DIFF_METRICS: Final[tuple[str, ...]] = ("identityPassRate", "identityPassRateNoCopy", "arcfaceMean", "clipMean")

_CFG = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="forbid")


class _M(BaseModel):
    model_config = _CFG


Ci = list[float] | None


class MethodRow(_M):
    base_model: str
    face_method: str
    n: int
    failed_count: int
    failure_rate: float | None
    identity_pass_rate: float | None
    identity_pass_rate_ci95: Ci
    identity_pass_rate_no_copy: float | None
    identity_pass_rate_no_copy_ci95: Ci
    arcface_mean: float | None
    arcface_mean_ci95: Ci
    sface_mean: float | None
    sface_mean_ci95: Ci
    sface_pass_rate: float | None
    sface_pass_rate_ci95: Ci
    clip_mean: float | None
    clip_mean_ci95: Ci
    face_detect_rate: float | None
    face_detect_rate_ci95: Ci
    pose_copy_rate: float | None
    pose_copy_rate_ci95: Ci
    pose_copy_rate_profile: float | None
    diversity: float | None
    seconds_per_image: float | None
    seconds_per_image_p90: float | None
    cost_per_image_usd: str
    copies_reference: bool
    ref_gap: float | None
    floor: float | None
    floor_far: float | None
    identity_lift: float | None


class Threshold(_M):
    arcface: float
    arcface_ci95: Ci
    sface: float | None
    sface_ci95: Ci
    far: float
    far_observed: float | None
    far_observed_ci95: Ci
    tar_ceiling: float | None
    tar_ceiling_ci95: Ci
    n_impostor: int
    n_genuine: int
    n_identities: int
    provisional: bool  # no calibration at all: the fixed smoke tau
    # passed = the calibration gate passed; provisional = it failed and the owner accepted tau anyway
    # (calibration_override says who, when and why); none = no calibration (smoke only).
    calibration_status: Literal["passed", "provisional", "none"]
    tau_ci_width: dict[str, float | None]
    max_tau_ci_width: float
    calibration_override: dict[str, str] | None
    warning: bool
    subject_far: float | None
    floor_far: dict[str, float | None]


class PairedDiff(_M):
    a: str
    b: str
    metric: str
    value: float | None
    ci95: Ci
    flags: list[str]


class CategoryRow(_M):
    category: str
    ci_basis: str
    leaderboard: list[MethodRow]


class PoolRow(_M):
    pool: str
    subject_count: int
    leaderboard: list[MethodRow]


class Sample(_M):
    face_method: str
    subject_code: str
    prompt_id: str
    category: str
    seed: int
    thumb_url: str
    arcface: float | None
    pass_: bool | None  # null for the reference sample (openapi: [boolean, 'null'])

    model_config = ConfigDict(alias_generator=lambda n: "pass" if n == "pass_" else to_camel(n), populate_by_name=True,
                              extra="forbid")


class BenchmarkRun(_M):
    id: str | None
    name: str
    mode: str
    variant: Literal["public", "local"]
    base_models: list[str]
    subject_count: int
    image_count: int
    total_cost_usd: str
    git_commit: str
    finished_at: str | None
    prompt_set_version: str
    subject_set: str
    subject_mode: str
    cost_basis: str
    gpu_type: str
    ci_warning: str | None
    draft_settings: bool
    config: dict[str, Any]
    threshold: Threshold
    leaderboard: list[MethodRow]
    ceiling: float | None
    paired_diff: list[PairedDiff]
    headline: str | None
    ranking_flips_without_copies: bool
    by_category: list[CategoryRow]
    pools: list[PoolRow]
    samples: list[Sample]
    flags: list[str]


# --------------------------------------------------------------------------- rows
def to_rows(records: Iterable[Mapping[str, Any]]) -> list[mx.ImageRow]:
    out = []
    for r in records:
        out.append(
            mx.ImageRow(
                subject=r["subject"], pool=r["pool"], prompt_id=r["promptId"], category=r["category"],
                method=r["faceMethod"], seed=int(r["seed"]), status=r["status"],
                face_detected=bool(r.get("faceDetected")), arcface=r.get("arcface"),
                arcface_ref_score=r.get("arcfaceRef"), sface=r.get("sface"), clip=r.get("clip"),
                kps_dist=r.get("kpsDist"), pose_copy=r.get("poseCopy"), identity_pass=bool(r.get("identityPass")),
                sface_pass=bool(r.get("sfacePass")), run_ms=int(r.get("runMs") or 0),
                cost_usd=float(r.get("costUsd") or 0.0), other_scores=dict(r.get("otherScores") or {}),
                clip_emb=decode_vec(r.get("clipEmb")),
            )
        )
    return out


def complete_rows(rows: Sequence[mx.ImageRow], methods: Sequence[str]) -> list[mx.ImageRow]:
    """Keep the rows of cells (subject, prompt, seed) that every method has."""
    have: dict[tuple[str, str, int], set[str]] = defaultdict(set)
    for r in rows:
        have[(r.subject, r.prompt_id, r.seed)].add(r.method)
    need = set(methods)
    return [r for r in rows if need <= have[(r.subject, r.prompt_id, r.seed)]]


def _ci_w(ci: Sequence[float] | None) -> float | None:
    return None if not ci else round(float(ci[1]) - float(ci[0]), 4)


def _r(v: float | None, nd: int = 4) -> float | None:
    return None if v is None else round(float(v), nd)


def _ci(e: stats.Estimate) -> Ci:
    return None if e.ci95 is None else [round(e.ci95[0], 4), round(e.ci95[1], 4)]


def _leaderboard(
    rows: Sequence[mx.ImageRow], methods: Sequence[str], base_model: str, tau: float, b: int
) -> tuple[list[MethodRow], stats.BootResult | None, dict[str, stats.BootResult]]:
    fns = mx.make_metrics(tau)
    subjects = sorted({r.subject for r in rows})
    prompts = sorted({r.prompt_id for r in rows})
    by_metric: dict[str, stats.BootResult] = {}
    pairs = [(m, BASELINE) for m in methods if m != BASELINE and BASELINE in methods]
    for name in BOOT_METRICS:
        cells: dict[tuple[str, str, str], list[float]] = defaultdict(lambda: [0.0, 0.0])
        for r in rows:
            n, d = fns[name](r)
            c = cells[(r.subject, r.prompt_id, r.method)]
            c[0] += n
            c[1] += d
        num, den, _ = stats.cell_arrays({k: (v[0], v[1]) for k, v in cells.items()}, methods, subjects, prompts)
        by_metric[name] = stats.crossed_bootstrap(num, den, pairs=pairs, b=b)
    out: list[MethodRow] = []
    base_copy = None
    if BASELINE in methods:
        base_copy = by_metric["poseCopyRate"].estimates[BASELINE].value
    for m in methods:
        mrows = [r for r in rows if r.method == m]
        est = {k: by_metric[k].estimates[m] for k in BOOT_METRICS}
        plain = {k: mx.ratio(mrows, fns[k]) for k in PLAIN_METRICS}
        prof = [r for r in mrows if r.category in POSE_CHANGE_CATEGORIES]
        spi = mx.seconds_per_image(mrows)
        arc = est["arcfaceMean"].value
        out.append(
            MethodRow(
                base_model=base_model, face_method=m, n=len(mrows),
                failed_count=sum(1 for r in mrows if not r.ok), failure_rate=_r(plain["failureRate"]),
                identity_pass_rate=_r(est["identityPassRate"].value), identity_pass_rate_ci95=_ci(est["identityPassRate"]),
                identity_pass_rate_no_copy=_r(est["identityPassRateNoCopy"].value),
                identity_pass_rate_no_copy_ci95=_ci(est["identityPassRateNoCopy"]),
                arcface_mean=_r(arc), arcface_mean_ci95=_ci(est["arcfaceMean"]),
                sface_mean=_r(est["sfaceMean"].value), sface_mean_ci95=_ci(est["sfaceMean"]),
                sface_pass_rate=_r(est["sfacePassRate"].value), sface_pass_rate_ci95=_ci(est["sfacePassRate"]),
                clip_mean=_r(est["clipMean"].value, 2), clip_mean_ci95=_ci(est["clipMean"]),
                face_detect_rate=_r(est["faceDetectRate"].value), face_detect_rate_ci95=_ci(est["faceDetectRate"]),
                pose_copy_rate=_r(est["poseCopyRate"].value), pose_copy_rate_ci95=_ci(est["poseCopyRate"]),
                pose_copy_rate_profile=_r(mx.ratio(prof, fns["poseCopyRate"])),
                diversity=_r(mx.group_diversity(mrows)),
                seconds_per_image=spi["median"], seconds_per_image_p90=spi["p90"],
                cost_per_image_usd=f"{(sum(r.cost_usd for r in mrows) / max(1, len(mrows))):.4f}",
                copies_reference=mx.copies_reference(est["poseCopyRate"].value, base_copy) if m != BASELINE else False,
                ref_gap=_r(plain["refGap"]), floor=_r(plain["floor"]), floor_far=_r(plain["floorFar"]),
                identity_lift=_r(None if arc is None or plain["floor"] is None else arc - plain["floor"]),
            )
        )
    head = by_metric.get("identityPassRate")
    return out, head, by_metric


def build_summary(
    records: Mapping[str, Mapping[str, Any]],
    config: RunConfig,
    *,
    subjects: Mapping[str, Mapping[str, Any]],
    threshold: Mapping[str, Any],
    state: Mapping[str, Any],
    variant: Literal["public", "local"] = "public",
    subject_far: float | None = None,
    subject_far_pairs: Mapping[str, Mapping[str, Sequence[int]]] | None = None,
    subject_mode: str = "synthetic",
    run_id: str | None = None,
    b: int = stats.B_DEFAULT,
) -> BenchmarkRun:
    """`subjects[code]` = {kind, scope, ceiling}. `threshold` = the calibration fields + provisional.
    Every number of the public variant, threshold.subjectFar and threshold.warning included, is
    computed from the subjects that variant allows only."""
    from clipcart_bench.store import subject_far_from_pairs

    allowed = {c for c, s in subjects.items()
               if variant == "local" or (allows_rows(s["scope"]) and not s.get("devOnly"))}
    if subject_far_pairs is not None:  # per variant, from the stored pair counts (the CLI path)
        subject_far = subject_far_from_pairs(subject_far_pairs, allowed)[0]
    recs = [r for r in records.values() if r["subject"] in allowed and r["subject"] in config.subject_codes]
    rows = to_rows(recs)
    for r in rows:  # floor only over subjects of this variant
        r.other_scores = {k: v for k, v in r.other_scores.items() if k in allowed}
    methods = list(config.methods)
    rows = complete_rows(rows, methods)
    tau = float(threshold["arcface"])
    board, head, by_metric = _leaderboard(rows, methods, config.base_model, tau, b)

    diffs: list[PairedDiff] = []
    for name in DIFF_METRICS:
        for (a, c), e in by_metric[name].diffs.items():
            diffs.append(PairedDiff(a=a, b=c, metric=name, value=_r(e.value), ci95=_ci(e), flags=list(e.flags)))
    headline = None
    hd = next((d for d in diffs if d.metric == "identityPassRate"), None)
    if hd is not None and hd.value is not None:
        ci = "" if hd.ci95 is None else f" [{hd.ci95[0]:+.2f}, {hd.ci95[1]:+.2f}]"
        headline = f"{hd.a} - {hd.b} identity pass rate: {hd.value:+.2f}{ci}"

    rank = [m.face_method for m in sorted(board, key=lambda m: -(m.identity_pass_rate or 0))]
    rank_nc = [m.face_method for m in sorted(board, key=lambda m: -(m.identity_pass_rate_no_copy or 0))]
    flips = rank != rank_nc

    cats: list[CategoryRow] = []
    for cat in CATEGORIES:
        crow = [r for r in rows if r.category == cat]
        if not crow:
            continue
        lb, _, _ = _leaderboard(crow, methods, config.base_model, tau, b)
        n_prompts = len({r.prompt_id for r in crow})
        cats.append(CategoryRow(category=cat, ci_basis="subjects_only" if n_prompts <= 1 else "subjects_and_prompts",
                                leaderboard=lb))
    pools: list[PoolRow] = []
    for pool in ("synthetic", "consented"):
        prow = [r for r in rows if r.pool == pool]
        if not prow:
            continue
        lb, _, _ = _leaderboard(prow, methods, config.base_model, tau, b)
        pools.append(PoolRow(pool=pool, subject_count=len({r.subject for r in prow}), leaderboard=lb))

    floor_fars = {m.face_method: m.floor_far for m in board}
    fns = mx.make_metrics(tau)
    raw_floor_fars = [mx.ratio([r for r in rows if r.method == m], fns["floorFar"]) for m in methods]
    # decided on the UNROUNDED rates; the rounded ones are for display only
    warning = bool(threshold.get("warning")) or any(
        v is not None and v > mx.THRESHOLD_WARN_FAR for v in [subject_far, *raw_floor_fars])
    used = sorted({r.subject for r in rows})
    flags = list(head.flags) if head is not None else []
    if threshold.get("provisional"):
        flags.append("provisional_threshold")
    # A run from before calibration statuses existed could only load a PASSED calibration.
    cal_status = threshold.get("calibrationStatus") or ("none" if threshold.get("provisional") else "passed")
    if cal_status == "provisional":
        flags.append("provisional_calibration")
    widths = threshold.get("tauCiWidth") or {}
    if config.mode == "smoke":
        flags.append("smoke_never_published")
    ci_warning = next((f for f in flags if f in ("too_few_subjects", "few_subjects")), None)
    ceil_vals = [subjects[c].get("ceiling") for c in used if subjects[c].get("ceiling") is not None]
    th = Threshold(
        arcface=tau, arcface_ci95=threshold.get("arcfaceCi95"), sface=threshold.get("sface"),
        sface_ci95=threshold.get("sfaceCi95"), far=float(threshold.get("far", 0.01)),
        far_observed=threshold.get("farObserved"), far_observed_ci95=threshold.get("farObservedCi95"),
        tar_ceiling=threshold.get("tarCeiling"), tar_ceiling_ci95=threshold.get("tarCeilingCi95"),
        n_impostor=int(threshold.get("nImpostor", 0)), n_genuine=int(threshold.get("nGenuine", 0)),
        n_identities=int(threshold.get("nIdentities", 0)), provisional=bool(threshold.get("provisional")),
        calibration_status=cal_status,
        tau_ci_width={"arcface": widths.get("arcface", _ci_w(threshold.get("arcfaceCi95"))),
                      "sface": widths.get("sface", _ci_w(threshold.get("sfaceCi95")))},
        max_tau_ci_width=float(threshold.get("maxTauCiWidth", 0.08)),
        calibration_override=threshold.get("calibrationOverride") if cal_status == "provisional" else None,
        warning=warning, subject_far=_r(subject_far), floor_far=floor_fars,
    )
    total_cost = sum(r.cost_usd for r in rows)
    return BenchmarkRun(
        id=run_id, name=config.name, mode=config.mode, variant=variant, base_models=[config.base_model],
        subject_count=len(used), image_count=len(rows), total_cost_usd=f"{total_cost:.4f}",
        git_commit=config.git_commit, finished_at=state.get("finishedAt"),
        prompt_set_version=config.prompt_set_version, subject_set=config.subject_set, subject_mode=subject_mode,
        cost_basis=str(state.get("costBasis", "")), gpu_type=str(state.get("gpuType", "")), ci_warning=ci_warning,
        draft_settings=config.spec.draft_settings,
        config=public_config(config, allowed if variant == "public" else None),
        threshold=th, leaderboard=board,
        ceiling=_r(float(np.mean(ceil_vals)) if ceil_vals else None), paired_diff=diffs, headline=headline,
        ranking_flips_without_copies=flips, by_category=cats, pools=pools, samples=[], flags=sorted(set(flags)),
    )


def public_config(config: RunConfig, allowed: set[str] | None) -> dict[str, Any]:
    d = config.model_dump(mode="json")
    if allowed is not None:
        d["subject_codes"] = [c for c in d["subject_codes"] if c in allowed]
        if "subjects" in d.get("overrides", {}):
            d["overrides"] = {**d["overrides"], "subjects": [c for c in d["overrides"]["subjects"] if c in allowed]}
    return {to_camel(k): v for k, v in d.items()}
