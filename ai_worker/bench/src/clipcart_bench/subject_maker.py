"""Synthetic bench people (subjects-v1) and the calibration sheets. GPU, own process, own pipeline.

Subjects: one plain SDXL "seed face" per identity from a detailed descriptor, then 14 SIBLING
photos from SDXL + IP-Adapter Plus-Face (scale 0.6), EACH ITS OWN DIFFUSION PASS with its own seed
and its own prompt (head angle, lighting, background, clothes, expression). So a holdout and the
reference are never the same render, by construction (worry b); gate H checks it again. The seed
face itself is never one of the photos. Identity travels through CLIP ViT-H image features, not
through any face-recognition net the bench scores with (w600k_r50, SFace) or InstantID uses
(glintr100).

Calibration (recipe "siblings", the default): each pool identity is made like a bench subject, one
plain seed face, then 4 IP-Adapter sibling photos of that person at 768 px, each its own diffusion
pass. Calibration identities (C000..) use their own seed namespace (CAL_SIBLING_SEED_BASE), never a
bench subject's seeds. The old recipe "sheet" (one plain SDXL 2x2 reference sheet cut into 4 tiles)
is kept for comparison only: on the RTX 4050 SDXL drew grids of ~20 tiny faces or grey 3D busts
instead, and 1 of 11 sheets was usable.

Everything heavy (torch, diffusers, transformers) is imported lazily; the pure parts (prompts,
seeds, tiling) are unit-tested without weights.
"""

from __future__ import annotations

import hashlib
import io
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Final

import numpy as np
from PIL import Image

from clipcart_bench import bench_weights as bw
from clipcart_bench.subjects import PhotoSource

SUBJECT_SEED_BASE: Final[int] = 7_000_000
CAL_SEED_BASE: Final[int] = 8_000_000
SIBLING_SIZE: Final[int] = 768
SIBLING_STEPS: Final[int] = 16
SHEET_SIZE: Final[int] = 1024
SHEET_STEPS: Final[int] = 16
GUIDANCE: Final[float] = 5.0
NEGATIVE: Final[str] = ("blurry, low quality, deformed face, two people, multiple people, text, watermark, "
                        "cartoon, painting, cropped face")


@dataclass(frozen=True)
class Identity:
    code: str  # S01.. for bench candidates, P1/P2 for the pilot, C000.. for calibration
    detail: str  # detailed private descriptor -> seed face only
    coarse: str  # what every METHOD is prompted with (never the detail)


# Bench candidates: pilot first (P1, P2 -> become S01, S02 if they pass), then the batch.
IDENTITIES: Final[tuple[Identity, ...]] = (
    Identity("S01", "a woman in her early 30s, dark brown skin, short tightly curled black hair, small gap between "
             "her front teeth, round face", "a woman in her 30s with short curly black hair"),
    Identity("S02", "a man in his late 40s, fair skin with freckles, receding ginger hair, short ginger beard, "
             "narrow face, light blue eyes", "a man in his 40s with ginger hair and a short beard"),
    Identity("S03", "a woman in her 60s, East Asian, grey hair in a short bob, rectangular face, laugh lines",
             "a woman in her 60s with a short grey bob"),
    Identity("S04", "a man in his 20s, South Asian, medium brown skin, thick wavy black hair, strong eyebrows, "
             "slim face", "a young man with wavy black hair"),
    Identity("S05", "a woman in her 40s, olive skin, long straight dark brown hair with a centre parting, "
             "high cheekbones, a small mole above her lip", "a woman in her 40s with long dark hair"),
    Identity("S06", "a man in his 70s, light brown skin, bald head, white stubble, deep wrinkles, wide nose",
             "an old bald man with white stubble"),
    Identity("S07", "a woman in her 20s, pale skin, platinum blonde pixie cut, angular jaw, grey eyes",
             "a young woman with a blonde pixie cut"),
    Identity("S08", "a man in his 30s, Black, short twists, full beard, broad face, dimples",
             "a man in his 30s with short twists and a full beard"),
    Identity("S09", "a woman in her 50s, Middle Eastern, shoulder-length wavy black hair with grey streaks, "
             "hooked nose, warm brown eyes", "a woman in her 50s with wavy black and grey hair"),
    Identity("S10", "a man in his 50s, East Asian, short side-parted black hair, square glasses-free face, thin "
             "lips", "a man in his 50s with short side-parted hair"),
    Identity("S11", "a woman in her 30s, Latin American, curly auburn hair tied up, freckled nose, oval face",
             "a woman in her 30s with curly auburn hair"),
    Identity("S12", "a man in his 60s, fair skin, thick white hair combed back, bushy eyebrows, long face",
             "a man in his 60s with thick white hair"),
)

