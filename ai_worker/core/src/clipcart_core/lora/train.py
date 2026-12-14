"""A small SDXL LoRA trainer (UNet attention only). torch, diffusers and peft are imported lazily.

Adapted from diffusers `examples/dreambooth/train_dreambooth_lora_sdxl.py` at v0.43.0 (Apache-2.0, see
vendor/NOTICE.md), cut down to what ClipCart needs: one fixed caption ("a photo of ohwx person"), no class
images, no prior preservation, no text-encoder training, no accelerate, one process, batch size 1.

It is a plain function so the SAME code runs on the A10 (cloud/train.py) and on the tiny CPU pipeline in the
tests, and the bench can call it. What it does:
1. encode the caption once with both text encoders (penultimate hidden states + pooled), then move them away
2. VAE-encode every crop once (seeded), then move the VAE away; add_time_ids = (R, R, 0, 0, R, R)
3. freeze the UNet (bf16 on CUDA, fp32 on CPU), add a peft LoRA (gaussian init, to_q/to_k/to_v/to_out.0),
   LoRA weights in fp32; gradient checkpointing on CUDA
4. AdamW (weight decay 1e-2), gradient clip 1.0, linear warmup then a constant learning rate, DDPM epsilon
   (or v) MSE; ONE seeded CPU generator drives the sample order, the noise and the timesteps
5. after every step: on_step(step, total), should_stop() -> TrainCanceled, deadline.check() -> TIMEOUT;
   a NaN/Inf loss -> INTERNAL/non_finite_loss
6. save: peft state dict -> diffusers keys -> save_lora_weights into `<out>.tmp/`, then os.replace to `out_file`,
   so a half-written LoRA is never visible under its final name
"""

from __future__ import annotations

import contextlib
import os
import shutil
import time
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Final

import numpy as np

from clipcart_core.errors import ErrorCode, JobError
from clipcart_core.lora.presets import TrainConfig
from clipcart_core.timing import Deadline, SoftDeadline

TARGET_MODULES: Final[tuple[str, ...]] = ("to_k", "to_q", "to_v", "to_out.0")
WEIGHT_DECAY: Final[float] = 1e-2
MAX_GRAD_NORM: Final[float] = 1.0
LORA_FILE_IN_DIR: Final[str] = "pytorch_lora_weights.safetensors"  # what save_lora_weights writes
STAGE: Final[str] = "train"

OnTrainStep = Callable[[int, int, float], None]


class TrainCanceled(Exception):
    """should_stop() said stop (the job lock is gone): nothing is saved, no error is recorded."""


@dataclass(frozen=True)
class TrainResult:
    steps_done: int
    final_loss: float
    seconds: float
    file_bytes: int
    peak_vram_mb: int | None

    @property
    def s_per_step(self) -> float:
        return self.seconds / max(1, self.steps_done)


def tmp_path_for(out_file: Path) -> Path:
    return Path(out_file).with_name(Path(out_file).name + ".tmp")


def remove_partials(out_file: Path, *, final_too: bool = False) -> None:
    """Delete the temp dir (and the final file when asked). Never raises."""
    tmp = tmp_path_for(out_file)
    with contextlib.suppress(OSError):
        if tmp.is_dir():
            shutil.rmtree(tmp, ignore_errors=True)
        elif tmp.exists():
            tmp.unlink()
    if final_too:
        with contextlib.suppress(OSError):
            Path(out_file).unlink(missing_ok=True)


def _dtype_for(device: str) -> Any:
    import torch

    return torch.bfloat16 if str(device).startswith("cuda") else torch.float32


def fp16_variant(folder: Path, weight_file: str) -> str | None:
    """"fp16" when the folder only has the fp16 file (`<name>.fp16.safetensors`, what weights.py downloads),
    else None (a plain `<name>.safetensors`, e.g. a test model). Without it from_pretrained raises OSError."""
    stem, ext = weight_file.rsplit(".", 1)
    if (folder / weight_file).exists():
        return None
    return "fp16" if (folder / f"{stem}.fp16.{ext}").exists() else None


