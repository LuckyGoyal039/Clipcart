"""clipcart-bench: the M5 test bench command line.

GPU commands (run, resume, calibrate --make, subjects pilot/build/dev) need the local GPU
venv:  uv run --project local_gpu clipcart-bench ...   and the local worker STOPPED (they take the
GPU lock and check that 3.5 GiB of VRAM is free; otherwise exit 2 "stop the local worker first"). Everything else also runs in the workspace venv.

stderr: one progress line per image. stdout: one final ASCII JSON line. Exit codes: 0 ok, 2 refused
(bad input or a failed check), 3 paused (a guard stopped the run; resume continues it).
"""

from __future__ import annotations

import argparse
import json
import sys
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Final

from clipcart_bench import config as cfg
from clipcart_bench import store
from clipcart_bench import subjects as sj
from clipcart_bench.ledger import Ledger, LedgerError, read_state, write_json_atomic
from clipcart_bench.gpu import GpuBusy, GpuLockHeld
from clipcart_bench.runner import ConfigMismatch
from clipcart_bench.plan import mode_prompt_ids
from clipcart_bench.prompts import BENCH_DIR, PromptSetError, canonical_sha256, load_prompt_set

EXIT_OK: Final[int] = 0
EXIT_REFUSED: Final[int] = 2
EXIT_PAUSED: Final[int] = 3
REPO_DIR: Final[Path] = BENCH_DIR.parents[1]
COMMITTED_SET: Final[str] = "subjects-v1"
CAL_FILE: Final[Path] = BENCH_DIR / "calibration" / "cal-v1.json"


class Refused(Exception):
    pass


# --------------------------------------------------------------------------- runtime
@dataclass
class Runtime:
    """Models and helpers for a GPU command. Built by `real_runtime` or by a test."""

    engine: Any
    faces: Any
    gpu_type: str
    sface: Any = None
    clip: Any = None
    empty_cache: Callable[[], None] | None = None
    run_job_fn: Any = None
    lock: Any = None
    watchdog: Any = None
    maker_factory: Callable[[bool], Any] | None = None
    use_watchdog: bool = False
    methods: tuple[str, ...] | None = None  # face methods run_job_fn accepts; None = ask the installed core
    cost_basis: str | None = None  # where the images are made (summary costBasis); None = the laptop GPU

    def close(self) -> None:
        if self.watchdog is not None:
            self.watchdog.stop()
        if self.lock is not None:
            self.lock.release()


RuntimeFactory = Callable[[argparse.Namespace, bool], Runtime]  # (args, need_engine)


def real_runtime(args: argparse.Namespace, need_engine: bool) -> Runtime:  # pragma: no cover - GPU only
    from clipcart_bench import bench_weights as bw
    from clipcart_bench import gpu
    from clipcart_core import weights

    lock = gpu.GpuLock().acquire()
    try:
        gpu.vram_preflight()
        try:
            from clipcart_local.worker import load_face_models, load_models
        except ImportError:
            raise Refused("GPU commands run in the local GPU venv: uv run --project local_gpu clipcart-bench ...") from None
        import torch

        if need_engine:
            engine, faces, _ms = load_models(getattr(args, "offload", "group"))
        else:
            engine, faces, _ms = load_face_models()
        models = weights.default_models_dir()
        sface = clip = None
        if bw.check(models).ok:
            from clipcart_bench.scorers import CLIP_DIR, OnnxSFace, HfClip

            sface = OnnxSFace(bw.bench_dir(models) / bw.SFACE_DEST)
            clip = HfClip(bw.bench_dir(models) / CLIP_DIR)

        def maker(with_ipa: bool) -> Any:
            from clipcart_bench.subject_maker import SdxlMaker

            if with_ipa and not bw.check(models, with_maker=True).ok:
                raise Refused("subject maker models missing: run `clipcart-bench fetch-models --with-maker`")
            return SdxlMaker(models, with_ip_adapter=with_ipa, offload=getattr(args, "offload", "group"))

        return Runtime(engine=engine, faces=faces, gpu_type=torch.cuda.get_device_name(0), sface=sface, clip=clip,
                       empty_cache=torch.cuda.empty_cache, lock=lock, maker_factory=maker, use_watchdog=True)
    except BaseException:
        lock.release()
        raise


# --------------------------------------------------------------------------- helpers
def out_json(obj: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(obj, sort_keys=True, ensure_ascii=True, default=str) + "\n")
    sys.stdout.flush()


def err(msg: str) -> None:
    sys.stderr.write(msg + "\n")
    sys.stderr.flush()


def committed_paths() -> tuple[Path, Path]:
    d = BENCH_DIR / "subjects"
    return d / f"{COMMITTED_SET}.json", d / COMMITTED_SET


