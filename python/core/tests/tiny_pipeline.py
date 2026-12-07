"""Tiny-random SDXL + InstantID components, built in code (no network, no weights).

Everything is created under a caller-given directory:
  tokenizer files (vocab.json / merges.txt from the in-code dict below),
  a tiny SDXL UNet (addition_embed_type="text_time"), two tiny CLIP text encoders, a tiny VAE,
  ControlNetModel.from_unet, and an InstantID IP checkpoint {"image_proj", "ip_adapter"} saved
  with torch.save so the UNMODIFIED vendored loader (torch.load, weights_only default) reads it.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

SPECIAL = ["<|startoftext|>", "<|endoftext|>"]
_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789,.!'-"
# A few merges so the BPE path is exercised (each merged token is in the vocab).
_MERGES = ["t h", "th e</w>", "a n", "an d</w>", "i n", "o n</w>", "e r", "p o", "r t", "f a"]

TEXT_HIDDEN = 32
CROSS_ATTENTION_DIM = 2 * TEXT_HIDDEN  # SDXL concatenates both text encoders
TIME_EMBED_DIM = 8
PROJECTION_DIM = 32


def tiny_vocab() -> dict[str, int]:
    tokens: list[str] = list(SPECIAL)
    for c in _CHARS:
        tokens.append(c)
        tokens.append(c + "</w>")
    for m in _MERGES:
        a, b = m.split(" ")
        merged = a + b
        if merged not in tokens:
            tokens.append(merged)
    return {t: i for i, t in enumerate(tokens)}


def write_tokenizer(dirpath: Path) -> Path:
    dirpath.mkdir(parents=True, exist_ok=True)
    (dirpath / "vocab.json").write_text(json.dumps(tiny_vocab()), encoding="utf-8")
    (dirpath / "merges.txt").write_text("#version: 0.2\n" + "\n".join(_MERGES) + "\n", encoding="utf-8")
    (dirpath / "tokenizer_config.json").write_text(
        json.dumps(
            {
                "model_max_length": 77,
                "bos_token": SPECIAL[0],
                "eos_token": SPECIAL[1],
                "unk_token": SPECIAL[1],
                "pad_token": SPECIAL[1],
                "tokenizer_class": "CLIPTokenizer",
            }
        ),
        encoding="utf-8",
    )
    return dirpath


def load_tokenizer(dirpath: Path) -> Any:
    from transformers import CLIPTokenizer

    return CLIPTokenizer.from_pretrained(str(dirpath), local_files_only=True)


def build_components(root: Path, seed: int = 0) -> dict[str, Any]:
    """Deterministic tiny components (same seed -> bitwise-identical weights)."""
    import torch
    from diffusers import AutoencoderKL, ControlNetModel, EulerDiscreteScheduler, UNet2DConditionModel
    from transformers import CLIPTextConfig, CLIPTextModel, CLIPTextModelWithProjection

    tok_dir = write_tokenizer(root / "tokenizer")
    tokenizer = load_tokenizer(tok_dir)
    tokenizer_2 = load_tokenizer(tok_dir)
    vocab = tiny_vocab()

    torch.manual_seed(seed)
    unet = UNet2DConditionModel(
        block_out_channels=(32, 64),
        layers_per_block=2,
        sample_size=32,
        in_channels=4,
        out_channels=4,
        down_block_types=("DownBlock2D", "CrossAttnDownBlock2D"),
        up_block_types=("CrossAttnUpBlock2D", "UpBlock2D"),
        attention_head_dim=(2, 4),
        use_linear_projection=True,
        addition_embed_type="text_time",
        addition_time_embed_dim=TIME_EMBED_DIM,
        transformer_layers_per_block=(1, 2),
        projection_class_embeddings_input_dim=6 * TIME_EMBED_DIM + PROJECTION_DIM,
        cross_attention_dim=CROSS_ATTENTION_DIM,
        norm_num_groups=32,
    )
    torch.manual_seed(seed + 1)
    controlnet = ControlNetModel.from_unet(unet, conditioning_embedding_out_channels=(16, 32))
    torch.manual_seed(seed + 2)
    vae = AutoencoderKL(
        block_out_channels=[32, 64],
        in_channels=3,
        out_channels=3,
        down_block_types=["DownEncoderBlock2D", "DownEncoderBlock2D"],
        up_block_types=["UpDecoderBlock2D", "UpDecoderBlock2D"],
        latent_channels=4,
        norm_num_groups=32,
    )
    text_cfg = CLIPTextConfig(
        bos_token_id=vocab[SPECIAL[0]],
        eos_token_id=vocab[SPECIAL[1]],
        pad_token_id=vocab[SPECIAL[1]],
        hidden_size=TEXT_HIDDEN,
        intermediate_size=37,
        layer_norm_eps=1e-05,
        num_attention_heads=4,
        num_hidden_layers=5,
        vocab_size=len(vocab),
        max_position_embeddings=77,
        hidden_act="gelu",
        projection_dim=PROJECTION_DIM,
    )
    torch.manual_seed(seed + 3)
    text_encoder = CLIPTextModel(text_cfg)
    torch.manual_seed(seed + 4)
    text_encoder_2 = CLIPTextModelWithProjection(text_cfg)
    scheduler = EulerDiscreteScheduler(
        beta_start=0.00085,
        beta_end=0.012,
        steps_offset=1,
        beta_schedule="scaled_linear",
        timestep_spacing="leading",
    )
    for m in (unet, controlnet, vae, text_encoder, text_encoder_2):
        m.eval()
    return {
        "unet": unet,
        "controlnet": controlnet,
        "vae": vae,
        "text_encoder": text_encoder,
        "text_encoder_2": text_encoder_2,
        "tokenizer": tokenizer,
        "tokenizer_2": tokenizer_2,
        "scheduler": scheduler,
    }


def write_ip_checkpoint(path: Path, unet: Any, seed: int = 7) -> Path:
    """InstantID-shaped checkpoint for this tiny UNet, built with the vendored module's own classes."""
    import torch

    from clipcart_core.vendor import pipeline_stable_diffusion_xl_instantid as v

    torch.manual_seed(seed)
    resampler = v.Resampler(
        dim=1280,
        depth=4,
        dim_head=64,
        heads=20,
        num_queries=16,
        embedding_dim=512,
        output_dim=unet.config.cross_attention_dim,
        ff_mult=4,
    )
    procs = []
    for name in unet.attn_processors.keys():
        cross = None if name.endswith("attn1.processor") else unet.config.cross_attention_dim
        if name.startswith("mid_block"):
            hidden = unet.config.block_out_channels[-1]
        elif name.startswith("up_blocks"):
            hidden = list(reversed(unet.config.block_out_channels))[int(name[len("up_blocks.")])]
        else:
            hidden = unet.config.block_out_channels[int(name[len("down_blocks.")])]
        if cross is None:
            procs.append(v.AttnProcessor())
        else:
            p = v.IPAttnProcessor(hidden_size=hidden, cross_attention_dim=cross, scale=1.0, num_tokens=16)
            # Larger than default init so the IP branch visibly changes the output in 2 steps.
            torch.nn.init.normal_(p.to_k_ip.weight, std=0.5)
            torch.nn.init.normal_(p.to_v_ip.weight, std=0.5)
            procs.append(p)
    ip_layers = torch.nn.ModuleList(procs)
    path.parent.mkdir(parents=True, exist_ok=True)
    torch.save({"image_proj": resampler.state_dict(), "ip_adapter": ip_layers.state_dict()}, str(path))
    return path


def build_instantid_pipeline(root: Path, seed: int = 0, *, raw_vendored: bool = False) -> Any:
    """InstantID pipeline from tiny components (IP adapter NOT loaded yet).

    Uses the engine's class (vendored pipeline + signature adapter) unless `raw_vendored` is True.
    """
    from clipcart_core.engine import instantid_pipeline_class
    from clipcart_core.vendor import pipeline_stable_diffusion_xl_instantid as v

    comps = build_components(root, seed)
    cls = v.StableDiffusionXLInstantIDPipeline if raw_vendored else instantid_pipeline_class()
    return cls(**comps, add_watermarker=False)


def build_plain_sdxl_pipeline(root: Path, seed: int = 0) -> Any:
    from diffusers import StableDiffusionXLPipeline

    comps = build_components(root, seed)
    comps.pop("controlnet")
    return StableDiffusionXLPipeline(**comps, add_watermarker=False)