def load_train_components(models_dir: Path, *, dtype: Any = None) -> dict[str, Any]:
    """SDXL base (tokenizers, text encoders, UNet, DDPM scheduler) + the fp16-fix VAE, from local files only, on
    the CPU. `train_lora` moves each part to the device when it needs it."""
    import torch
    from diffusers import AutoencoderKL, DDPMScheduler, UNet2DConditionModel
    from transformers import CLIPTextModel, CLIPTextModelWithProjection, CLIPTokenizer

    from clipcart_core.engine import SDXL_DIR, VAE_DIR

    root = Path(models_dir) / SDXL_DIR
    dt = dtype or torch.float32
    kw: dict[str, Any] = {"local_files_only": True}
    return {
        "tokenizer": CLIPTokenizer.from_pretrained(str(root), subfolder="tokenizer", **kw),
        "tokenizer_2": CLIPTokenizer.from_pretrained(str(root), subfolder="tokenizer_2", **kw),
        "text_encoder": CLIPTextModel.from_pretrained(
            str(root), subfolder="text_encoder", torch_dtype=dt,
            variant=fp16_variant(root / "text_encoder", "model.safetensors"), **kw),
        "text_encoder_2": CLIPTextModelWithProjection.from_pretrained(
            str(root), subfolder="text_encoder_2", torch_dtype=dt,
            variant=fp16_variant(root / "text_encoder_2", "model.safetensors"), **kw),
        "unet": UNet2DConditionModel.from_pretrained(
            str(root), subfolder="unet", torch_dtype=dt, use_safetensors=True,
            variant=fp16_variant(root / "unet", "diffusion_pytorch_model.safetensors"), **kw),
        "vae": AutoencoderKL.from_pretrained(str(Path(models_dir) / VAE_DIR), torch_dtype=dt, use_safetensors=True, **kw),
        "noise_scheduler": DDPMScheduler.from_pretrained(str(root), subfolder="scheduler", **kw),
    }


def _encode_caption(c: dict[str, Any], caption: str, device: str) -> tuple[Any, Any]:
    """SDXL prompt embeddings exactly like StableDiffusionXLPipeline.encode_prompt (no CFG, clip_skip None)."""
    import torch

    embeds = []
    pooled = None
    for tok, enc in ((c["tokenizer"], c["text_encoder"]), (c["tokenizer_2"], c["text_encoder_2"])):
        ids = tok(caption, padding="max_length", max_length=tok.model_max_length, truncation=True,
                  return_tensors="pt").input_ids
        enc.to(device)
        enc.requires_grad_(False)
        with torch.no_grad():
            out = enc(ids.to(device), output_hidden_states=True)
        pooled = out[0]  # the last encoder's pooled (projected) output
        embeds.append(out.hidden_states[-2])
    prompt = torch.cat(embeds, dim=-1).float().cpu()
    return prompt, pooled.float().cpu()


def _encode_images(vae: Any, images: Sequence[np.ndarray], device: str, gen: Any) -> list[Any]:
    import torch

    vae.to(device)
    vae.requires_grad_(False)
    dt = next(vae.parameters()).dtype
    sf = float(vae.config.scaling_factor)
    shift = getattr(vae.config, "shift_factor", None)
    out = []
    for rgb in images:
        x = torch.from_numpy(np.ascontiguousarray(rgb)).permute(2, 0, 1).float().div(127.5).sub(1.0).unsqueeze(0)
        with torch.no_grad():
            dist = vae.encode(x.to(device, dtype=dt)).latent_dist
            noise = torch.randn(dist.mean.shape, generator=gen, dtype=torch.float32).to(device, dtype=dist.mean.dtype)
            lat = dist.mean + dist.std * noise
        lat = lat.float()
        if shift is not None:
            lat = lat - float(shift)
        out.append((lat * sf).cpu())
    return out


def _free(device: str, *modules: Any) -> None:
    import torch

    if str(device).startswith("cuda"):
        for m in modules:
            m.to("cpu")
        torch.cuda.empty_cache()