def private_paths(name: str = "subjects-private") -> tuple[Path, Path]:
    root = store.private_root()
    return root / f"{name}.json", root / name


def scopes_today() -> dict[str, str]:
    """Each subject's consent scope as the manifests and consent records allow it today."""
    cman, _ = committed_paths()
    pman, _ = private_paths()
    return store.current_scopes(cman, pman, store.private_root() / "consent")


def load_calibration(mode: str) -> tuple[dict[str, Any], str | None]:
    from clipcart_bench import workflows as wf

    if CAL_FILE.is_file():
        rec = json.loads(CAL_FILE.read_text(encoding="utf-8"))
        status = wf.calibration_status(rec)
        if status == "failed":
            raise Refused(f"{CAL_FILE.name} did not pass its gate; the bench stops (see its problems list; the owner "
                          "may accept it with `calibrate --accept-provisional --reason ...`)")
        th = wf.threshold_from_record(rec)
        if status == "provisional":
            w = th["tauCiWidth"]
            err(f"calibration is PROVISIONAL (owner override {th['calibrationOverride']['date']}): tau CI width "
                f"arcface {w['arcface']}, sface {w['sface']} > {th['maxTauCiWidth']}")
        return th, th["calibrationSha256"]
    if mode != "smoke":
        raise Refused(f"no {CAL_FILE.name}: run `clipcart-bench calibrate --make` first (quick/full need it)")
    return wf.provisional_threshold(), None


@dataclass
class SubjectSource:
    subjects: list[store.BenchSubject]
    set_name: str
    set_sha256: str
    mode: str


def load_run_subjects(args: argparse.Namespace, rt: Runtime, tau: float, tau_sface: float | None) -> SubjectSource:
    cache = cfg.bench_home() / "cache"
    shas: dict[str, str] = {}
    subjects: list[store.BenchSubject] = []
    if getattr(args, "dev_subject", False):
        man, root = private_paths("subjects-dev")
        if not man.exists():
            raise Refused("no dev subject: run `clipcart-bench subjects dev` first")
        subjects = store.load_subjects(man, root, rt.faces, tau, sface=rt.sface, cache_root=cache)
        shas["dev"] = sj.subject_set_sha256(store.read_manifest(man))
        name = "subjects-dev"
    else:
        man, root = committed_paths()
        if man.exists():
            subjects += store.load_subjects(man, root, rt.faces, tau, sface=rt.sface, cache_root=cache, committed=True)
            shas["committed"] = sj.subject_set_sha256(store.read_manifest(man))
        pman, proot = private_paths()
        if pman.exists():
            subjects += store.load_subjects(pman, proot, rt.faces, tau, sface=rt.sface, cache_root=cache,
                                            consent_dir=store.private_root() / "consent")
            shas["private"] = sj.subject_set_sha256(store.read_manifest(pman))
        name = COMMITTED_SET
    if not subjects:
        raise Refused("no frozen subjects (see `clipcart-bench subjects --help`)")
    synth = [s for s in subjects if s.kind == "synthetic"]
    mode = "synthetic" if len(synth) >= sj.MIN_SUBJECTS else ("F2" if synth else "F1")
    if getattr(args, "dev_subject", False):
        mode = "dev"
    return SubjectSource(subjects, name, canonical_sha256(shas), mode)


def pick_subjects(src: SubjectSource, mode: str, wanted: Sequence[str] | None) -> tuple[str, ...]:
    codes = [s.code for s in src.subjects]
    if wanted:
        missing = [c for c in wanted if c not in codes]
        if missing:
            raise Refused(f"unknown subjects {missing}")
        return tuple(wanted)
    n = cfg.MODE_SPECS[mode].subjects
    if mode != "smoke" and any(s.dev_only for s in src.subjects):
        raise Refused("dev subjects are smoke-only")
    return tuple(codes if n is None else codes[:n])


def build_config(args: argparse.Namespace, src: SubjectSource, cal_sha: str | None, methods: tuple[str, ...],
                 git: cfg.GitState) -> cfg.RunConfig:
    from clipcart_bench import bench_weights as bw
    from clipcart_core import weights
    from clipcart_core.photo_analysis import ANALYZER_VERSION

    mode = args.mode
    spec = cfg.MODE_SPECS[mode]
    ps = load_prompt_set(args.prompt_set)
    overrides: dict[str, Any] = {}
    steps, size = spec.steps, spec.size
    if args.steps is not None:
        steps = overrides["steps"] = int(args.steps)
    if args.subjects:
        overrides["subjects"] = list(args.subjects)
    codes = pick_subjects(src, mode, args.subjects)
    return cfg.RunConfig(
        name=cfg.check_run_name(args.name), mode=mode, methods=methods, subject_codes=codes,
        prompt_ids=mode_prompt_ids(mode, ps), seeds=spec.seeds,
        settings=cfg.GenSettings(width=size, height=size, steps=steps, guidance_scale=spec.guidance,
                                 identity_strength=spec.identity_strength),
        prompt_set_version=ps.version, prompt_set_sha256=ps.sha256, subject_set=src.set_name,
        subject_set_sha256=src.set_sha256, calibration_sha256=cal_sha, analyzer_version=ANALYZER_VERSION,
        model_revisions={**weights.model_revisions(), "bench": bw.BENCH_MANIFEST.sha256()},
        git_commit=git.commit, git_dirty=git.dirty, overrides=overrides,
    )


