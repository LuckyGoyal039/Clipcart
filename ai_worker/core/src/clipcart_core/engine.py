"""SDXL + InstantID engine around the vendored (unmodified) diffusers community pipeline.

torch and diffusers are imported lazily, inside functions only, so the light modules (request,
images, errors, pricing, timing) never pull them in.

C5: `draw_kps` (vendored) draws RGB colours on an exactly WxH canvas and returns a PIL RGB image.
    There is no BGR anywhere here.
"""

from __future__ import annotations

import contextlib
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any, Final, Literal, Protocol, runtime_checkable

import numpy as np

from clipcart_core.errors import ErrorCode, JobError
from clipcart_core.lora.spec import LoraSpec
from clipcart_core.request import GenerationRequest
from clipcart_core.timing import Deadline, SoftDeadline

EMBED_DIM: Final[int] = 512
IP_NUM_TOKENS: Final[int] = 16
# load_ip_adapter_instantid's default scale; every generate() call resets to it in `finally`.
LOAD_TIME_IP_SCALE: Final[float] = 0.5
CLIP_MAX_TOKENS: Final[int] = 77

# Paths relative to the models dir (same layout locally and on the Volume).
SDXL_DIR: Final[str] = "sdxl-base"
VAE_DIR: Final[str] = "sdxl-vae-fp16-fix"
CONTROLNET_DIR: Final[str] = "instantid/ControlNetModel"
IP_ADAPTER_FILE: Final[str] = "instantid/ip-adapter.bin"
# The one adapter name a LoRA generation loads under (always unloaded in lora_scope's finally).
LORA_ADAPTER: Final[str] = "clipcart_lora"

OnStep = Callable[[int, int], None]

# Low-VRAM placement modes (the laptop GPU has 6 GB; SDXL UNet + ControlNet in fp16 need ~7.7 GB).
#   none        whole pipeline on `device` (Modal A10, 24 GB)
#   model       diffusers model CPU offload: one whole model on the GPU at a time
#   group       diffusers group offload, leaf level, CUDA stream prefetch, pinned on the fly
#               (RTX 4050 6 GB, 768x768, 25 steps: ~64 s warm, peak ~1.6 GB allocated)
#   sequential  diffusers sequential CPU offload: lowest VRAM, slowest
Offload = Literal["none", "model", "group", "sequential"]
OFFLOAD_MODES: Final[tuple[str, ...]] = ("none", "model", "group", "sequential")


@runtime_checkable
class Engine(Protocol):
    def generate(
        self,
        req: GenerationRequest,
        seed: int,
        cond_emb_raw: np.ndarray | None,
        kps_canvas: np.ndarray | None,
        deadline: Deadline,
        on_step: OnStep | None = None,
    ) -> np.ndarray:
        """Float32 [0,1] RGB image, HxWx3 (H, W from req.settings).

        cond_emb_raw / kps_canvas are None for a generation with no reference photo (prompt_only only).

        An engine that supports LoRA also takes a keyword-only `lora: LoraSpec | None = None`; run_job only
        passes it when a LoRA is used, so engines without it keep working for the other methods."""
        ...

    def prompt_warnings(self, req: GenerationRequest) -> list[str]:
        """Warnings about the prompt (e.g. prompt_truncated_77_tokens). Never raises for valid input."""
        ...


def _torch_dtype(dtype: Any) -> Any:
    import torch

    if isinstance(dtype, torch.dtype):
        return dtype
    if isinstance(dtype, str) and dtype in ("float16", "float32", "bfloat16"):
        return getattr(torch, dtype)
    raise ValueError(f"unsupported dtype {dtype!r}")


def _vendored() -> Any:
    from clipcart_core.vendor import pipeline_stable_diffusion_xl_instantid as mod

    return mod


_PIPELINE_CLASS: Any = None