# 14 sibling slots: (head angle, lighting, background, clothes, expression)
SIBLING_SLOTS: Final[tuple[tuple[str, str, str, str, str], ...]] = (
    ("facing the camera", "soft window light", "plain light grey wall", "a white t-shirt", "neutral expression"),
    ("head turned three-quarters to the left", "overcast daylight", "a city street", "a navy jacket", "slight smile"),
    ("head turned three-quarters to the right", "warm indoor lamp light", "a living room", "a green sweater",
     "neutral expression"),
    ("looking slightly up", "bright midday sun", "a park with trees", "a striped shirt", "smiling"),
    ("looking slightly down", "studio softbox light", "a dark backdrop", "a black turtleneck", "serious expression"),
    ("facing the camera", "golden hour light", "a beach", "a linen shirt", "relaxed smile"),
    ("head turned to the left", "fluorescent office light", "an office", "a blue blouse or shirt",
     "neutral expression"),
    ("head turned to the right", "candle light", "a restaurant", "a dark coat", "thoughtful expression"),
    ("facing the camera", "flash photo at night", "a night street", "a hoodie", "laughing"),
    ("head tilted slightly", "diffuse cloudy light", "a mountain view", "a rain jacket", "content expression"),
    ("three-quarter view from the left, looking up", "kitchen light", "a kitchen", "an apron over a t-shirt",
     "smiling"),
    ("three-quarter view from the right, looking down", "library light", "bookshelves", "a cardigan",
     "neutral expression"),
    ("facing the camera", "ring light", "a plain white wall", "a grey hoodie", "surprised expression"),
    ("head turned slightly to the left", "morning light", "a balcony with plants", "a denim shirt",
     "calm expression"),
)


def seed_face_seed(identity_index: int) -> int:
    return SUBJECT_SEED_BASE + 1000 * identity_index


def sibling_seed(identity_index: int, slot: int, attempt: int) -> int:
    """Distinct per (identity, slot, attempt) and never the seed face's seed."""
    if not (0 <= slot < 50 and 0 <= attempt < 10):
        raise ValueError("slot < 50 and attempt < 10")
    return SUBJECT_SEED_BASE + 1000 * identity_index + 10 + 10 * slot + attempt


def seed_face_prompt(ident: Identity) -> str:
    return f"photo portrait of {ident.detail}, facing the camera, neutral expression, plain background, sharp focus"


def sibling_prompt(ident: Identity, slot: int) -> str:
    angle, light, bg, clothes, expr = SIBLING_SLOTS[slot]
    return f"photo of {ident.coarse}, {angle}, {expr}, wearing {clothes}, {bg}, {light}, sharp focus"