def choose_methods(mode: str, requested: Sequence[str], avail: Sequence[str] | None = None
                   ) -> tuple[tuple[str, ...], list[str]]:
    from clipcart_bench import runner

    methods = cfg.check_methods(requested)
    avail = tuple(avail) if avail is not None else runner.available_methods()
    notes: list[str] = []
    missing = [m for m in methods if m not in avail]
    if missing:
        if mode != "smoke":
            raise Refused(f"this core cannot run {missing} yet (it accepts {list(avail)}); merge track B first")
        notes.append(f"skipped {missing}: not available in this core (smoke only)")
        methods = tuple(m for m in methods if m in avail)
        if not methods:
            raise Refused("no runnable method")
    return methods, notes


# --------------------------------------------------------------------------- commands
def cmd_run(args: argparse.Namespace, factory: RuntimeFactory, *, resume: bool = False) -> int:
    from clipcart_bench.gpu import Watchdog, keep_awake
    from clipcart_bench.runner import Guards, LocalExecutor, Runner, worst_case_cost
    from clipcart_bench.scorers import OutputScorer

    run_dir = cfg.run_dir(args.name)
    if resume:
        state = read_state(run_dir)
        if state is None:
            raise Refused(f"no run named {args.name}")
        saved = state["config"]
        args.mode = saved["mode"]
        args.prompt_set = saved["prompt_set_version"]
        args.steps = saved["overrides"].get("steps")
        args.subjects = saved["overrides"].get("subjects")
        args.methods = saved["methods"]
        args.dev_subject = saved["subject_set"] == "subjects-dev"
    elif read_state(run_dir) is not None:
        raise Refused(f"run {args.name} exists: use `clipcart-bench resume {args.name}` or a new name")
    git = cfg.git_state(REPO_DIR, runner=getattr(args, "_git_runner", None))
    spec = cfg.MODE_SPECS[args.mode]
    if git.dirty and not spec.allow_dirty:
        raise Refused(f"{args.mode} mode refuses a dirty git tree (commit first); smoke allows it")
    th, cal_sha = load_calibration(args.mode)
    cfg.check_methods(args.methods)  # lora and unknown names fail before any model loads
    rt = factory(args, True)
    try:
        methods, notes = choose_methods(args.mode, args.methods, rt.methods)
        if args.mode != "smoke" and (rt.sface is None or rt.clip is None):
            raise Refused("bench scoring models missing: run `clipcart-bench fetch-models`")
        if rt.sface is None or rt.clip is None:
            notes.append("SFace/CLIP models missing: those columns are empty (smoke only)")
        src = load_run_subjects(args, rt, th["arcface"], th.get("sface"))
        conf = build_config(args, src, cal_sha, methods, git)
        conf = conf.model_copy(update={"notes": tuple(notes)})
        executor = LocalExecutor(rt.engine, rt.faces, run_job_fn=rt.run_job_fn, gpu_type=rt.gpu_type,
                                 empty_cache_fn=rt.empty_cache,
                                 **({"cost_basis": rt.cost_basis} if rt.cost_basis else {}))
        guards = Guards(max_images=args.max_images, max_cost_usd=args.max_cost, max_minutes=args.max_minutes)
        worst = worst_case_cost(conf.n_images, executor.est_cost_per_image_usd)
        if worst > guards.max_cost_usd:
            raise Refused(f"worst-case cost ${worst:.2f} is above --max-cost ${guards.max_cost_usd:.2f}")
        scorer = OutputScorer(rt.faces, th["arcface"], sface=rt.sface, tau_sface=th.get("sface"), clip=rt.clip)
        runner = Runner(conf, run_dir, subjects=src.subjects, prompts=load_prompt_set(conf.prompt_set_version),
                        executor=executor, scorer=scorer, guards=guards, warm_up=not args.no_warmup,
                        watchdog=rt.watchdog, resume_hint=f"clipcart-bench resume {conf.name}")
        meta = {"threshold": th, "subjectMode": src.mode, "notes": notes,
                "subjects": {s.code: {"kind": s.kind, "scope": s.scope, "ceiling": s.ceiling, "devOnly": s.dev_only}
                             for s in src.subjects},
                "subjectFarPairs": store.subject_far_pairs(src.subjects, th["arcface"])}
        run_dir.mkdir(parents=True, exist_ok=True)
        write_json_atomic(run_dir / "meta.json", meta)
        write_reference_thumbs(run_dir, src.subjects)
        err(f"run {conf.name}: {conf.n_images} images, mode {conf.mode}, methods {list(methods)}")
        if rt.use_watchdog and rt.watchdog is None:
            rt.watchdog = runner.watchdog = Watchdog().start()
        with keep_awake():
            outcome = runner.run()
    finally:
        rt.close()
    if outcome.status == "done":
        write_summaries(run_dir)
    out_json({"run": args.name, **outcome.to_json()})
    return EXIT_OK if outcome.status == "done" else EXIT_PAUSED


