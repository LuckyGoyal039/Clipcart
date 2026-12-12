"""The one entry point M0 (CLI/Modal), M3 (queue worker) and M5 (bench) call.

run_job never raises Exception: every failure becomes a plain-dict outcome with a classified
error. BaseException (KeyboardInterrupt, SystemExit, Modal's InputCancellation) propagates.
Everything in the outcome is a plain JSON-safe type, plus `imageWebp` bytes.
"""

from __future__ import annotations

import hashlib
import sys
import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from decimal import Decimal
from typing import Any, Final

import numpy as np

from clipcart_core.engine import Engine
from clipcart_core.errors import ErrorCode, JobError
from clipcart_core.face import Face, FaceAnalyzer
from clipcart_core.geometry import bbox_to_list, map_kps_to_canvas
from clipcart_core.images import RefImage, decode_rgb, encode_webp, load_reference, to_uint8
from clipcart_core.log import get_logger, prompt_fingerprint
from clipcart_core.lora.spec import LoraSpec, apply_trigger, is_lora_method, validate_lora_request
from clipcart_core.pricing import cost_usd
from clipcart_core.request import GenerationRequest, resolve_seed, validate_request
from clipcart_core.scoring import ScoreResult, primary_face, score_image
from clipcart_core.timing import Deadline, SoftDeadline, StageTimer

MIN_REF_DET_SCORE: Final[float] = 0.5
MIN_REF_FACE_SIDE: Final[float] = 64.0

# GenerationStage names (openapi) reported through on_stage.
STAGE_LOADING_MODEL: Final[str] = "loading_model"
STAGE_GENERATING: Final[str] = "generating"
STAGE_SCORING: Final[str] = "scoring"
STAGE_DONE: Final[str] = "done"

OnStage = Callable[[str, int], None]


@dataclass(frozen=True)
class PreparedReference:
    image: RefImage
    face: Face
    face_count: int
    cond_emb_raw: np.ndarray  # glintr100 RAW -> engine
    score_emb_norm: np.ndarray  # w600k_r50 normalized -> cosine
    warnings: tuple[str, ...]

    def face_info(self) -> dict[str, Any]:
        return {"faceCount": self.face_count, "detScore": round(float(self.face.det_score), 6), "bbox": bbox_to_list(self.face.bbox)}


def _no_face(cause: str, message: str) -> JobError:
    return JobError(
        ErrorCode.NO_FACE_IN_REFERENCE,
        "no_usable_face",
        message,
        stage="referenceFace",
        details={"cause": cause},
    )


def prepare_reference(data: bytes, faces: FaceAnalyzer) -> PreparedReference:
    """Decode the reference (C1, C2), find its largest face, compute both embeddings (C8).

    Raises JobError(VALIDATION_FAILED/invalid_reference) or JobError(NO_FACE_IN_REFERENCE).
    """
    ref = load_reference(data)
    found = faces.detect(ref.rgb)
    if not found:
        raise _no_face("none", "No face was found in the reference photo.")
    face = found[0]
    for f in found[1:]:
        if f.area > face.area:
            face = f
    if face.det_score < MIN_REF_DET_SCORE:
        raise _no_face("low_confidence", "The face in the reference photo is not clear enough.")
    if face.short_side < MIN_REF_FACE_SIDE:
        raise _no_face("too_small", f"The face in the reference photo is smaller than {int(MIN_REF_FACE_SIDE)} px.")
    cond = np.asarray(faces.cond_embedding_raw(ref.rgb, face), dtype=np.float32).reshape(-1)
    norm = np.asarray(faces.score_embedding_norm(ref.rgb, face), dtype=np.float32).reshape(-1)
    warns = list(ref.warnings)
    if len(found) > 1:
        warns.append("multiple_faces_in_reference")
    return PreparedReference(
        image=ref, face=face, face_count=len(found), cond_emb_raw=cond, score_emb_norm=norm, warnings=tuple(warns)
    )


def classify_exception(exc: BaseException, stage: str) -> JobError:
    """Map an exception raised inside a job to a JobError, by TYPE only (never by message text)."""
    if isinstance(exc, JobError):
        return exc
    if isinstance(exc, SoftDeadline):
        return JobError(ErrorCode.TIMEOUT, "soft_deadline", "Generation stopped at the soft deadline.", stage=stage)
    torch = sys.modules.get("torch")  # a torch exception can only exist if torch was imported
    if torch is not None:
        oom = getattr(torch, "OutOfMemoryError", None)
        accel = getattr(torch, "AcceleratorError", None)
        if oom is not None and isinstance(exc, oom):
            try:
                if torch.cuda.is_available():
                    torch.cuda.empty_cache()
            except Exception:  # noqa: BLE001 - best effort only
                pass
            return JobError(
                ErrorCode.GPU_OUT_OF_MEMORY, "cuda_oom", "The GPU ran out of memory. Try a smaller size or fewer steps.", stage=stage
            )
        if accel is not None and isinstance(exc, accel):
            return JobError(ErrorCode.INTERNAL, "cuda_error", "A GPU error occurred.", stage=stage)
    # Everything else, including host MemoryError, is a bug or an unknown failure: final, never retried.
    return JobError(
        ErrorCode.INTERNAL,
        "unexpected_remote",
        "An unexpected error occurred.",
        stage=stage,
        details={"exceptionType": type(exc).__name__},
    )


