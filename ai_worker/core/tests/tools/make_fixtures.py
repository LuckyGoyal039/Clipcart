"""One-off generator for the two synthetic face fixtures (plan step A12). Not a test; not shipped.

Plain SDXL (StableDiffusionXLPipeline) from the LOCAL pinned weights (fetch-local --with-diffusion),
768x768, 20 steps, CPU fp32 by default. Prompts describe generic FICTIONAL adults; A and B differ in
age, sex and hair. Each candidate is accepted only by the REAL face analyzer (InsightFaceAnalyzer):
exactly 1 face, det_score >= 0.8, face short side >= 128 px, and for B: cosine(A, B) < 0.3 on the
w600k_r50 scoring embeddings. Accepted images are written as WebP q=90 (no metadata) together with
PROVENANCE.md. Every candidate (accepted or not) is also saved as PNG in --work for an eyeball check.

    uv run --frozen --offline python core/tests/tools/make_fixtures.py --work <scratch dir>

Fallback (plan A12): if a candidate takes > 60 min on CPU or RAM runs out, run this same file from a
throwaway venv outside the lock with torch==2.14.1+cu130 and `--device cuda` (fp16 +
enable_model_cpu_offload on the 6 GB laptop GPU). The fixture is only a picture.

Memory plan (CPU fp32 SDXL is ~14 GB): the text encoders are loaded first, both prompts are encoded,
the encoders are freed, and only then the UNet + VAE are loaded.
"""

from __future__ import annotations

import argparse
import gc
import hashlib
import json
import sys
import time
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve()
FIXTURES = HERE.parents[1] / "fixtures"

SUBJECTS: dict[str, dict[str, Any]] = {
    "a": {
        "prompt": (
            "studio portrait photograph of a fictional woman in her early thirties with long dark curly hair, "
            "looking straight at the camera, neutral expression, head and shoulders, plain light grey background, "
            "soft even lighting, sharp focus, natural skin"
        ),
        "seeds": [1101, 1102, 1103, 1104, 1105, 1106],
    },
    "b": {
        "prompt": (
            "studio portrait photograph of a fictional man in his sixties with short grey hair and a short grey beard, "
            "looking straight at the camera, neutral expression, head and shoulders, plain light grey background, "
            "soft even lighting, sharp focus, natural skin"
        ),
        "seeds": [2201, 2202, 2203, 2204, 2205, 2206],
    },
}
NEGATIVE = (
    "cartoon, illustration, painting, drawing, anime, 3d render, deformed, disfigured, blurry, lowres, "
    "multiple people, two faces, text, watermark, logo, sunglasses, hat, hands covering face"
)
GUIDANCE = 6.0
MIN_DET = 0.8
MIN_FACE_SIDE = 128.0
MAX_COSINE_AB = 0.3
CANDIDATE_LIMIT_S = 60 * 60


def log(msg: str) -> None:
    sys.stderr.write(f"[{datetime.now().strftime('%H:%M:%S')}] {msg}\n")
    sys.stderr.flush()