def write_reference_thumbs(run_dir: Path, subjects: Sequence[store.BenchSubject]) -> None:
    """thumbs/ref-<code>.webp for subjects whose pictures may be shown (the sample grid's first column)."""
    from clipcart_bench.ledger import atomic_write
    from clipcart_bench.publish import ref_thumb_name
    from clipcart_bench.runner import make_thumb

    for s in subjects:
        if sj.allows_images(s.scope) and not s.dev_only:
            atomic_write(run_dir / "thumbs" / ref_thumb_name(s.code), make_thumb(s.target.reference_bytes))


def write_summaries(run_dir: Path, *, b: int | None = None, run_id: str | None = None) -> dict[str, Any]:
    from clipcart_bench.stats import B_DEFAULT
    from clipcart_bench.summary import build_summary

    state = read_state(run_dir)
    if state is None:
        raise Refused(f"no run in {run_dir}")
    meta = json.loads((run_dir / "meta.json").read_text(encoding="utf-8"))
    conf = cfg.RunConfig.model_validate(state["config"])
    recs = Ledger(run_dir).load()
    out = {}
    for variant in ("public", "local"):
        s = build_summary(recs, conf, subjects=meta["subjects"], threshold=meta["threshold"], state=state,
                          variant=variant, subject_far_pairs=meta.get("subjectFarPairs"),
                          subject_mode=meta.get("subjectMode", ""),
                          run_id=run_id, b=b or B_DEFAULT)
        d = s.model_dump(by_alias=True, mode="json")
        write_json_atomic(run_dir / ("summary.json" if variant == "public" else "summary-local.json"), d)
        out[variant] = d
    return out


def print_table(summary: dict[str, Any]) -> None:
    def f(v: Any, ci: Any = None) -> str:
        if v is None:
            return "-"
        s = f"{v:.3f}" if isinstance(v, float) else str(v)
        return s + (f" [{ci[0]:.3f},{ci[1]:.3f}]" if ci else "")

    th = summary["threshold"]
    err(f"{summary['name']} ({summary['variant']}): {summary['subjectCount']} subjects, {summary['imageCount']} images,"
        f" tau={th['arcface']}{' (provisional, uncalibrated)' if th['provisional'] else ''}")
    if th.get("calibrationStatus") == "provisional":
        w = th.get("tauCiWidth") or {}
        err(f"  calibration PROVISIONAL (owner override): tau CI width arcface {w.get('arcface')}, "
            f"sface {w.get('sface')} > gate {th.get('maxTauCiWidth')}")
    for m in summary["leaderboard"]:
        err(f"  {m['faceMethod']:<12} pass {f(m['identityPassRate'], m['identityPassRateCi95'])}"
            f"  no-copy {f(m['identityPassRateNoCopy'])}  arcface {f(m['arcfaceMean'])}  clip {f(m['clipMean'])}"
            f"  pose-copy {f(m['poseCopyRate'])}  floor {f(m['floor'])}  failed {m['failedCount']}")
    if summary.get("headline"):
        err("  " + summary["headline"])


def cmd_report(args: argparse.Namespace) -> int:
    run_dir = cfg.run_dir(args.name)
    out = write_summaries(run_dir, b=args.b)
    print_table(out[args.variant])
    out_json({"run": args.name, "summary": str(run_dir / "summary.json"), "local": str(run_dir / "summary-local.json")})
    return EXIT_OK


def cmd_status(args: argparse.Namespace) -> int:
    run_dir = cfg.run_dir(args.name)
    state = read_state(run_dir)
    if state is None:
        raise Refused(f"no run named {args.name}")
    recs = Ledger(run_dir).load()
    conf = cfg.RunConfig.model_validate(state["config"])
    out_json({"run": args.name, "status": state["status"], "done": len(recs), "total": conf.n_images,
              "failed": sum(1 for r in recs.values() if r["status"] == "failed"), "sessions": len(state["sessions"]),
              "configSha256": state["configSha256"]})
    return EXIT_OK