def instantid_pipeline_class() -> Any:
    """The vendored pipeline class plus one signature adapter (the vendored file stays byte-identical).

    Drift found by the tiny CPU test: the vendored `__call__` passes 14 POSITIONAL arguments to
    `check_inputs`, but diffusers 0.43.0's StableDiffusionXLControlNetPipeline.check_inputs has
    `ip_adapter_image` and `ip_adapter_image_embeds` in the middle of its signature, so every
    argument after `pooled_prompt_embeds` lands one or two slots off and the call raises
    TypeError. This subclass accepts the vendored order and forwards by keyword. Nothing else of the
    vendored pipeline is changed.
    """
    global _PIPELINE_CLASS
    if _PIPELINE_CLASS is not None:
        return _PIPELINE_CLASS
    base = _vendored().StableDiffusionXLInstantIDPipeline

    class ClipCartInstantIDPipeline(base):  # type: ignore[misc, valid-type]
        def check_inputs(  # noqa: PLR0913 - mirrors the vendored positional call exactly
            self,
            prompt,
            prompt_2,
            image,
            callback_steps,
            negative_prompt=None,
            negative_prompt_2=None,
            prompt_embeds=None,
            negative_prompt_embeds=None,
            pooled_prompt_embeds=None,
            negative_pooled_prompt_embeds=None,
            controlnet_conditioning_scale=1.0,
            control_guidance_start=0.0,
            control_guidance_end=1.0,
            callback_on_step_end_tensor_inputs=None,
        ):
            return super().check_inputs(
                prompt,
                prompt_2,
                image,
                callback_steps,
                negative_prompt=negative_prompt,
                negative_prompt_2=negative_prompt_2,
                prompt_embeds=prompt_embeds,
                negative_prompt_embeds=negative_prompt_embeds,
                pooled_prompt_embeds=pooled_prompt_embeds,
                negative_pooled_prompt_embeds=negative_pooled_prompt_embeds,
                controlnet_conditioning_scale=controlnet_conditioning_scale,
                control_guidance_start=control_guidance_start,
                control_guidance_end=control_guidance_end,
                callback_on_step_end_tensor_inputs=callback_on_step_end_tensor_inputs,
            )

    _PIPELINE_CLASS = ClipCartInstantIDPipeline
    return _PIPELINE_CLASS


def _check_offload(offload: str, device: str) -> None:
    if offload not in OFFLOAD_MODES:
        raise ValueError(f"offload must be one of {OFFLOAD_MODES}, got {offload!r}")
    if offload != "none" and str(device).startswith("cpu"):
        raise ValueError("offload needs an accelerator device (cuda), not cpu")


def _apply_offload(pipe: Any, device: str, offload: str) -> None:
    """Install the diffusers offload hooks, then pin the InstantID image projector on `device`.

    `image_proj_model` is a plain attribute of the vendored pipeline, not a registered component, so no
    offload hook manages it; the vendored `_encode_prompt_image_emb` moves the embedding to the
    execution device and calls it, so it must live there (it is small: ~60 MB in fp16).
    """
    import torch

    if offload == "model":
        pipe.enable_model_cpu_offload(device=device)
    elif offload == "group":
        pipe.enable_group_offload(
            onload_device=torch.device(device),
            offload_device=torch.device("cpu"),
            offload_type="leaf_level",
            use_stream=True,
            # Pre-pinning all ~9 GB of weights fails on Windows (CUDA OOM in cudaHostAlloc); pin per group.
            low_cpu_mem_usage=True,
        )
    elif offload == "sequential":
        pipe.enable_sequential_cpu_offload(device=device)
    proj = getattr(pipe, "image_proj_model", None)
    if proj is not None:
        proj.to(device)


