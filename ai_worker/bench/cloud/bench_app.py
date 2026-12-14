"""Modal app `clipcart-bench`: run the SAME bench CLI (clipcart_bench.cli.main) on a Modal L4 GPU.

Why: a run on the 6 GB laptop GPU takes hours and ~11 GB of laptop RAM. This app runs the unchanged
bench code in a container; only the runtime (which models, which GPU) is built here instead of by
`cli.real_runtime`, which is tied to the laptop (GPU lock, VRAM check, the local worker's loaders).

What stays on the laptop: calibration (cal-v1.json) and the frozen subjects are COMMITTED files and
reach the container inside the code snapshot; `sync` and `publish` run locally, so no database or
storage secret ever goes to Modal (the container also has no network: block_network=True).

Code = one commit. The launcher exports `git archive <commit>` of ai_worker/core + ai_worker/bench into
CLIPCART_BENCH_SNAPSHOT and passes the commit; the run records that commit with a clean tree, which
is true because the container holds exactly that commit's files.

Volumes (no keep-warm, max 1 container, strict timeouts, retries 0):
  clipcart-bench-weights  /models     core SDXL + InstantID + face models, and <models>/bench (CLIP, SFace)
  clipcart-bench-home     /benchhome  CLIPCART_BENCH_HOME: runs/<name> (ledger, images, thumbs, summaries)

Usage (repo root; Modal CLI logged in; costs money, so an explicit opt-in):
    set CLIPCART_BENCH_MODAL=1
    set CLIPCART_BENCH_SNAPSHOT=<dir with ai_worker/core and ai_worker/bench from git archive>
    modal run ai_worker/bench/cloud/bench_app.py::fetch_weights
    modal run --detach ai_worker/bench/cloud/bench_app.py::bench --commit <sha> --argv "run --mode quick --name q1"
    modal volume get clipcart-bench-home runs/q1 <laptop bench home>/runs/q1
    modal app stop clipcart-bench
"""

from __future__ import annotations

import os
from pathlib import Path

import modal

APP_NAME = "clipcart-bench"
WEIGHTS_VOLUME = "clipcart-bench-weights"
HOME_VOLUME = "clipcart-bench-home"
MODELS = "/models"
HOME = "/benchhome"
REPO = "/repo"
GPU = "L4"  # cheapest Modal GPU that holds SDXL + InstantID + ControlNet in fp16 without offload
RUN_TIMEOUT_S = 9900  # 2 h 45 min: quick's --max-minutes 150 plus model load
FETCH_TIMEOUT_S = 3600
OPT_IN_ENV = "CLIPCART_BENCH_MODAL"
COST_BASIS = f"modal_gpu (Nvidia {GPU}, billed per second by Modal; not metered per image)"

if modal.is_local() and os.environ.get(OPT_IN_ENV) != "1":
    raise RuntimeError(f"bench_app runs paid Modal GPUs: set {OPT_IN_ENV}=1 in your own shell to use it")

_SNAPSHOT = os.environ.get("CLIPCART_BENCH_SNAPSHOT", "")
# Exported from uv.lock (the cloud worker's list: core + its deps). Only read on the laptop, at image build;
# inside the container this file sits at /root/bench_app.py and the path is never used.
_HERE = Path(__file__).resolve()
_REQUIREMENTS = (_HERE.parents[2] / "worker" / "requirements.modal.txt") if len(_HERE.parents) > 2 else _HERE

app = modal.App(APP_NAME)
weights_vol = modal.Volume.from_name(WEIGHTS_VOLUME, create_if_missing=True)
home_vol = modal.Volume.from_name(HOME_VOLUME, create_if_missing=True)