def cmd_fetch(args: argparse.Namespace) -> int:  # pragma: no cover - network
    from clipcart_bench import bench_weights as bw

    res = bw.fetch(with_maker=args.with_maker)
    out_json({"bench": str(bw.bench_dir()), **{k: v for k, v in res.items() if k != "memberSha256"}})
    return EXIT_OK


def cmd_calibrate(args: argparse.Namespace, factory: RuntimeFactory) -> int:
    from clipcart_bench import workflows as wf

    pool_path = wf.pool_path_for(cfg.bench_home() / "calibration", args.recipe)
    scale = args.scale if args.recipe == "siblings" else None
    if args.scale is not None and args.recipe != "siblings":
        raise Refused("--scale is for --recipe siblings (the IP-Adapter scale)")
    if args.reason is not None and not args.accept_provisional:
        raise Refused("--reason goes with --accept-provisional")
    if args.accept_provisional and args.make:
        raise Refused("--accept-provisional recomputes from the saved pool: run it without --make")
    if not args.make:
        if not pool_path.exists():
            raise Refused(f"no {args.recipe} calibration pool yet: use --make ({wf.DEFAULT_RECIPE}: GPU, about 1.8 h)")
        pool = wf.open_pool(pool_path, args.recipe, scale)
        rec = wf.calibration_record(pool, b=args.b, topped_up=pool.made > wf.CAL_FIRST)
        if args.accept_provisional:
            if pool.made < wf.CAL_FIRST + wf.CAL_TOPUP and not rec["passed"]:
                raise Refused(f"only {pool.made} identities: finish `calibrate --make` (incl. the top-up) before an override")
            import datetime as _dt

            rec = wf.accept_provisional(rec, reason=args.reason or "",
                                        date=args.date or _dt.date.today().isoformat())
        write_json_atomic(CAL_FILE, rec)
    else:
        pool = wf.open_pool(pool_path, args.recipe, scale)  # refuse a mismatched pool before loading models
        err(f"calibration recipe {args.recipe}: {pool.made} identities already in {pool_path.name}")
        rt = factory(args, False)
        try:
            maker = rt.maker_factory(args.recipe == "siblings")  # siblings need IP-Adapter
            rec = wf.run_calibration(maker, rt.faces, CAL_FILE, pool_path, sface=rt.sface, b=args.b, progress=err,
                                     recipe=args.recipe, scale=scale)
        finally:
            rt.close()
    a = rec["arcface"]
    status = wf.calibration_status(rec)
    out_json({"passed": rec["passed"], "status": status, "recipe": rec["pool"]["recipe"], "tau": a["tau"],
              "tauCi95": a["tau_ci95"], "tauCiWidth": rec.get("gate", {}).get("tauCiWidth"),
              "nIdentities": a["n_identities"], "identitiesMade": rec["pool"]["identitiesMade"],
              "nImpostor": a["n_impostor"], "nGenuine": a["n_genuine"], "problems": a["problems"],
              "toppedUp": rec["pool"]["toppedUp"], "file": str(CAL_FILE)})
    return EXIT_OK if status in ("passed", "provisional") else EXIT_REFUSED


def cmd_subjects(args: argparse.Namespace, factory: RuntimeFactory) -> int:
    from clipcart_bench import workflows as wf

    staging_man = cfg.bench_home() / "subjects-staging" / f"{COMMITTED_SET}.json"
    staging_root = staging_man.parent / COMMITTED_SET
    sub = args.sub
    if sub == "add":
        return subjects_add(args)
    if sub == "withdraw":
        return subjects_withdraw(args)
    if sub in ("review", "freeze", "list"):
        return subjects_review(args, staging_man, staging_root, freeze=sub == "freeze")
    th, _ = load_calibration("quick" if sub != "dev" else "smoke")
    rt = factory(args, sub == "dev")
    try:
        if sub == "dev":
            return subjects_dev(args, rt, th)
        maker = rt.maker_factory(True)
        start = 0 if sub == "pilot" else args.start
        count = 2 if sub == "pilot" else args.candidates
        built = []
        for idx in range(start, start + count):
            b = wf.build_identity(maker, rt.faces, idx, tau=th["arcface"], scale=args.scale, sface=rt.sface,
                                  tau_sface=th.get("sface"))
            wf.stage_built(b, staging_man, staging_root, scale=args.scale)
            built.append({"code": b.ident.code, "accepted": b.result.accepted, "reasons": b.result.reasons,
                          "replaced": len(b.log.replaced), "dropped": len(b.log.dropped)})
            err(f"{b.ident.code}: {'pass' if b.result.accepted else 'refused: ' + '; '.join(b.result.reasons)}")
        passing = sum(1 for x in built if x["accepted"])
        step = sj.next_build_step("pilot" if sub == "pilot" else ("batch" if args.stage == "batch" else "replacement"),
                                  passing, start + count, pilot_retried=args.scale != sj.PILOT_SCALE)
        out_json({"built": built, "next": step.__dict__})
    finally:
        rt.close()
    return EXIT_OK