def train_lora(
    components: dict[str, Any],
    images: Sequence[np.ndarray],
    cfg: TrainConfig,
    out_file: Path,
    *,
    device: str = "cpu",
    on_step: OnTrainStep | None = None,
    should_stop: Callable[[], bool] | None = None,
    deadline: Deadline | None = None,
    clock: Callable[[], float] = time.monotonic,
) -> TrainResult:
    """Train one LoRA on `images` (RGB uint8, cfg.resolution square) and write `out_file` (.safetensors).

    Raises TrainCanceled, or JobError (TIMEOUT/soft_deadline, GPU_OUT_OF_MEMORY/cuda_oom, INTERNAL/cuda_error,
    INTERNAL/non_finite_loss). On any exception the temp dir is removed and `out_file` is not written.
    """
    import torch

    out_file = Path(out_file)
    if not images:
        raise JobError(ErrorCode.NOT_ENOUGH_PHOTOS, "photos_removed", "There are no photos to train on.", stage=STAGE)
    res = int(cfg.resolution)
    for img in images:
        if np.asarray(img).shape != (res, res, 3):
            raise ValueError(f"every image must be {res}x{res}x3")
    started = clock()
    done = [0]  # steps finished so far (for the soft-deadline details)
    cuda = str(device).startswith("cuda") and torch.cuda.is_available()
    if cuda:
        torch.cuda.reset_peak_memory_stats()
    remove_partials(out_file)
    try:
        return _train(components, images, cfg, out_file, device, on_step, should_stop, deadline, clock, started,
                      done)
    except SoftDeadline:
        remove_partials(out_file)
        raise JobError(ErrorCode.TIMEOUT, "soft_deadline",
                       f"Training stopped at the {cfg.soft_deadline_s:g} s soft deadline.", stage=STAGE,
                       details={"stepsDone": done[0], "steps": cfg.steps}) from None
    except torch.OutOfMemoryError:
        remove_partials(out_file)
        if cuda:
            torch.cuda.empty_cache()
        raise JobError(ErrorCode.GPU_OUT_OF_MEMORY, "cuda_oom",
                       "The GPU ran out of memory while training. Try the quick preset.", stage=STAGE) from None
    except torch.AcceleratorError:
        remove_partials(out_file)
        raise JobError(ErrorCode.INTERNAL, "cuda_error", "A GPU error occurred.", stage=STAGE) from None
    except BaseException:
        remove_partials(out_file)
        raise