image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("libglib2.0-0", "libxcb1", "libgl1")  # cv2 5.x imports libxcb even in the headless build
    .uv_pip_install(requirements=[str(_REQUIREMENTS)])
    .run_commands('python -c "import cv2, torch, diffusers, onnxruntime, insightface"')
    .env({
        "PYTHONPATH": f"{REPO}/ai_worker/core/src:{REPO}/ai_worker/bench/src",
        "CLIPCART_MODELS_DIR": MODELS,
        "CLIPCART_BENCH_HOME": HOME,
        "PYTHONIOENCODING": "utf-8",
    })
)
if modal.is_local():
    if not (Path(_SNAPSHOT) / "ai_worker" / "bench" / "src").is_dir():
        raise RuntimeError("set CLIPCART_BENCH_SNAPSHOT to a `git archive` of ai_worker/core + ai_worker/bench")
    image = image.add_local_dir(str(Path(_SNAPSHOT) / "ai_worker"), f"{REPO}/ai_worker")

OFFLINE = {"HF_HUB_OFFLINE": "1", "TRANSFORMERS_OFFLINE": "1", "HF_HUB_DISABLE_TELEMETRY": "1"}


@app.function(image=image, cpu=2, memory=8192, timeout=FETCH_TIMEOUT_S, max_containers=1, retries=0,
              volumes={MODELS: weights_vol})
def fetch_weights() -> dict:
    """Idempotent: core weights (diffusion + face) and the bench scorers (CLIP, SFace) into the Volume.
    No subject maker (IP-Adapter): the subjects are already frozen in the repo."""
    from clipcart_bench import bench_weights as bw
    from clipcart_core import weights as w

    core = w.fetch(Path(MODELS), include_diffusion=True)
    bench = bw.fetch(Path(MODELS))
    weights_vol.commit()
    return {"core": {k: v for k, v in core.items() if k != "memberSha256"},
            "bench": {k: v for k, v in bench.items() if k != "memberSha256"}}


@app.function(image=image, gpu=GPU, cpu=4, memory=24576, timeout=RUN_TIMEOUT_S, max_containers=1, retries=0,
              volumes={MODELS: weights_vol, HOME: home_vol}, block_network=True, env=OFFLINE)
def bench(argv: str, commit: str) -> dict:
    """`clipcart-bench <argv>` with a runtime built for this container. Returns the exit code."""
    import shlex
    import threading

    import torch

    from clipcart_bench import bench_weights as bw
    from clipcart_bench import cli
    from clipcart_bench import config as cfg
    from clipcart_bench.scorers import CLIP_DIR, HfClip, OnnxSFace
    from clipcart_core import weights as w
    from clipcart_core.engine import SdxlInstantIdEngine
    from clipcart_core.face import InsightFaceAnalyzer

    if not commit or len(commit) != 40:
        raise ValueError("pass the full commit sha the snapshot was archived from")
    # The container holds exactly `git archive <commit>`: that commit, clean.
    cfg.git_state = lambda repo, runner=None: cfg.GitState(commit, False)
    models = Path(MODELS)

    def factory(args, need_engine):
        status = w.check_ready(models)
        if not status.ok:
            raise cli.Refused(f"weights missing in the Volume: {list(status.problems)[:3]} (run fetch_weights)")
        if not bw.check(models).ok:
            raise cli.Refused("bench scorers missing in the Volume (run fetch_weights)")
        faces = InsightFaceAnalyzer(models)
        engine = SdxlInstantIdEngine.load(models, "cuda", dtype=torch.float16, offload="none") if need_engine else None
        return cli.Runtime(engine=engine, faces=faces, gpu_type=torch.cuda.get_device_name(0),
                           sface=OnnxSFace(bw.bench_dir(models) / bw.SFACE_DEST),
                           clip=HfClip(bw.bench_dir(models) / CLIP_DIR), empty_cache=torch.cuda.empty_cache,
                           use_watchdog=True, cost_basis=COST_BASIS)

    stop = threading.Event()

    def committer() -> None:  # the ledger survives a timeout or a watchdog exit (75): resume continues it
        while not stop.wait(60):
            try:
                home_vol.commit()
            except Exception:  # noqa: BLE001 - best effort; the final commit below still runs
                pass

    threading.Thread(target=committer, daemon=True).start()
    try:
        rc = cli.main(shlex.split(argv), factory=factory)
    finally:
        stop.set()
        home_vol.commit()
    return {"exit": rc, "commit": commit, "gpu": GPU}