def subjects_dev(args: argparse.Namespace, rt: Runtime, th: dict[str, Any]) -> int:
    from clipcart_bench import workflows as wf
    from clipcart_bench.runner import LocalExecutor

    ref_path = Path(args.reference) if args.reference else REPO_DIR / "ai_worker/core/tests/fixtures/synthetic_face_a.webp"
    ex = LocalExecutor(rt.engine, rt.faces, run_job_fn=rt.run_job_fn, gpu_type=rt.gpu_type)
    ref = ref_path.read_bytes()

    def generate(scene: str, seed: int) -> bytes | None:
        raw = {"baseModel": "sdxl", "faceMethod": "instantid", "prompt": scene, "numImages": 1, "seed": seed,
               "settings": {"width": 768, "height": 768, "steps": args.steps, "guidanceScale": 5.0,
                            "identityStrength": 0.8}}
        o = ex.generate(raw, ref, f"bench-dev-{seed}", None)
        err(f"dev photo {seed}: {o['status']}")
        return o.get("imageWebp") if o["status"] == "succeeded" else None

    man, root = private_paths("subjects-dev")
    res, entry = wf.build_dev_subject(generate, ref, rt.faces, tau=th["arcface"], manifest=man, photo_root=root,
                                      sface=rt.sface)
    out_json({"code": wf.DEV_CODE, "devOnly": True, "gates": {k: v.get("pass") for k, v in res.gates.items()
                                                               if isinstance(v, dict) and "pass" in v},
              "holdouts": len(res.holdout_ids), "manifest": str(man)})
    return EXIT_OK


def cpu_models() -> tuple[Any, Any]:  # pragma: no cover - needs the local face models
    """Face analyzer (+ SFace when fetched) on the CPU; no GPU lock needed."""
    from clipcart_bench import bench_weights as bw
    from clipcart_bench.scorers import OnnxSFace
    from clipcart_core import weights
    from clipcart_core.face import InsightFaceAnalyzer

    models = weights.default_models_dir()
    sface = OnnxSFace(bw.bench_dir(models) / bw.SFACE_DEST) if bw.check(models).ok else None
    return InsightFaceAnalyzer(models), sface


def subjects_add(args: argparse.Namespace) -> int:
    """Consented real person. Photos are copied OUTSIDE the repo (bench home, not OneDrive). The
    signed consent record is read but NOT stored: the manifest keeps the code, photo hashes and the
    record's sha256 and date, and a stub {code, scope, date, sha256} is kept for the scope re-check.
    The scope comes from the signed record, never from a flag."""
    rec = sj.read_consent(Path(args.consent))
    if rec.code != args.code:
        raise Refused(f"the consent record is for {rec.code}, not {args.code}")
    files = sorted(p for p in Path(args.dir).iterdir() if p.suffix.lower() in (".jpg", ".jpeg", ".png", ".webp"))
    if len(files) < sj.MIN_ACCEPTED:
        raise Refused(f"need at least {sj.MIN_ACCEPTED} photos (taken on 2 or more days)")
    th, _ = load_calibration("quick")
    faces, sface = cpu_models()
    sources = [sj.PhotoSource(p.read_bytes(), f"file:{sj.file_sha256(p.read_bytes())[:16]}", {"file": p.name})
               for p in files]
    photos = sj.analyze_sources(sources, faces, sface=sface)
    res = sj.decide_subject(args.code, photos, th["arcface"])
    # Only a stub (code, scope, date, sha256) is kept, never the signed statement, which can carry
    # the person's name. Deleting the stub (`subjects withdraw`) withdraws the consent.
    store.write_consent_stub(store.private_root() / "consent", rec)
    man, root = private_paths()
    store.freeze_subject(man, root, args.code, kind="consented", scope=rec.scope, descriptor=args.descriptor,
                         photos=photos, data={p.id: s.data for p, s in zip(photos, sources, strict=True)}, result=res,
                         extra={"consentSha256": rec.sha256, "consentDate": rec.date}, set_name="subjects-private")
    out_json({"code": args.code, "scope": rec.scope, "accepted": res.accepted, "reasons": res.reasons,
              "photos": len(files), "manifest": str(man)})
    return EXIT_OK if res.accepted else EXIT_REFUSED