def calibration_identity(i: int) -> Identity:
    """Deterministic, varied calibration people (never benchmarked)."""
    who, pos = (("a woman", "her"), ("a man", "his"))[i % 2]
    decade = (20, 30, 40, 50, 60, 70)[(i // 2) % 6]
    skin = ("pale skin", "fair skin", "olive skin", "light brown skin", "brown skin", "dark brown skin")[(i // 12) % 6]
    hair = ("short black hair", "long blonde hair", "curly brown hair", "a grey bob", "a shaved head",
            "red wavy hair", "braided black hair", "white hair")[(i * 3) % 8]
    detail = f"{who} in {pos} {decade}s, {skin}, {hair}"
    return Identity(f"C{i:03d}", detail, detail)


# Calibration siblings: 4 slots of SIBLING_SLOTS (frontal, 3/4 left, 3/4 right, looking up).
CAL_SIBLING_SEED_BASE: Final[int] = 8_500_000  # disjoint from subjects (7_0xx_xxx), sheets (8_000_0xx), dev (9_000_0xx)
CAL_SIBLING_SLOTS: Final[tuple[int, ...]] = (0, 1, 2, 3)
CAL_MAX_IDENTITIES: Final[int] = 400  # keeps every calibration seed below the dev subject's 9_000_000


def cal_seed_face_seed(identity_index: int) -> int:
    if not 0 <= identity_index < CAL_MAX_IDENTITIES:
        raise ValueError(f"calibration identity index must be in [0, {CAL_MAX_IDENTITIES})")
    return CAL_SIBLING_SEED_BASE + 1000 * identity_index


def cal_sibling_seed(identity_index: int, slot: int) -> int:
    """Distinct per (identity, slot) and never the identity's seed face seed."""
    if not 0 <= slot < 50:
        raise ValueError("slot < 50")
    return cal_seed_face_seed(identity_index) + 10 + 10 * slot


def sheet_prompt(ident: Identity) -> str:
    return (f"character reference sheet, 2x2 grid of four photo portraits of the same person, {ident.detail}, "
            "different angles, plain background, sharp focus")


def cut_sheet(img: Image.Image) -> list[Image.Image]:
    """A 2x2 sheet -> 4 tiles (row-major)."""
    w, h = img.size
    hw, hh = w // 2, h // 2
    return [img.crop((x, y, x + hw, y + hh)) for y in (0, hh) for x in (0, hw)]


def to_webp(img: Image.Image, quality: int = 92) -> bytes:
    buf = io.BytesIO()
    img.convert("RGB").save(buf, format="WEBP", quality=quality)
    return buf.getvalue()


# --------------------------------------------------------------------------- the pipeline
# Same placement as the worker's engine. "model" (whole-model CPU offload) puts the full fp16 UNet +
# IP-Adapter on the GPU at once: on the 6 GB RTX 4050 that spilled ~1 GiB into shared system memory
# and made each 768 px render take ~280 s instead of ~37 s with "group" (peak 1.35 GiB).
DEFAULT_OFFLOAD: Final[str] = "group"


def place_pipeline(pipe: Any, device: str, offload: str = DEFAULT_OFFLOAD) -> None:
    """Put the maker's pipeline on `device` with the engine's offload hooks (clipcart_core.engine).
    Only where the weights live changes, not the maths: the renders are the same."""
    from clipcart_core.engine import _apply_offload, _check_offload

    _check_offload(offload, device)
    if offload == "none":
        pipe.to(device)
    else:
        _apply_offload(pipe, device, offload)


class SdxlMaker:
    """Own diffusers StableDiffusionXLPipeline from the local sdxl-base + VAE fix (local_files_only),
    with IP-Adapter Plus-Face loaded from <models>/bench/ip-adapter. Placed with the engine's offload
    (default "group", see DEFAULT_OFFLOAD; 6 GB GPU). Never touches the worker's engine."""

    def __init__(self, models_dir: Path, *, with_ip_adapter: bool = True, device: str = "cuda",
                 offload: str = DEFAULT_OFFLOAD) -> None:
        import torch  # lazy
        from diffusers import AutoencoderKL, StableDiffusionXLPipeline
        from transformers import CLIPVisionModelWithProjection

        self.torch = torch
        dt = torch.float16
        vae = AutoencoderKL.from_pretrained(str(models_dir / "sdxl-vae-fp16-fix"), torch_dtype=dt,
                                            local_files_only=True, use_safetensors=True)
        kw: dict[str, Any] = {}
        ipa = bw.bench_dir(models_dir) / bw.IPA_DEST
        if with_ip_adapter:
            kw["image_encoder"] = CLIPVisionModelWithProjection.from_pretrained(
                str(ipa / bw.IPA_ENCODER), torch_dtype=dt, local_files_only=True, use_safetensors=True)
        pipe = StableDiffusionXLPipeline.from_pretrained(
            str(models_dir / "sdxl-base"), vae=vae, torch_dtype=dt, variant="fp16", use_safetensors=True,
            local_files_only=True, add_watermarker=False, **kw)
        if with_ip_adapter:
            pipe.load_ip_adapter(str(ipa), subfolder="sdxl_models", weight_name=Path(bw.IPA_WEIGHT).name,
                                 image_encoder_folder=None)
        place_pipeline(pipe, device, offload)
        pipe.set_progress_bar_config(disable=True)
        self.pipe = pipe
        self.with_ip_adapter = with_ip_adapter

    def _gen(self, seed: int) -> Any:
        return self.torch.Generator(device="cpu").manual_seed(int(seed))

    def plain(self, prompt: str, seed: int, *, size: int, steps: int) -> Image.Image:
        kw: dict[str, Any] = {}
        if self.with_ip_adapter:
            self.pipe.set_ip_adapter_scale(0.0)
            kw["ip_adapter_image"] = Image.new("RGB", (224, 224), (128, 128, 128))
        return self.pipe(prompt=prompt, negative_prompt=NEGATIVE, width=size, height=size, num_inference_steps=steps,
                         guidance_scale=GUIDANCE, generator=self._gen(seed), **kw).images[0]

    def sibling(self, seed_face: Image.Image, prompt: str, seed: int, *, scale: float, size: int = SIBLING_SIZE,
                steps: int = SIBLING_STEPS) -> Image.Image:
        self.pipe.set_ip_adapter_scale(scale)
        return self.pipe(prompt=prompt, negative_prompt=NEGATIVE, ip_adapter_image=seed_face, width=size, height=size,
                         num_inference_steps=steps, guidance_scale=GUIDANCE, generator=self._gen(seed)).images[0]


Renderer = Callable[[int, int], PhotoSource]


def sibling_renderer(maker: Any, ident: Identity, identity_index: int, seed_face: Image.Image, *, scale: float,
                     size: int = SIBLING_SIZE, steps: int = SIBLING_STEPS) -> Renderer:
    """render(slot, attempt): one new diffusion pass with its own seed and slot prompt."""

    def render(slot: int, attempt: int) -> PhotoSource:
        seed = sibling_seed(identity_index, slot, attempt)
        prompt = sibling_prompt(ident, slot)
        img = maker.sibling(seed_face, prompt, seed, scale=scale, size=size, steps=steps)
        return PhotoSource(to_webp(img), f"sdxl-ipa:{seed}",
                           {"slot": slot, "attempt": attempt, "seed": seed, "prompt": prompt, "scale": scale,
                            "size": size, "steps": steps, "seedFaceSeed": seed_face_seed(identity_index)})

    return render


def recipe(ident: Identity, identity_index: int, *, scale: float) -> dict[str, Any]:
    from clipcart_core import weights

    return {
        "maker": "sdxl+ip-adapter-plus-face",
        "seedFaceSeed": seed_face_seed(identity_index),
        "seedFacePromptSha256": hashlib.sha256(seed_face_prompt(ident).encode()).hexdigest(),
        "ipAdapterScale": scale,
        "size": SIBLING_SIZE,
        "steps": SIBLING_STEPS,
        "guidance": GUIDANCE,
        "models": {"sdxl": weights.SDXL_REV, "vae": weights.VAE_REV, "ipAdapter": bw.IPA_REV},
    }


def calibration_siblings(maker: Any, ident: Identity, identity_index: int, seed_face: Image.Image, *, scale: float,
                         size: int = SIBLING_SIZE, steps: int = SIBLING_STEPS) -> list[PhotoSource]:
    """The 4 calibration photos of one identity: one IP-Adapter pass each, own seed and slot prompt."""
    out = []
    for slot in CAL_SIBLING_SLOTS:
        seed = cal_sibling_seed(identity_index, slot)
        prompt = sibling_prompt(ident, slot)
        img = maker.sibling(seed_face, prompt, seed, scale=scale, size=size, steps=steps)
        out.append(PhotoSource(to_webp(img), f"cal-ipa:{seed}",
                               {"slot": slot, "seed": seed, "identity": ident.code, "scale": scale,
                                "seedFaceSeed": cal_seed_face_seed(identity_index)}))
    return out


def tiles_as_sources(img: Image.Image, ident: Identity, seed: int) -> list[PhotoSource]:
    return [PhotoSource(to_webp(t), f"sheet:{seed}", {"tile": k, "seed": seed, "identity": ident.code})
            for k, t in enumerate(cut_sheet(img))]


def rgb_array(img: Image.Image) -> np.ndarray:
    return np.asarray(img.convert("RGB"))