@dataclass
class Candidate:
    subject: str
    seed: int
    seconds: float
    faces: int
    det: float | None
    short_side: float | None
    accepted: bool
    why: str
    png: str
    score_emb: Any = field(default=None, repr=False)
    rgb: Any = field(default=None, repr=False)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--models-dir", type=Path, default=None)
    ap.add_argument("--out", type=Path, default=FIXTURES)
    ap.add_argument("--work", type=Path, required=True, help="where every candidate PNG + a JSON log go")
    ap.add_argument("--device", choices=["cpu", "cuda"], default="cpu")
    ap.add_argument("--size", type=int, default=768)
    ap.add_argument("--steps", type=int, default=20)
    args = ap.parse_args(argv)

    import numpy as np
    import torch
    from diffusers import AutoencoderKL, StableDiffusionXLPipeline
    from PIL import Image

    from clipcart_core import weights as w
    from clipcart_core.face import InsightFaceAnalyzer
    from clipcart_core.images import decode_rgb, encode_webp
    from clipcart_core.scoring import cosine

    models = args.models_dir or w.default_models_dir()
    sdxl, vae_dir = models / "sdxl-base", models / "sdxl-vae-fp16-fix"
    args.work.mkdir(parents=True, exist_ok=True)
    args.out.mkdir(parents=True, exist_ok=True)
    dtype = torch.float32 if args.device == "cpu" else torch.float16
    analyzer = InsightFaceAnalyzer(models)

    # 1) Text encoders only: encode both prompts, then free them.
    t0 = time.perf_counter()
    te_pipe = StableDiffusionXLPipeline.from_pretrained(
        str(sdxl), unet=None, vae=None, torch_dtype=dtype, variant="fp16", use_safetensors=True,
        local_files_only=True, add_watermarker=False,
    )
    if args.device == "cuda":
        te_pipe.to("cuda")
    embeds: dict[str, tuple[Any, ...]] = {}
    with torch.no_grad():
        for key, subj in SUBJECTS.items():
            embeds[key] = te_pipe.encode_prompt(
                prompt=subj["prompt"], device=te_pipe.device, num_images_per_prompt=1,
                do_classifier_free_guidance=True, negative_prompt=NEGATIVE,
            )
    embeds = {k: tuple(t.to("cpu") for t in v) for k, v in embeds.items()}
    del te_pipe
    gc.collect()
    log(f"prompts encoded in {time.perf_counter() - t0:.0f} s")

    # 2) UNet + VAE (fp16-fix VAE; the base repo's VAE is not part of the pinned download).
    t0 = time.perf_counter()
    vae = AutoencoderKL.from_pretrained(str(vae_dir), torch_dtype=dtype, use_safetensors=True, local_files_only=True)
    pipe = StableDiffusionXLPipeline.from_pretrained(
        str(sdxl), vae=vae, text_encoder=None, text_encoder_2=None, tokenizer=None, tokenizer_2=None,
        torch_dtype=dtype, variant="fp16", use_safetensors=True, local_files_only=True, add_watermarker=False,
    )
    if args.device == "cuda":
        pipe.enable_model_cpu_offload()
    pipe.set_progress_bar_config(disable=True)
    log(f"unet + vae loaded in {time.perf_counter() - t0:.0f} s (device={args.device}, dtype={dtype})")

    def generate(key: str, seed: int) -> tuple[Any, float]:
        pe, npe, ppe, nppe = embeds[key]
        start = time.perf_counter()

        def on_step(_p, i, _t, _kw):
            el = time.perf_counter() - start
            log(f"  {key}/{seed}: step {i + 1}/{args.steps} at {el:.0f} s")
            if el > CANDIDATE_LIMIT_S:
                raise TimeoutError(f"candidate exceeded {CANDIDATE_LIMIT_S} s: use the cu130 fallback")
            return {}

        with torch.no_grad():
            out = pipe(
                prompt_embeds=pe.to(pipe.device if args.device == "cpu" else "cuda", dtype),
                negative_prompt_embeds=npe.to(pipe.device if args.device == "cpu" else "cuda", dtype),
                pooled_prompt_embeds=ppe.to(pipe.device if args.device == "cpu" else "cuda", dtype),
                negative_pooled_prompt_embeds=nppe.to(pipe.device if args.device == "cpu" else "cuda", dtype),
                width=args.size, height=args.size, num_inference_steps=args.steps, guidance_scale=GUIDANCE,
                generator=torch.Generator("cpu").manual_seed(seed), output_type="np",
                callback_on_step_end=on_step,
            )
        img = np.asarray(out.images[0], dtype=np.float32)
        if not np.isfinite(img).all():
            raise RuntimeError("non-finite image")
        rgb = np.clip(np.rint(img * 255.0), 0, 255).astype(np.uint8)
        return np.ascontiguousarray(rgb), time.perf_counter() - start

    candidates: list[Candidate] = []
    accepted: dict[str, Candidate] = {}
    for key in ("a", "b"):
        for seed in SUBJECTS[key]["seeds"]:
            log(f"candidate {key} seed {seed}")
            rgb, secs = generate(key, seed)
            png = args.work / f"candidate_{key}_{seed}.png"
            Image.fromarray(rgb).save(png)
            # Judge exactly what will be committed: the WebP q=90 round trip.
            dec = decode_rgb(encode_webp(rgb))
            faces = analyzer.detect(dec)
            c = Candidate(key, seed, secs, len(faces), None, None, False, "", str(png))
            if len(faces) != 1:
                c.why = f"{len(faces)} faces"
            else:
                f = faces[0]
                c.det, c.short_side = float(f.det_score), float(f.short_side)
                if c.det < MIN_DET:
                    c.why = f"det {c.det:.3f} < {MIN_DET}"
                elif c.short_side < MIN_FACE_SIDE:
                    c.why = f"face short side {c.short_side:.0f} < {MIN_FACE_SIDE:.0f}"
                else:
                    c.score_emb = analyzer.score_embedding_norm(dec, f)
                    c.rgb = rgb
                    if key == "b":
                        cos = cosine(accepted["a"].score_emb, c.score_emb)
                        if cos >= MAX_COSINE_AB:
                            c.why = f"cosine(A,B) {cos:.3f} >= {MAX_COSINE_AB}"
                        else:
                            c.accepted, c.why = True, f"cosine(A,B) {cos:.3f}"
                    else:
                        c.accepted, c.why = True, "ok"
            log(f"  -> {'ACCEPTED' if c.accepted else 'rejected'}: faces={c.faces} det={c.det} side={c.short_side} "
                f"{c.why} ({secs:.0f} s)")
            candidates.append(c)
            (args.work / "candidates.json").write_text(json.dumps(
                [{k: v for k, v in vars(x).items() if k not in ("score_emb", "rgb")} for x in candidates], indent=2))
            if c.accepted:
                accepted[key] = c
                break
        if key not in accepted:
            log(f"no acceptable candidate for {key}")
            return 3

    cos_ab = cosine(accepted["a"].score_emb, accepted["b"].score_emb)
    files = {}
    for key, name in (("a", "synthetic_face_a.webp"), ("b", "synthetic_face_b.webp")):
        data = encode_webp(accepted[key].rgb)
        (args.out / name).write_bytes(data)
        files[key] = (name, hashlib.sha256(data).hexdigest(), len(data))
    write_provenance(args, accepted, candidates, cos_ab, files, torch.__version__)
    log(f"done: cosine(A,B) = {cos_ab:.4f}")
    return 0