def subjects_withdraw(args: argparse.Namespace) -> int:
    """Withdraw a consented subject: its consent stub is deleted, so it counts as `local` from now on
    (no rows, no images, nothing in a public summary on the next sync or publish)."""
    if not sj.CONSENTED_CODE.match(args.code):
        raise Refused("only consented subjects (S1xx) can be withdrawn")
    p = store.private_root() / "consent" / f"{args.code}.json"
    existed = p.exists()
    p.unlink(missing_ok=True)
    out_json({"code": args.code, "withdrawn": True, "hadConsent": existed,
              "next": "run `clipcart-bench sync <run>` for every synced run to remove its rows and images"})
    return EXIT_OK


def subjects_review(args: argparse.Namespace, man: Path, root: Path, *, freeze: bool) -> int:
    if not man.exists():
        raise Refused("nothing staged yet (run `subjects pilot`)")
    data = store.read_manifest(man)
    rows = [{"code": s["code"], "status": s["status"], "reasons": s["reasons"],
             "gates": {k: v.get("pass") for k, v in s["gates"].items() if isinstance(v, dict) and "pass" in v}}
            for s in data["subjects"]]
    if freeze:
        if not args.reviewed:
            raise Refused("freeze needs --reviewed: the owner checked the contact sheet (no real or famous lookalike)")
        cman, croot = committed_paths()
        keep = [s for s in data["subjects"] if s["status"] == "accepted" and (not args.codes or s["code"] in args.codes)]
        import shutil

        for s in keep:
            for ph in s["photos"]:
                dst = croot / ph["file"]
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(root / ph["file"], dst)
        frozen = {"set": COMMITTED_SET, "analyzerVersion": data.get("analyzerVersion"), "subjects": keep}
        sj.check_committed_manifest(frozen)
        write_json_atomic(cman, frozen)
        out_json({"frozen": [s["code"] for s in keep], "manifest": str(cman)})
        return EXIT_OK
    out_json({"staged": rows, "contactSheet": str(write_contact_sheet(data, root, man.parent / "contact-sheet.png"))})
    return EXIT_OK


def write_contact_sheet(data: dict[str, Any], root: Path, out: Path) -> Path:
    from PIL import Image

    tile = 128
    rows = data["subjects"]
    n = max((len(s["photos"]) for s in rows), default=1)
    sheet = Image.new("RGB", (tile * n, tile * max(1, len(rows))), (255, 255, 255))
    for r, s in enumerate(rows):
        for c, ph in enumerate(s["photos"]):
            with Image.open(root / ph["file"]) as im:
                im = im.convert("RGB")
                im.thumbnail((tile, tile))
                sheet.paste(im, (c * tile, r * tile))
    sheet.save(out)
    return out


def cmd_sync(args: argparse.Namespace) -> int:  # pragma: no cover - needs psycopg + network
    from clipcart_bench import sync

    res = sync.sync_from_env(cfg.run_dir(args.name), schema=args.schema)
    out_json(res)
    return EXIT_OK


def cmd_publish(args: argparse.Namespace) -> int:  # pragma: no cover - needs psycopg + network
    from clipcart_bench import publish

    res = publish.publish_from_env(cfg.run_dir(args.name), do_stage=args.stage, base_url=args.base_url,
                                   repo=REPO_DIR)
    out_json(res)
    return EXIT_OK