class SdxlInstantIdEngine:
    """Owns one loaded StableDiffusionXLInstantIDPipeline. Not thread-safe (one call at a time)."""

    offload: str = "none"

    def __init__(self, pipe: Any, device: str, base_attn_processors: dict[str, Any]) -> None:
        self.pipe = pipe
        self.device = device
        self._base_attn_processors = dict(base_attn_processors)
        self._ip_attn_processors = dict(pipe.unet.attn_processors)
        self._plain: Any = None  # prompt_only pipeline, built lazily from the same modules

    # ---------------------------------------------------------------- loading
    @classmethod
    def load(
        cls,
        models_dir: Path,
        device: Literal["cuda", "cpu"],
        dtype: Any = "float16",
        offload: Offload = "none",
    ) -> SdxlInstantIdEngine:
        """Load from explicit local paths only (local_files_only=True; never downloads).

        `offload` picks a low-VRAM placement (see OFFLOAD_MODES); "none" keeps the M0 behaviour.
        """
        _check_offload(offload, device)
        from diffusers import AutoencoderKL, ControlNetModel

        models_dir = Path(models_dir)
        tdtype = _torch_dtype(dtype)
        variant = "fp16" if str(tdtype) == "torch.float16" else None
        controlnet = ControlNetModel.from_pretrained(
            str(models_dir / CONTROLNET_DIR), torch_dtype=tdtype, local_files_only=True, use_safetensors=True
        )
        vae = AutoencoderKL.from_pretrained(
            str(models_dir / VAE_DIR), torch_dtype=tdtype, local_files_only=True, use_safetensors=True
        )
        pipe = instantid_pipeline_class().from_pretrained(
            str(models_dir / SDXL_DIR),
            controlnet=controlnet,
            vae=vae,
            torch_dtype=tdtype,
            variant=variant,
            use_safetensors=True,
            local_files_only=True,
            add_watermarker=False,
        )
        return cls.from_pipeline(pipe, models_dir / IP_ADAPTER_FILE, device, offload=offload)

    @classmethod
    def from_pipeline(
        cls, pipe: Any, ip_adapter_path: Path, device: str, offload: Offload = "none"
    ) -> SdxlInstantIdEngine:
        """Wrap an already-built (unpatched) InstantID pipeline and load the IP adapter into it."""
        _check_offload(offload, device)
        if offload == "none":
            pipe.to(device)
        # Snapshot BEFORE the vendored loader swaps processors (prompt_only restores these).
        base = dict(pipe.unet.attn_processors)
        # Vendored loader: torch.load(path, map_location="cpu") -> weights_only=True on torch >= 2.6.
        # With offload the pipeline is still on the CPU here, so the IP processors (UNet submodules)
        # get the offload hooks below together with the rest of the UNet.
        pipe.load_ip_adapter_instantid(str(ip_adapter_path))
        if offload != "none":
            _apply_offload(pipe, device, offload)
        pipe.set_progress_bar_config(disable=True)
        engine = cls(pipe, device, base)
        engine.offload = offload
        return engine

    # ------------------------------------------------------------- processors
    @property
    def base_attn_processors(self) -> dict[str, Any]:
        return dict(self._base_attn_processors)

    @contextlib.contextmanager
    def base_processors(self) -> Iterator[None]:
        """Temporarily restore the pre-InstantID attention processors (used by prompt_only).

        IPAttnProcessor treats the last 16 encoder tokens as image tokens, so a prompt-only call
        must never run with the IP processors installed. Always restored in `finally`.
        """
        self.pipe.unet.set_attn_processor(dict(self._base_attn_processors))
        try:
            yield
        finally:
            self.pipe.unet.set_attn_processor(dict(self._ip_attn_processors))

    def _plain_pipeline(self) -> Any:
        """A plain StableDiffusionXLPipeline over the SAME loaded modules (no new weights, no VRAM).

        Same unet, vae, text encoders and tokenizers; a fresh scheduler from the same config (the
        scheduler holds per-call state). It never calls `.to()`: the offload hooks live on the shared
        modules, so the plain pipeline inherits them. Must run inside `base_processors()`.
        """
        if self._plain is None:
            from diffusers import StableDiffusionXLPipeline

            p = self.pipe
            self._plain = StableDiffusionXLPipeline(
                vae=p.vae,
                text_encoder=p.text_encoder,
                text_encoder_2=p.text_encoder_2,
                tokenizer=p.tokenizer,
                tokenizer_2=p.tokenizer_2,
                unet=p.unet,
                scheduler=type(p.scheduler).from_config(p.scheduler.config),
                force_zeros_for_empty_prompt=bool(p.config.get("force_zeros_for_empty_prompt", True)),
                add_watermarker=False,
            )
            self._plain.set_progress_bar_config(disable=True)
        return self._plain

    # ------------------------------------------------------------------- LoRA
    @contextlib.contextmanager
    def lora_scope(self, lora: LoraSpec | None) -> Iterator[None]:
        """Load `lora` into the shared UNet for one call and ALWAYS take it out again.

        Order: refuse offload (the hooks would not see the injected layers) and a missing file BEFORE touching
        the pipeline; snapshot the installed attention processors; load + activate; yield; in `finally` unload
        and put the exact processor objects back. If a LoRA layer is still in the UNet afterwards the
        container retires (INTERNAL/lora_unload_failed): the next request must never see this user's LoRA.
        """
        if lora is None:
            yield
            return
        if self.offload != "none":
            raise JobError(ErrorCode.VALIDATION_FAILED, "lora_needs_full_gpu",
                           "LoRA generation runs on the cloud GPU only.", stage="generate")
        path = Path(lora.path)
        if not path.is_file():
            raise JobError(ErrorCode.LORA_FILE_MISSING, "lora_file_missing",
                           "The trained LoRA file is missing. Train the LoRA again.", stage="generate")
        unet = self.pipe.unet
        procs = dict(unet.attn_processors)  # what is installed now (IP or base processors)
        # peft freezes every base weight when it injects (requires_grad -> False) and unloading does not undo
        # it. That flag changes which CPU kernels run (found by the tiny A/B/A test: outputs drift ~1e-6), so
        # the exact flags are put back too.
        grads = [(p, p.requires_grad) for p in unet.parameters()]
        try:
            try:
                from safetensors.torch import load_file

                state = load_file(str(path), device="cpu")
                self.pipe.load_lora_weights(state, adapter_name=LORA_ADAPTER)
                # Raises when nothing was loaded under the name (e.g. a file with no UNet LoRA keys).
                self.pipe.set_adapters([LORA_ADAPTER], adapter_weights=[float(lora.strength)])
            except Exception:  # noqa: BLE001 - any load problem means the file is not a usable LoRA
                raise JobError(ErrorCode.VALIDATION_FAILED, "lora_file_invalid",
                               "The trained LoRA file could not be loaded. Train the LoRA again.",
                               stage="generate") from None
            yield
        finally:
            unload_error = False
            try:
                self.pipe.unload_lora_weights()
            except Exception:  # noqa: BLE001 - whatever went wrong, the adapter may still be in the UNet
                unload_error = True
            finally:
                unet.set_attn_processor(procs)
                for p, flag in grads:
                    p.requires_grad_(flag)
            # Checked even when unload raised: a LoRA left in the shared UNet must retire the container.
            if unload_error or _has_tuner_layers(unet):
                raise JobError(ErrorCode.INTERNAL, "lora_unload_failed",
                               "An internal error occurred.", stage="generate")

    # ----------------------------------------------------------------- warnings
    def prompt_warnings(self, req: GenerationRequest) -> list[str]:
        tok = getattr(self.pipe, "tokenizer", None)
        if tok is None:
            return []
        limit = int(getattr(tok, "model_max_length", CLIP_MAX_TOKENS) or CLIP_MAX_TOKENS)
        ids = tok(req.prompt, truncation=False, padding=False, add_special_tokens=True)["input_ids"]
        return ["prompt_truncated_77_tokens"] if len(ids) > limit else []

    def diagnostics(self) -> dict[str, Any]:
        import torch

        out: dict[str, Any] = {"torch": torch.__version__.split("+")[0]}
        if self.device == "cuda" and torch.cuda.is_available():
            out["gpuName"] = torch.cuda.get_device_name(0)
            out["peakVramMb"] = int(torch.cuda.max_memory_allocated() // (1024 * 1024))
        if self.offload != "none":
            out["offload"] = self.offload
        return out

    # ----------------------------------------------------------------- generate
    def generate(
        self,
        req: GenerationRequest,
        seed: int,
        cond_emb_raw: np.ndarray | None,
        kps_canvas: np.ndarray | None,
        deadline: Deadline,
        on_step: OnStep | None = None,
        *,
        lora: LoraSpec | None = None,
    ) -> np.ndarray:
        """`lora`: a resolved LoRA for this call (req.face_method is then the BASE method: prompt_only for
        `lora`, instantid for `lora_instantid`). It is loaded and unloaded around the call (lora_scope)."""
        import torch
        from PIL import Image

        s = req.settings
        width, height = int(s.width), int(s.height)
        plain = req.face_method == "prompt_only"
        # Identity inputs given are always checked (prompt_only too). Only prompt_only may have none at all
        # (a generation with no character, so no reference photo).
        emb = control = None
        if cond_emb_raw is None or kps_canvas is None:
            if not plain:
                raise ValueError(f"{req.face_method} needs cond_emb_raw and kps_canvas")
        else:
            emb = np.asarray(cond_emb_raw, dtype=np.float32).reshape(-1)
            if emb.shape != (EMBED_DIM,) or not np.isfinite(emb).all():
                raise ValueError(f"cond_emb_raw must be finite float32[{EMBED_DIM}], got shape {emb.shape}")
            kps = np.asarray(kps_canvas, dtype=np.float32)
            if kps.shape != (5, 2) or not np.isfinite(kps).all():
                raise ValueError(f"kps_canvas must be finite (5,2), got {kps.shape}")
            # C5: keypoints are already mapped to the WxH canvas (C4); draw_kps keeps RGB colours.
            control = _vendored().draw_kps(Image.new("RGB", (width, height)), kps)
        strength = float(s.identity_strength)
        total = int(s.steps)
        steps_done = 0

        def _on_step_end(_pipe: Any, i: int, _t: Any, _kwargs: dict[str, Any]) -> dict[str, Any]:
            nonlocal steps_done
            steps_done = i + 1
            if on_step is not None:
                on_step(steps_done, total)
            deadline.check()
            return {}

        if self.device == "cuda" and torch.cuda.is_available():
            torch.cuda.reset_peak_memory_stats()
        generator = torch.Generator("cpu").manual_seed(int(seed))  # portable initial noise
        with self.lora_scope(lora):
            try:
                deadline.check()
                if plain:
                    # Plain SDXL: no identity inputs; the IP processors would drop the last 16 text tokens,
                    # so the load-time processors are swapped in and put back in finally.
                    with self.base_processors():
                        out = self._plain_pipeline()(
                            prompt=req.prompt,
                            negative_prompt=req.negative_prompt,
                            num_inference_steps=total,
                            guidance_scale=float(s.guidance_scale),
                            width=width,
                            height=height,
                            generator=generator,
                            output_type="np",
                            callback_on_step_end=_on_step_end,
                        )
                else:
                    assert emb is not None
                    self.pipe.set_ip_adapter_scale(strength)
                    out = self.pipe(
                        prompt=req.prompt,
                        negative_prompt=req.negative_prompt,
                        image_embeds=torch.from_numpy(emb.copy()),
                        image=control,
                        controlnet_conditioning_scale=strength,
                        num_inference_steps=total,
                        guidance_scale=float(s.guidance_scale),
                        width=width,
                        height=height,
                        generator=generator,
                        output_type="np",
                        callback_on_step_end=_on_step_end,
                    )
            except SoftDeadline:
                raise JobError(
                    ErrorCode.TIMEOUT,
                    "soft_deadline",
                    f"Generation stopped at the {deadline.seconds:g} s soft deadline.",
                    stage="generate",
                    details={"stepsDone": steps_done, "steps": total},
                ) from None
            except torch.OutOfMemoryError:
                if torch.cuda.is_available():
                    torch.cuda.empty_cache()
                raise JobError(
                    ErrorCode.GPU_OUT_OF_MEMORY,
                    "cuda_oom",
                    "The GPU ran out of memory. Try a smaller size or fewer steps.",
                    stage="generate",
                ) from None
            except torch.AcceleratorError:
                raise JobError(ErrorCode.INTERNAL, "cuda_error", "A GPU error occurred.", stage="generate") from None
            finally:
                # No state leaks between requests: back to the load-time scale whatever happened.
                self.pipe.set_ip_adapter_scale(LOAD_TIME_IP_SCALE)

        images = out.images
        img = np.asarray(images[0] if isinstance(images, (list, tuple)) or np.ndim(images) == 4 else images)
        return img.astype(np.float32, copy=False)


def _has_tuner_layers(module: Any) -> bool:
    """True while any peft LoRA layer (BaseTunerLayer) is still inside `module`."""
    try:
        from peft.tuners.tuners_utils import BaseTunerLayer
    except Exception:  # noqa: BLE001 - without peft no LoRA could have been loaded
        return False
    return any(isinstance(m, BaseTunerLayer) for m in module.modules())