def write_provenance(args, accepted, candidates, cos_ab, files, torch_version) -> None:
    from clipcart_core import weights as w

    lines = [
        "# Synthetic face fixtures: provenance",
        "",
        "**Both images are synthetic. They show fictional people generated by a model, not real persons.**",
        "",
        f"- Generated: {datetime.now(UTC).date().isoformat()} by `core/tests/tools/make_fixtures.py` (plan step A12)",
        f"- Model: SDXL base 1.0 `{w.SDXL_REPO}` @ `{w.SDXL_REV}` (text encoders + UNet, fp16 files loaded as "
        f"{'fp32 on CPU' if args.device == 'cpu' else 'fp16 on CUDA with model CPU offload'}), "
        f"VAE `{w.VAE_REPO}` @ `{w.VAE_REV}`",
        f"- Pipeline: diffusers `StableDiffusionXLPipeline` (plain SDXL, no InstantID), default EulerDiscrete scheduler, "
        f"{args.size}x{args.size}, {args.steps} steps, guidance {GUIDANCE}, CPU `torch.Generator` seed, torch {torch_version}",
        f"- Negative prompt: `{NEGATIVE}`",
        "- Acceptance (real analyzer, on the WebP round trip): exactly 1 face, det_score >= 0.8, face short side >= 128 px, "
        f"cosine(A, B) < 0.3 on w600k_r50 embeddings. Measured cosine(A, B) = {cos_ab:.4f}.",
        "- Stored as WebP q=90, method=4, no metadata.",
        "",
        "| File | Seed | Prompt | det_score | face short side (px) | generation time | sha256 | bytes |",
        "|---|---|---|---|---|---|---|---|",
    ]
    for key in ("a", "b"):
        c = accepted[key]
        name, digest, size = files[key]
        lines.append(f"| `{name}` | {c.seed} | {SUBJECTS[key]['prompt']} | {c.det:.4f} | {c.short_side:.0f} | "
                     f"{c.seconds / 60:.1f} min | `{digest}` | {size} |")
    lines += ["", "Rejected candidates:", ""]
    rejected = [c for c in candidates if not c.accepted]
    lines += [f"- {c.subject} seed {c.seed}: {c.why}" for c in rejected] or ["- none"]
    lines.append("")
    (args.out / "PROVENANCE.md").write_text("\n".join(lines), encoding="utf-8")


if __name__ == "__main__":
    raise SystemExit(main())