def _outcome(
    status: str,
    request_id: str,
    *,
    result: dict[str, Any] | None,
    error: JobError | None,
    image: bytes | None,
    timings: dict[str, Any],
) -> dict[str, Any]:
    return {
        "status": status,
        "requestId": request_id,
        "result": result,
        "error": error.to_dict() if error is not None else None,
        "imageWebp": image,
        "retire": bool(error.retire) if error is not None else False,
        "timings": timings,
    }


def run_job(
    raw_camel: Mapping[str, Any],
    reference: bytes | None,
    *,
    engine: Engine,
    faces: FaceAnalyzer,
    request_id: str,
    cold_start_ms: int,
    gpu_type: str | None,
    deadline: Deadline,
    on_stage: OnStage | None = None,
    rate_usd_s: Decimal = Decimal(0),
    pipeline: str = "real",
    image_index: int = 0,
    lora: LoraSpec | None = None,
) -> dict[str, Any]:
    """Validate -> reference face -> generate -> encode/decode -> output face -> score.

    Returns {"status","requestId","result"|None,"error"|None,"imageWebp": bytes|None,"retire","timings"}.
    `rate_usd_s` is the expected container rate (pricing.expected_rate) used for costUsd.
    One call makes ONE image: `image_index` (0..numImages-1) uses seed + image_index, so a caller
    loops over the images; any index above 0 needs a fixed seed (the caller must pass it).

    `lora`: the resolved LoRA for a `lora` / `lora_instantid` request. The request is then validated as its
    base method (prompt_only / instantid), the engine gets the prompt with the trigger word and the spec, and
    the result keeps the user's prompt and faceMethod plus loraId and triggerWord. Without a spec a LoRA method
    fails validation exactly as today ("Available now: ...").

    `reference` None: a generation with no character (plain text-to-image). Only a method that runs as
    prompt_only can do that (else VALIDATION_FAILED/invalid_reference); the output face is still detected
    (faceDetected) but there is nothing to score it against (scores.arcface and referenceFace are null).
    """
    log = get_logger(requestId=request_id)
    started = time.perf_counter()
    timer = StageTimer()
    stage = "validate"
    cold = max(0, int(cold_start_ms))

    def timings() -> dict[str, Any]:
        return {"coldStartMs": cold, "runMs": _ms_since(started), "totalMs": None, "stagesMs": dict(timer.stages_ms)}

    def report(name: str, progress: int) -> None:
        if on_stage is None:
            return
        try:
            on_stage(name, progress)
        except Exception as exc:  # noqa: BLE001 - a progress write must never fail the job
            log.warning("on_stage_failed", stage=name, error=type(exc).__name__)

    try:
        with timer.stage("validate"):
            use_lora = lora is not None and isinstance(raw_camel, Mapping) and is_lora_method(raw_camel.get("faceMethod"))
            req: GenerationRequest = validate_lora_request(raw_camel) if use_lora else validate_request(raw_camel)
            _check_image_index(image_index, req)
            seed = resolve_seed(req.seed, req.num_images) + image_index
        log.info("job_started", stage="validate", **prompt_fingerprint(req.prompt), seed=seed)

        stage = "referenceFace"
        prepared: PreparedReference | None = None
        with timer.stage("referenceFace"):
            if reference is not None:
                prepared = prepare_reference(reference, faces)
            elif req.face_method != "prompt_only":  # the base method (instantid for lora_instantid)
                raise JobError(ErrorCode.VALIDATION_FAILED, "invalid_reference",
                               "This face method needs a reference photo of a character.", stage="referenceFace")
        warns: list[str] = list(prepared.warnings) if prepared is not None else []
        warns.extend(w for w in engine.prompt_warnings(req) if w not in warns)

        stage = "generate"
        report(STAGE_GENERATING, 0)
        width, height = req.settings.width, req.settings.height

        def on_step(done: int, total: int) -> None:
            report(STAGE_GENERATING, int(100 * done / max(1, total)))

        with timer.stage("generate"):
            deadline.check()
            # C4. No reference (prompt_only only): no identity inputs at all.
            kps_canvas = (map_kps_to_canvas(prepared.face.kps, prepared.image.size, (width, height))
                          if prepared is not None else None)
            cond = prepared.cond_emb_raw if prepared is not None else None
            if use_lora:
                assert lora is not None
                ereq = req.model_copy(update={"prompt": apply_trigger(req.prompt, lora.trigger_word)})
                img01 = engine.generate(ereq, seed, cond, kps_canvas, deadline, on_step, lora=lora)
            else:
                img01 = engine.generate(req, seed, cond, kps_canvas, deadline, on_step)

        stage = "encode"
        with timer.stage("encode"):
            rgb = to_uint8(img01)  # C6 (NaN/Inf -> INTERNAL/non_finite_output)
            if rgb.shape[:2] != (height, width):
                raise RuntimeError(f"engine returned {rgb.shape[1]}x{rgb.shape[0]}, expected {width}x{height}")
            webp = encode_webp(rgb)  # C7
            decoded = decode_rgb(webp)  # score exactly the stored bytes

        stage = "outputFace"
        report(STAGE_SCORING, 0)
        with timer.stage("outputFace"):
            out_faces = faces.detect(decoded)

        stage = "score"
        with timer.stage("score"):
            score = (score_image(decoded, [prepared.score_emb_norm], faces, detected=out_faces)
                     if prepared is not None else _unscored(out_faces))
        if score.face_count > 1:
            warns.append("multiple_faces_in_output")

        t = timings()
        run_ms = t["runMs"]
        result: dict[str, Any] = {
            "seed": seed,
            "prompt": req.prompt,
            "negativePrompt": req.negative_prompt,
            "baseModel": req.base_model,
            "faceMethod": str(raw_camel["faceMethod"]) if use_lora else req.face_method,
            "numImages": req.num_images,
            "position": image_index,
            "settings": req.settings.model_dump(by_alias=True, mode="json"),
            "faceDetected": score.face_detected,
            "scores": {"arcface": score.arcface},
            "referenceFace": prepared.face_info() if prepared is not None else None,
            "outputFace": score.face_info(),
            "image": {
                "width": int(decoded.shape[1]),
                "height": int(decoded.shape[0]),
                "bytes": len(webp),
                "sha256": hashlib.sha256(webp).hexdigest(),
            },
            "timings": t,
            "gpuType": gpu_type,
            "costUsd": cost_usd(rate_usd_s, Decimal(cold + run_ms) / Decimal(1000)),
            "pipeline": pipeline,
            "warnings": warns,
        }
        if use_lora:
            assert lora is not None
            result["loraId"] = lora.lora_id
            result["triggerWord"] = lora.trigger_word
        diag = getattr(engine, "diagnostics", None)
        if callable(diag):
            result["diagnostics"] = dict(diag())
        report(STAGE_DONE, 100)
        log.info("job_succeeded", stage="done", durationMs=run_ms, faceDetected=score.face_detected)
        return _outcome("succeeded", request_id, result=result, error=None, image=webp, timings=t)
    except Exception as exc:  # noqa: BLE001 - run_job never raises Exception by contract
        err = classify_exception(exc, stage)
        t = timings()
        log.warning(
            "job_failed",
            stage=err.stage,
            code=err.code.value,
            reason=err.reason,
            durationMs=t["runMs"],
            exceptionType=type(exc).__name__,
        )
        return _outcome("failed", request_id, result=None, error=err, image=None, timings=t)


