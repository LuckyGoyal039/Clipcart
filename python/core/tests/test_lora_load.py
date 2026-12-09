"""M4: load_train_components reads the fp16-only weight layout that weights.py downloads (unet/text encoders as
`*.fp16.safetensors`), and still reads a plain layout. The first real Modal run failed here with OSError."""

from __future__ import annotations

from pathlib import Path

import pytest

from lora_helpers import train_components

pytestmark = [pytest.mark.tiny, pytest.mark.timeout(240)]


def _write(root: Path, variant: str | None) -> None:
    from clipcart_core.engine import SDXL_DIR, VAE_DIR

    c = train_components(root / "_src")
    base = root / SDXL_DIR
    for name in ("unet", "text_encoder", "text_encoder_2"):
        c[name].save_pretrained(str(base / name), variant=variant, safe_serialization=True)
    c["tokenizer"].save_pretrained(str(base / "tokenizer"))
    c["tokenizer_2"].save_pretrained(str(base / "tokenizer_2"))
    c["noise_scheduler"].save_pretrained(str(base / "scheduler"))
    c["vae"].save_pretrained(str(root / VAE_DIR), safe_serialization=True)


@pytest.mark.parametrize("variant", ["fp16", None])
def test_load_train_components_reads_fp16_and_plain_layouts(tmp_path, variant):
    from clipcart_core.engine import SDXL_DIR
    from clipcart_core.lora.train import fp16_variant, load_train_components

    _write(tmp_path, variant)
    unet_dir = tmp_path / SDXL_DIR / "unet"
    assert fp16_variant(unet_dir, "diffusion_pytorch_model.safetensors") == variant
    c = load_train_components(tmp_path)
    assert set(c) == {"tokenizer", "tokenizer_2", "text_encoder", "text_encoder_2", "unet", "vae", "noise_scheduler"}


def test_fp16_variant_prefers_the_plain_file(tmp_path):
    from clipcart_core.lora.train import fp16_variant

    assert fp16_variant(tmp_path, "model.safetensors") is None
    (tmp_path / "model.fp16.safetensors").write_bytes(b"x")
    assert fp16_variant(tmp_path, "model.safetensors") == "fp16"
    (tmp_path / "model.safetensors").write_bytes(b"x")
    assert fp16_variant(tmp_path, "model.safetensors") is None