def _train(c: dict[str, Any], images: Sequence[np.ndarray], cfg: TrainConfig, out_file: Path, device: str,
           on_step: OnTrainStep | None, should_stop: Callable[[], bool] | None, deadline: Deadline | None,
           clock: Callable[[], float], started: float, done: list[int]) -> TrainResult:
    import torch
    import torch.nn.functional as F
    from peft import LoraConfig

    res = int(cfg.resolution)
    wdt = _dtype_for(device)
    gen = torch.Generator("cpu").manual_seed(int(cfg.seed))
    if deadline is not None:
        deadline.check()

    # 1. caption -> embeddings (once), encoders out of the way
    prompt_embeds, pooled = _encode_caption(c, cfg.caption, device)
    _free(device, c["text_encoder"], c["text_encoder_2"])
    # 2. crops -> latents (once), VAE out of the way
    latents = _encode_images(c["vae"], images, device, gen)
    _free(device, c["vae"])
    time_ids = torch.tensor([[res, res, 0, 0, res, res]], dtype=torch.float32)

    # 3. the UNet with a LoRA adapter; only the adapter trains (fp32)
    unet = c["unet"]
    unet.requires_grad_(False)
    if next(unet.parameters()).dtype != wdt:
        unet.to(dtype=wdt)
    unet.to(device)
    with torch.random.fork_rng(devices=[]):
        torch.manual_seed(int(cfg.seed))
        unet.add_adapter(LoraConfig(r=int(cfg.rank), lora_alpha=float(cfg.alpha), init_lora_weights="gaussian",
                                    target_modules=list(TARGET_MODULES)))
    params = [p for p in unet.parameters() if p.requires_grad]
    for p in params:
        p.data = p.data.float()
    if str(device).startswith("cuda"):
        unet.enable_gradient_checkpointing()
    unet.train()
    opt = torch.optim.AdamW(params, lr=float(cfg.learning_rate), betas=(0.9, 0.999), weight_decay=WEIGHT_DECAY,
                            eps=1e-8)
    warm = int(cfg.warmup_steps)
    sched = torch.optim.lr_scheduler.LambdaLR(opt, lambda i: min(1.0, (i + 1) / warm) if warm > 0 else 1.0)
    noise_sched = c["noise_scheduler"]
    n_train = int(noise_sched.config.num_train_timesteps)
    pred_type = str(getattr(noise_sched.config, "prediction_type", "epsilon"))

    pe = prompt_embeds.to(device, dtype=wdt)
    te = pooled.to(device, dtype=wdt)
    ti = time_ids.to(device, dtype=wdt)
    order: list[int] = []
    loss_v = float("nan")
    for step in range(1, int(cfg.steps) + 1):
        if not order:
            order = torch.randperm(len(latents), generator=gen).tolist()
        lat = latents[order.pop(0)]
        noise = torch.randn(lat.shape, generator=gen, dtype=torch.float32)
        t = torch.randint(0, n_train, (1,), generator=gen, dtype=torch.long)
        noisy = noise_sched.add_noise(lat, noise, t)
        target = noise if pred_type == "epsilon" else noise_sched.get_velocity(lat, noise, t)
        pred = unet(noisy.to(device, dtype=wdt), t.to(device), encoder_hidden_states=pe,
                    added_cond_kwargs={"text_embeds": te, "time_ids": ti}, return_dict=False)[0]
        loss = F.mse_loss(pred.float(), target.to(device).float(), reduction="mean")
        loss_v = float(loss.detach().cpu())
        if not np.isfinite(loss_v):
            raise JobError(ErrorCode.INTERNAL, "non_finite_loss",
                           "Training diverged (the loss is not a number).", stage=STAGE,
                           details={"step": step})
        loss.backward()
        torch.nn.utils.clip_grad_norm_(params, MAX_GRAD_NORM)
        opt.step()
        sched.step()
        opt.zero_grad(set_to_none=True)
        done[0] = step
        if on_step is not None:
            on_step(step, int(cfg.steps), loss_v)
        if should_stop is not None and should_stop():
            raise TrainCanceled()
        if deadline is not None:
            deadline.check()

    # 6. save (temp dir, then an atomic rename)
    unet.eval()
    nbytes = save_lora(unet, out_file)
    peak = None
    if str(device).startswith("cuda") and torch.cuda.is_available():
        peak = int(torch.cuda.max_memory_allocated() // (1024 * 1024))
    return TrainResult(steps_done=int(cfg.steps), final_loss=loss_v, seconds=max(0.0, clock() - started),
                       file_bytes=nbytes, peak_vram_mb=peak)


def save_lora(unet: Any, out_file: Path) -> int:
    """Write the UNet's LoRA as a diffusers LoRA file. Returns its size in bytes."""
    from diffusers import StableDiffusionXLPipeline
    from diffusers.utils import convert_state_dict_to_diffusers
    from peft.utils import get_peft_model_state_dict

    out_file = Path(out_file)
    tmp = tmp_path_for(out_file)
    remove_partials(out_file)
    tmp.mkdir(parents=True, exist_ok=False)
    layers = convert_state_dict_to_diffusers(get_peft_model_state_dict(unet))
    layers = {k: v.detach().to("cpu").contiguous() for k, v in layers.items()}
    StableDiffusionXLPipeline.save_lora_weights(str(tmp), unet_lora_layers=layers, safe_serialization=True)
    written = tmp / LORA_FILE_IN_DIR
    if not written.is_file():
        raise RuntimeError("save_lora_weights wrote no file")
    os.replace(written, out_file)
    shutil.rmtree(tmp, ignore_errors=True)
    return int(out_file.stat().st_size)
