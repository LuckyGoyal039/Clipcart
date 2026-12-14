"""Helpers for the M4 LoRA tests on the tiny-random CPU pipeline (no network, no weights)."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import numpy as np

import tiny_pipeline
from clipcart_core.lora.presets import TrainConfig


def train_components(root: Path, seed: int = 0) -> dict[str, Any]:
    """Tiny SDXL parts in the shape load_train_components returns (same UNet layout as the tiny engine)."""
    from diffusers import DDPMScheduler

    c = tiny_pipeline.build_components(root, seed)
    c.pop("controlnet")
    c.pop("scheduler")
    c["noise_scheduler"] = DDPMScheduler(beta_start=0.00085, beta_end=0.012, beta_schedule="scaled_linear",
                                         num_train_timesteps=1000)
    return c


def tiny_images(n: int = 3, res: int = 64) -> list[np.ndarray]:
    return [np.random.default_rng(i).integers(0, 255, (res, res, 3), dtype=np.uint8) for i in range(n)]


def tiny_config(**kw: Any) -> TrainConfig:
    base = dict(preset="quick", steps=3, resolution=64, rank=4, alpha=4, learning_rate=1e-4, warmup_steps=1, seed=1,
                soft_deadline_s=600)
    base.update(kw)
    return TrainConfig(**base)


def strengthen(src: Path, dst: Path, seed: int, std: float = 0.3) -> Path:
    """A copy of a trained LoRA file with every tensor replaced by seeded noise, so its effect on a 2-step
    tiny generation is large (a 3-step training barely moves the zero-initialised up weights)."""
    import torch
    from safetensors.torch import load_file, save_file

    sd = load_file(str(src))
    g = torch.Generator("cpu").manual_seed(seed)
    out = {k: (torch.randn(v.shape, generator=g) * std).to(v.dtype).contiguous() for k, v in sd.items()}
    save_file(out, str(dst), metadata={"format": "pt"})
    return dst