def _unscored(found: list[Face]) -> ScoreResult:
    """The output face without a reference to compare it with: found or not, but never an arcface score."""
    face = primary_face(found)
    if face is None:
        return ScoreResult(face_detected=False, arcface=None, face_count=0, det_score=None, bbox=None)
    return ScoreResult(face_detected=True, arcface=None, face_count=len(found),
                       det_score=round(float(face.det_score), 6), bbox=bbox_to_list(face.bbox))


def _check_image_index(image_index: Any, req: GenerationRequest) -> None:
    bad: str | None = None
    if isinstance(image_index, bool) or not isinstance(image_index, int):
        bad = "Must be an integer"
    elif not 0 <= image_index < req.num_images:
        bad = f"Must be between 0 and {req.num_images - 1}"
    elif image_index > 0 and req.seed is None:
        bad = "Needs a fixed seed when above 0"
    if bad is not None:
        raise JobError(
            ErrorCode.VALIDATION_FAILED,
            "invalid_request",
            "1 field is invalid.",
            stage="validate",
            errors=[{"path": "imageIndex", "message": bad}],
        )


def _ms_since(t0: float) -> int:
    return max(0, int(round((time.perf_counter() - t0) * 1000.0)))


def load_error_outcome(error: JobError, request_id: str, cold_start_ms: int) -> dict[str, Any]:
    """Outcome for a container whose @enter failed: the same error on every call, container retires."""
    return _outcome(
        "failed",
        request_id,
        result=None,
        error=error,
        image=None,
        timings={"coldStartMs": max(0, int(cold_start_ms)), "runMs": 0, "totalMs": None, "stagesMs": {}},
    )