# --------------------------------------------------------------------------- parser
def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="clipcart-bench", description=__doc__.splitlines()[0])
    sub = p.add_subparsers(dest="cmd", required=True)

    f = sub.add_parser("fetch-models", help="fetch CLIP + SFace (and with --with-maker the IP-Adapter) to <models>/bench")
    f.add_argument("--with-maker", action="store_true")

    c = sub.add_parser("calibrate", help="threshold tau from an out-of-pool set of synthetic identities (cal-v1.json)")
    c.add_argument("--make", "--make-sheets", dest="make", action="store_true",
                   help="render the calibration identities (GPU; siblings: 5 renders per identity, about 1.8 h for 32, "
                        "top-up about 0.9 h). --make-sheets is the old name and does the same")
    c.add_argument("--recipe", choices=("siblings", "sheet"), default="siblings",
                   help="siblings (default): seed face + 4 IP-Adapter photos per identity; sheet: one 2x2 SDXL sheet "
                        "cut into 4 tiles (1 of 11 usable on the RTX 4050; kept for comparison)")
    c.add_argument("--scale", type=float, default=None, help="IP-Adapter scale for siblings (default 0.6)")
    c.add_argument("--b", type=int, default=2000)
    c.add_argument("--offload", default="group",
                   help="where the maker keeps its weights (the engine's modes; group fits 6 GB, model spills)")
    c.add_argument("--accept-provisional", action="store_true",
                   help="OWNER OVERRIDE: keep a failed gate's tau as PROVISIONAL (recorded in cal-v1.json and on every "
                        "run summary). Needs --reason; recomputes from the saved pool (no --make)")
    c.add_argument("--reason", help="why the owner accepts the failed gate (required with --accept-provisional)")
    c.add_argument("--date", help="date of the owner's decision, YYYY-MM-DD (default today)")

    s = sub.add_parser("subjects", help="make, review, freeze or add bench subjects")
    ss = s.add_subparsers(dest="sub", required=True)
    for name in ("pilot", "build"):
        x = ss.add_parser(name)
        x.add_argument("--scale", type=float, default=0.6)
        x.add_argument("--offload", default="group")
        if name == "build":
            x.add_argument("--candidates", type=int, default=4)
            x.add_argument("--start", type=int, default=2)
            x.add_argument("--stage", choices=("batch", "replacement"), default="batch")
    for name in ("review", "list"):
        ss.add_parser(name)
    fr = ss.add_parser("freeze")
    fr.add_argument("--reviewed", action="store_true")
    fr.add_argument("--codes", nargs="*")
    a = ss.add_parser("add")
    a.add_argument("--code", required=True)
    a.add_argument("--dir", required=True)
    a.add_argument("--consent", required=True)
    a.add_argument("--descriptor", required=True, help="coarse, e.g. 'a man in his 30s with short brown hair'")
    w = ss.add_parser("withdraw", help="withdraw a consented subject (deletes its consent stub)")
    w.add_argument("--code", required=True)
    d = ss.add_parser("dev", help="a smoke-only subject made with InstantID from a committed fixture (GPU, about 4 min)")
    d.add_argument("--reference")
    d.add_argument("--steps", type=int, default=8)
    d.add_argument("--offload", default="group")

    def run_opts(x: argparse.ArgumentParser) -> None:
        x.add_argument("--max-images", type=int)
        x.add_argument("--max-cost", type=float, default=1.0)
        x.add_argument("--max-minutes", type=float)
        x.add_argument("--no-warmup", action="store_true")
        x.add_argument("--offload", default="group")

    r = sub.add_parser("run", help="start a run")
    r.add_argument("--mode", choices=cfg.MODES, required=True)
    r.add_argument("--name", required=True)
    r.add_argument("--methods", nargs="+", default=list(cfg.METHODS_DEFAULT))
    r.add_argument("--subjects", nargs="+")
    r.add_argument("--steps", type=int)
    r.add_argument("--prompt-set", default="v1")
    r.add_argument("--dev-subject", action="store_true", help="smoke only: use the dev subject (S90)")
    run_opts(r)
    rs = sub.add_parser("resume", help="continue a paused run")
    rs.add_argument("name")
    run_opts(rs)
    st = sub.add_parser("status")
    st.add_argument("name")
    rp = sub.add_parser("report", help="write summary.json (public) and summary-local.json, print the table")
    rp.add_argument("name")
    rp.add_argument("--variant", choices=("public", "local"), default="local")
    rp.add_argument("--b", type=int)
    sy = sub.add_parser("sync", help="copy a run to Neon (one transaction) and its public images to storage")
    sy.add_argument("name")
    sy.add_argument("--schema", default="public")
    pb = sub.add_parser("publish", help="stage thumbs + summary, then go live")
    pb.add_argument("name")
    g = pb.add_mutually_exclusive_group(required=True)
    g.add_argument("--stage", action="store_true")
    g.add_argument("--go-live", action="store_true")
    pb.add_argument("--base-url", default="https://clipcart.vercel.app")
    return p


def main(argv: Sequence[str] | None = None, *, factory: RuntimeFactory | None = None) -> int:
    args = build_parser().parse_args(argv)
    fac = factory or real_runtime
    try:
        if args.cmd == "run":
            if args.dev_subject and args.mode != "smoke":
                raise Refused("--dev-subject is smoke-only")
            return cmd_run(args, fac)
        if args.cmd == "resume":
            return cmd_run(args, fac, resume=True)
        if args.cmd == "status":
            return cmd_status(args)
        if args.cmd == "report":
            return cmd_report(args)
        if args.cmd == "fetch-models":
            return cmd_fetch(args)
        if args.cmd == "calibrate":
            return cmd_calibrate(args, fac)
        if args.cmd == "subjects":
            return cmd_subjects(args, fac)
        if args.cmd == "sync":
            return cmd_sync(args)
        if args.cmd == "publish":
            return cmd_publish(args)
    except (Refused, PromptSetError, sj.SubjectError, cfg.NotAvailableYet, ValueError, ConfigMismatch,
            LedgerError, GpuLockHeld, GpuBusy) as exc:
        err(f"refused: {exc}")
        out_json({"error": type(exc).__name__, "message": str(exc)})
        return EXIT_REFUSED
    return EXIT_REFUSED


def entrypoint() -> None:  # pragma: no cover
    raise SystemExit(main())
