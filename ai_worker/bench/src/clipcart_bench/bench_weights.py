"""Bench-only models, kept OUT of core's weights.MANIFEST.

Adding these to weights.MANIFEST would change its sha256, and both workers refuse to start when
READY.json names another manifest (R1). So the bench has its own manifest of HfFile entries only,
fetched by core's own weights.fetch into <models>/bench, which writes its OWN READY.json there.
Core's <models>/READY.json is never touched.

  component "face"       (scoring, CPU)          CLIP ViT-B/32 and SFace         about 0.65 GB
  component "diffusion"  (subject maker, GPU)    IP-Adapter Plus-Face SDXL + its ViT-H image encoder, about 3.4 GB
"""

from __future__ import annotations

from pathlib import Path
from typing import Final

from clipcart_core import weights
from clipcart_core.weights import COMPONENT_DIFFUSION, COMPONENT_FACE, HfFile, Manifest

BENCH_SUBDIR: Final[str] = "bench"

CLIP_REPO, CLIP_REV = "openai/clip-vit-base-patch32", "3d74acf9a28c67741b2f4f2ea7635f0aaf6f0268"
SFACE_REPO, SFACE_REV = "opencv/face_recognition_sface", "3d7082438a6e4551e840c9b2bb60b71e8da4b524"
IPA_REPO, IPA_REV = "h94/IP-Adapter", "018e402774aeeddd60609b4ecdb7e298259dc729"

CLIP_DEST: Final[str] = "clip-vit-base-patch32"
SFACE_DEST: Final[str] = "sface/face_recognition_sface_2021dec.onnx"
IPA_DEST: Final[str] = "ip-adapter"
IPA_WEIGHT: Final[str] = "sdxl_models/ip-adapter-plus-face_sdxl_vit-h.safetensors"
IPA_ENCODER: Final[str] = "models/image_encoder"


def _clip(path: str, size: int, *, lfs: str | None = None, oid: str | None = None) -> HfFile:
    return HfFile(COMPONENT_FACE, CLIP_REPO, CLIP_REV, path, f"{CLIP_DEST}/{path}", size, lfs, oid)


def _ipa(path: str, size: int, *, lfs: str | None = None, oid: str | None = None) -> HfFile:
    return HfFile(COMPONENT_DIFFUSION, IPA_REPO, IPA_REV, path, f"{IPA_DEST}/{path}", size, lfs, oid)


BENCH_MANIFEST: Final[Manifest] = Manifest(
    hf_files=(
        _clip("config.json", 4186, oid="a2a88b96561196777ca173b15309ea859f4d2ce0"),
        _clip("merges.txt", 524657, oid="bbfec752c9a675946c6dce106def6f35c882dcc2"),
        _clip("preprocessor_config.json", 316, oid="5a12a1eb250987a4eee0e3e7d7338c4b22724be1"),
        _clip("special_tokens_map.json", 389, oid="9bfb42aa97dcd61e89f279ccaee988bccb4fabae"),
        _clip("tokenizer.json", 2224041, oid="564c0ebd5ce29c4ee4864004aee693deadd3128c"),
        _clip("tokenizer_config.json", 592, oid="4fdaf6842dd5a725b940c92b6b692490ce59d548"),
        _clip("vocab.json", 862328, oid="182766ce89b439768edadda342519f33802f5364"),
        # The repo has no safetensors at this revision; transformers loads the .bin with weights_only.
        _clip("pytorch_model.bin", 605247071, lfs="a63082132ba4f97a80bea76823f544493bffa8082296d62d71581a4feff1576f"),
        HfFile(COMPONENT_FACE, SFACE_REPO, SFACE_REV, "face_recognition_sface_2021dec.onnx", SFACE_DEST, 38696353,
               "0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79", None),
        HfFile(COMPONENT_FACE, SFACE_REPO, SFACE_REV, "LICENSE", "sface/LICENSE", 11358, None,
               "d645695673349e3947e8e5ae42332d0ac3164cd7"),
        _ipa(IPA_WEIGHT, 847517512, lfs="677ad8860204f7d0bfba12d29e6c31ded9beefdf3e4bbd102518357d31a292c1"),
        _ipa(f"{IPA_ENCODER}/config.json", 560, oid="9c841dd0314e27141ed01a24df1734e407a95c4a"),
        _ipa(f"{IPA_ENCODER}/model.safetensors", 2528373448,
             lfs="6ca9667da1ca9e0b0f75e46bb030f7e011f44f86cbfb8d5a36590fcd7507b030"),
    ),
    archives=(),
)


def bench_dir(models_dir: Path | None = None) -> Path:
    return Path(models_dir or weights.default_models_dir()) / BENCH_SUBDIR


def fetch(models_dir: Path | None = None, *, with_maker: bool = False, downloader=None) -> dict:
    """Fetch the bench models into <models>/bench (scoring only, or also the subject maker)."""
    return weights.fetch(bench_dir(models_dir), include_diffusion=with_maker, manifest=BENCH_MANIFEST,
                         downloader=downloader)


def check(models_dir: Path | None = None, *, with_maker: bool = False) -> weights.ReadyStatus:
    comps = (COMPONENT_FACE, COMPONENT_DIFFUSION) if with_maker else (COMPONENT_FACE,)
    return weights.check_ready(bench_dir(models_dir), comps, BENCH_MANIFEST)
