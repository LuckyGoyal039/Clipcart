"""Modal app `clipcart-real-models`: real open models for ClipCart's plug-ins. TEST ONLY.

Separate from the cloud worker (ai_worker/worker, app `clipcart-worker`), which this file never imports or
changes. It uses its own opt-in, CLIPCART_REAL_MODELS=1, and never reads the cloud worker's paid gate.

Classes (no min_containers / keep-warm, no schedule, short scaledown, strict timeout; max 1 container each,
except LtxVideo and LipSync: up to PARALLEL_CONTAINERS, because a story video (kind "script") renders up to
3 scenes at once per job and up to 2 such jobs run side by side):
- LtxVideo    L4 GPU   LTX-Video 0.9.8 2B distilled, image -> video (and start + end frame)
- LtxVideo13B L40S GPU LTX-Video 0.9.8 13B distilled, the same calls (a story video's model ltx_13b)
- LtxVideo25  H100 GPU LTX-2.5 22B distilled, image -> video, start frame only (a story video's model ltx_2_5)
- KokoroTts   CPU      Kokoro-82M (kokoro-onnx), text -> 24 kHz wav
- DittoTalker L4 GPU   Ditto talking head (PyTorch backend), image + wav -> mp4   (see DITTO_* below)
- LipSync     L4 GPU   LatentSync 1.5, silent clip + speech wav -> the same clip with the speaker's mouth synced

Setup functions (CPU, the only ones that download; each is idempotent and writes READY.json last):
- fetch_ltx, fetch_ltx13, fetch_ltx25, fetch_kokoro, fetch_ditto, fetch_latentsync -> the Volume `clipcart-rm-weights`
  (pinned revisions + sha256). LTX-2.5 is a gated Hugging Face repo: fetch_ltx25 takes a read token as its argument
  (the account must have accepted the LTX-2.x Community License); the token is used for that download only, never
  stored on the Volume or in the app.

Usage (from the repo root, with the Modal CLI that is already logged in):
    set CLIPCART_REAL_MODELS=1
    modal run ai_worker/real_models/rm_app.py::fetch_ltx       # once: weights into the Volume
    modal deploy ai_worker/real_models/rm_app.py               # idle = $0 (no warm containers)
    ... CLIPCART_VIDEO_ENGINE=ltx_modal on the local worker ...
    modal app stop clipcart-real-models                      # when done testing

Remote methods never raise: they return {"ok": True, ...} or {"ok": False, "code", "reason"}. They never
log prompts or scripts. Progress goes to the Modal Dict `clipcart-rm-progress` under the caller's token.
"""

from __future__ import annotations

import os
import time
from pathlib import Path
from typing import Any

import modal

APP_NAME = "clipcart-real-models"
VOLUME_NAME = "clipcart-rm-weights"
PROGRESS_DICT = "clipcart-rm-progress"
MOUNT = "/models"
OPT_IN_ENV = "CLIPCART_REAL_MODELS"

if modal.is_local() and os.environ.get(OPT_IN_ENV) != "1":
    raise RuntimeError(f"rm_app is test-only and costs money: set {OPT_IN_ENV}=1 in your own shell to use it")

# ---------------------------------------------------------------------------------------------- pins
LTX_REPO = "Lightricks/LTX-Video"
LTX_REV = "8984fa25007f376c1a299016d0957a37a2f797bb"
LTX_FILE = "ltxv-2b-0.9.8-distilled.safetensors"
LTX_SHA256 = "76aa8c4786af752fa6f951947129d5290c3c6c0b2fadcadea6b5e114ae2cad8f"
# diffusers detects this checkpoint as the 0.9.5-family layout; take its configs from that repo, pinned.
LTX_CONFIG_REPO = "Lightricks/LTX-Video-0.9.5"
LTX_CONFIG_REV = "e58e28c39631af4d1468ee57a853764e11c1d37e"
# The distilled scheduler config (same family as 0.9.8 distilled).
LTX_SCHED_REPO = "Lightricks/LTX-Video-0.9.8-13B-distilled"
LTX_SCHED_REV = "7c64400e1861cc0d7b98d570a1926d5408ec60cd"
LTX_DIR = f"{MOUNT}/ltx-2b-0.9.8-distilled"  # diffusers layout, bf16 (T5 converted from fp32 once)
LTX_TIMESTEPS = [1000, 993, 987, 981, 975, 909, 725, 0.03]  # documented distilled schedule (8 steps)
# LTX 13B: the diffusers folder of LTX_SCHED_REPO at LTX_SCHED_REV (already pinned above for the scheduler), sha256
# from the HF LFS pointers at that revision. Stored as bf16 (the fp32 T5 halves to about 9.5 GB); about 37 GB on the
# GPU, so an L40S (48 GB). Same distilled schedule and call settings as the 2B.
LTX13_FILES = {
    "text_encoder/model-00001-of-00004.safetensors": "7a68b2c8c080696a10109612a649bc69330991ecfea65930ccfdfbdb011f2686",
    "text_encoder/model-00002-of-00004.safetensors": "b8ed6556d7507e38af5b428c605fb2a6f2bdb7e80bd481308b865f7a40c551ca",
    "text_encoder/model-00003-of-00004.safetensors": "c831635f83041f83faf0024b39c6ecb21b45d70dd38a63ea5bac6c7c6e5e558c",
    "text_encoder/model-00004-of-00004.safetensors": "02a5f2d69205be92ad48fe5d712d38c2ff55627969116aeffc58bd75a28da468",
    "tokenizer/spiece.model": "d60acb128cf7b7f2536e8f38a5b18a05535c9e14c7a355904270e15b0945ea86",
    "transformer/diffusion_pytorch_model-00001-of-00006.safetensors":
        "51ca484ab70d6320374c4522c5fe6477fdea264513d8e87a4ded542fa4d6e0f8",
    "transformer/diffusion_pytorch_model-00002-of-00006.safetensors":
        "57fa900382c3b2ce4375d6faea7d0514418f44339d56f63488d4244988b9d9d9",
    "transformer/diffusion_pytorch_model-00003-of-00006.safetensors":
        "60040ec2cf7a7f592eb6750152fdd0c4297effae79902cb304e3ae128ef0e4d8",
    "transformer/diffusion_pytorch_model-00004-of-00006.safetensors":
        "58544a1ee52213f853e43b090c87f7ff8aa3b5b465ae0e89a8e175a4518d7935",
    "transformer/diffusion_pytorch_model-00005-of-00006.safetensors":
        "0dcc711217c1087e62f2d5b8c72e9e45bf968863fd0c539efab8d4d57d941462",
    "transformer/diffusion_pytorch_model-00006-of-00006.safetensors":
        "7db4ea47f3a60f22ab5191599d1e55cc69c619f8aa8cf54d309ac297411482a0",
    "vae/diffusion_pytorch_model.safetensors": "3419989c7059923ee4134b858e0511d0b294a7c88b7745169763b37ebc4db7f0",
}
LTX13_PATTERNS = ["model_index.json", "scheduler/*", "text_encoder/*", "tokenizer/*", "transformer/*",
                  "vae/config.json", "vae/diffusion_pytorch_model.safetensors"]
LTX13_DIR = f"{MOUNT}/ltx-13b-0.9.8-distilled"
# LTX-2.5 (22B, distilled transformer; Gemma 4 text encoder): the diffusers repo at a pinned revision (gated, LTX-2.x
# Community License: free under $10M annual revenue). Each weight is pinned by its git blob id and size at that
# revision: a gated repo hides the LFS sha256 from anonymous callers, but the blob id is the sha1 of the LFS pointer,
# which holds the file's sha256 and size, so fetch_ltx25 rebuilds the pointer from the file it got and compares
# (_lfs_blob_id): the same check as a pinned sha256. The repo holds
# two shard sets for transformer/ and connectors/; fetch_ltx25 downloads only what each folder's index names, and
# every weight it downloads must be listed here. Not downloaded: transformer_full (the undistilled model), the prompt
# enhancer, the upsamplers and the diffusion decoder (a story clip is one stage at the planned size).
LTX25_REPO = "Lightricks/LTX-2.5-Diffusers"
LTX25_REV = "6c8059af7e66620e0c6bab3237cd591e2fdf61b7"
LTX25_FILES = {
    "audio_vae/diffusion_pytorch_model.safetensors":
        ("29e78729f390a3a618a77b19c5276d9f33ed983e", 106507972),
    "connectors/diffusion_pytorch_model-00001-of-00002.safetensors":
        ("18aac56da47d74f9b109ccf2e4dd10e94ae402e5", 4999998520),
    "connectors/diffusion_pytorch_model-00002-of-00002.safetensors":
        ("747ffed1261344625c7db1e3541f88430ccc0cfb", 1344490576),
    "connectors/diffusion_pytorch_model.safetensors":
        ("6a7676d6bf62588da11dda796f468abf28e929cb", 6344489120),
    "duration_head/diffusion_pytorch_model.safetensors":
        ("dd4e07934023c110bbc3b7e30164a4d845ec69e3", 3808466),
    "text_encoder/model-00001-of-00005.safetensors":
        ("44631d6c2a021add5460faead3a34020e9e04c62", 4961189118),
    "text_encoder/model-00002-of-00005.safetensors":
        ("44827529412f622aa176bd44e7f0aadb83a4152f", 4966688198),
    "text_encoder/model-00003-of-00005.safetensors":
        ("82f0605e51d9394ced4f809f98b0cd7fac38c529", 4884113678),
    "text_encoder/model-00004-of-00005.safetensors":
        ("c0bca33a6e4522a992088a4b44bb94b823647ae7", 4986341908),
    "text_encoder/model-00005-of-00005.safetensors":
        ("967707e760e07ea4481caafa855b8fa7c1c88bd7", 4121215522),
    "tokenizer/tokenizer.json":
        ("1ff9f3e3439a939b971f9919e821bf87e835a503", 32169626),
    "transformer/diffusion_pytorch_model-00001-of-00004.safetensors":
        ("712c8cedee73ea1d1ba096d5da5676ef69ac940a", 9932336016),
    "transformer/diffusion_pytorch_model-00001-of-00008.safetensors":
        ("7a5878137dd42231651e1b1c0e242e20ac83e473", 4990503552),
    "transformer/diffusion_pytorch_model-00002-of-00004.safetensors":
        ("18276eaa8303d3c4d37d81f9a35b0040f0a1988e", 9919463480),
    "transformer/diffusion_pytorch_model-00002-of-00008.safetensors":
        ("a8e4eca42e984d571cabd7b8c3eb6f0a37642282", 4944207280),
    "transformer/diffusion_pytorch_model-00003-of-00004.safetensors":
        ("2fa37b51a32b48068ca5a0fdb93ef7ae161ae289", 9986144288),
    "transformer/diffusion_pytorch_model-00003-of-00008.safetensors":
        ("c76de6c5e421810d85f13835f3e1f376d7befb35", 4994406312),
    "transformer/diffusion_pytorch_model-00004-of-00004.safetensors":
        ("16aef1b4a468648e1084c2feb82c2eedb60f46eb", 8138277304),
    "transformer/diffusion_pytorch_model-00004-of-00008.safetensors":
        ("c4d4f55c8a14d23801dba4bf572fd1ee4f8c5950", 4927612248),
    "transformer/diffusion_pytorch_model-00005-of-00008.safetensors":
        ("6d65f15583ac10fa0d1e6499a8f18512b79d6a07", 4977316000),
    "transformer/diffusion_pytorch_model-00006-of-00008.safetensors":
        ("7a245cc96e1b3a08b8db2112787938ffe88ee500", 4994597480),
    "transformer/diffusion_pytorch_model-00007-of-00008.safetensors":
        ("9cf50b468bb9f372c7809d79f33ae5405ba1163b", 4994098576),
    "transformer/diffusion_pytorch_model-00008-of-00008.safetensors":
        ("46d94accac51661cbbe8fc7719a68c5b9b46d38e", 3162930056),
    "vae/diffusion_pytorch_model.safetensors":
        ("3859144d0c45361fc3aecd5979bd4f1da36f75fd", 1452233194),
    "vocoder/diffusion_pytorch_model.safetensors":
        ("7bdb6167b02903cd0a014b3803bbff3a30ad3637", 258305056),
}
LTX25_COMPONENTS = ["text_encoder", "tokenizer", "connectors", "transformer", "vae", "audio_vae", "vocoder",
                    "duration_head", "scheduler"]
LTX25_DIR = f"{MOUNT}/ltx-2.5-22b-distilled"

KOKORO_RELEASE = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.1"
KOKORO_FILES = {
    "kokoro-v1.0.onnx": "beb0d1848dee9a49da392cc3df26958d46cfa35d321edf434f52949153f0df3a",
    "voices-v1.0.bin": "bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d",
}
KOKORO_DIR = f"{MOUNT}/kokoro-v1.0"
# Catalogue slots (clipcart_core.talking.voices.VOICES, same order) -> Kokoro voices. A "b" voice is British English.
KOKORO_VOICES = {
    "en_us_female": "af_heart",
    "en_us_male": "am_michael",
    "en_us_female_2": "af_bella",
    "en_us_female_3": "af_nicole",
    "en_gb_female": "bf_emma",
    "en_gb_female_2": "bf_isabella",
    "en_us_male_2": "am_adam",
    "en_us_male_3": "am_eric",
    "en_gb_male": "bm_george",
    "en_gb_male_2": "bm_lewis",
    "en_narrator": "bm_fable",
}
SCRIPT_MAX = 2500  # == clipcart_core.talking.api.SCRIPT_MAX

DITTO_GIT = "https://github.com/antgroup/ditto-talkinghead"
DITTO_COMMIT = "c3e47eee2e626500017a0556b470d6d4182f85e8"
DITTO_REPO = "digital-avatar/ditto-talkinghead"
DITTO_REV = "e4a2f60328ee7c32af585ac4b3cce299e4c8e254"
DITTO_FILES = {  # the PyTorch backend only (no TensorRT), sha256 from the HF LFS pointers at DITTO_REV
    "ditto_cfg/v0.4_hubert_cfg_pytorch.pkl": "8e4c9ecb8dbb5aa4d22cb3f9b2c6ceabc62499b04af5fe074826d5b1044c4146",
    "ditto_pytorch/models/appearance_extractor.pth": "5279bb8654293dbdf327030b397f107237dd9212fb11dd75b83dfb635211ceb5",
    "ditto_pytorch/models/decoder.pth": "4780afc7909a9f84e24c01d73b31a555ef651521a1fe3b2429bd04534d992aee",
    "ditto_pytorch/models/lmdm_v0.4_hubert.pth": "40ef5aa80b76e9fc45a0f606cdd507bbeb09d3d078b016ac61fc47e369be8c94",
    "ditto_pytorch/models/motion_extractor.pth": "251e6a94ad667a1d0c69526d292677165110ef7f0cf0f6d199f0e414e8aa0ca5",
    "ditto_pytorch/models/stitch_network.pth": "3652d5a3f95099141a56986aaddec92fadf0a73c87a20fac9a2c07c32b28b611",
    "ditto_pytorch/models/warp_network.pth": "2f61a6f265fe344f14132364859a78bdbbc2068577170693da57fb96d636e282",
    "ditto_pytorch/aux_models/2d106det.onnx": "f001b856447c413801ef5c42091ed0cd516fcd21f2d6b79635b1e733a7109dbf",
    "ditto_pytorch/aux_models/det_10g.onnx": "5838f7fe053675b1c7a08b633df49e7af5495cee0493c7dcf6697200b85b5b91",
    "ditto_pytorch/aux_models/face_landmarker.task": "64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff",
    "ditto_pytorch/aux_models/hubert_streaming_fix_kv.onnx":
        "04cd6c7c388aaf99cdea8d4599cefede9930e60d6051abd5a33c791aeb931697",
    "ditto_pytorch/aux_models/landmark203.onnx": "31d22a5041326c31f19b78886939a634a5aedcaa5ab8b9b951a1167595d147db",
}
DITTO_DIR = f"{MOUNT}/ditto-v0.4"
DITTO_FPS = 25
MAX_TALK_FRAMES = 4500  # 180 s of speech (clipcart_core.realtalk.ditto_modal.MAX_TALK_FRAMES)
MAX_WAV_BYTES = 16 * 2**20

# LatentSync 1.5 (code Apache-2.0, weights openrail++). Code: the last commit before the 1.6 release (2025-06-11),
# so the stage2.yaml config (256 px, whisper tiny) matches the 1.5 UNet. Weights: the HF repo at its pinned
# revision; sha256 from the HF LFS pointers. The VAE is sd-vae-ft-mse (MIT), as in LatentSync's inference script.
# The face models are InsightFace buffalo_l (the same zip and sha256 as clipcart_core.weights; non-commercial
# research licence, see THIRD_PARTY_NOTICES.md), unpacked where LatentSync's own FaceDetector looks for them.
LATENTSYNC_GIT = "https://github.com/bytedance/LatentSync"
LATENTSYNC_COMMIT = "7b380d6adde7aa23cba4a53bb15cd5cfb3c168e7"
LATENTSYNC_REPO = "ByteDance/LatentSync-1.5"
LATENTSYNC_REV = "32a20d29aead0498e3e885e90dbbe8027da1b61b"
LATENTSYNC_FILES = {
    "latentsync_unet.pt": "6440b49a7ccceff56cdc001f5f17605216337f5bbd66fa360139768926e23f51",
    "whisper/tiny.pt": "65147644a518d12f04e32d6f3b26facc3f8dd46e5390956a9424a650c0ce22b9",
}
SD_VAE_REPO = "stabilityai/sd-vae-ft-mse"
SD_VAE_REV = "31f26fdeee1355a5c34592e401dd41e45d25a493"
SD_VAE_FILES = {
    "config.json": "92d3dfb746fca211a2c9e019e285f8597412211728dce3c5bcf4eda0f2d62e7e",
    "diffusion_pytorch_model.safetensors": "a1d993488569e928462932c8c38a0760b874d166399b14414135bd9c42df5815",
}
BUFFALO_L_URL = "https://github.com/deepinsight/insightface/releases/download/model-zoo/buffalo_l.zip"
BUFFALO_L_SHA256 = "80ffe37d8a5940d59a7384c201a2a38d4741f2f3c51eef46ebb28218a7b0ca2f"
LATENTSYNC_DIR = f"{MOUNT}/latentsync-1.5"
LATENTSYNC_CODE = "/opt/latentsync"
LIPSYNC_FPS = 25
LIPSYNC_STEPS = 20
LIPSYNC_GUIDANCE = 1.5  # LatentSync's range 1.0-3.0: higher syncs harder but may jitter
LIPSYNC_MATCH_MIN = 0.3  # cosine to the speaker's embedding to count as the speaker
LIPSYNC_MIN_FACE_PX = 80  # LatentSync's own detector skips faces under 80 px tall
LIPSYNC_PAD = 1.8  # the crop around the speaker's tracked face, as a multiple of its union box
MAX_SYNC_FRAMES = 1500  # 60 s at 25 fps; a script scene is at most about 30 s
MAX_CLIP_BYTES = 50 * 2**20  # == clipcart_core.video.api.MAX_VIDEO_BYTES

# ---------------------------------------------------------------------------------------------- limits
LTX_GPU = "L4"
LTX_TIMEOUT_S = 420
STARTUP_TIMEOUT_S = 300
SCALEDOWN_S = 60  # a few clips in a row reuse the loaded model; then the container stops
LTX_SOFT_S = LTX_TIMEOUT_S - 45
# LTX 13B: a 161-frame segment is estimated at 60-100 s warm on an L40S (not measured); the cold load of ~37 GB from
# the Volume runs in @enter, so its startup timeout is longer. ltx_modal.REMOTE_CAP_13B_S = 600 + 420 + 60.
LTX13_GPU = "L40S"
LTX13_STARTUP_TIMEOUT_S = 600
# LTX-2.5: ~70 GB of bf16 weights (22B transformer ~38 GB, Gemma 4 text encoder ~24 GB). With model CPU offload only
# the running component sits on the GPU (the transformer, ~36 GiB, plus activations), so an H100 (80 GB) has room;
# the container's memory (128 GiB) holds the whole pipeline with room for load-time copies. Not measured: a 161-frame
# 768 px segment is estimated at 40-120 s warm, the cold load at 3-8 minutes. The soft deadline leaves 150 s: after it
# the pipeline still decodes the video and the sound. ltx_modal.REMOTE_CAP_25_S = 900 + 720 + 60.
LTX25_GPU = "H100"
LTX25_TIMEOUT_S = 720
LTX25_SOFT_S = LTX25_TIMEOUT_S - 150
LTX25_STARTUP_TIMEOUT_S = 900
LTX25_MEMORY_MIB = 131072
# Ditto measured 15.6-17.1 s for 5.0-5.5 s clips on a warm L4 (about 3.2x the audio length). 180 s of speech is
# then about 580 s plus the mux; 900 s leaves 1.5x headroom. Kokoro: 2.9-3.1 s for 5 s of audio, so 180 s is
# about 110 s; 300 s leaves headroom for a slow CPU.
DITTO_TIMEOUT_S = 900
KOKORO_TIMEOUT_S = 300
MUX_TIMEOUT_S = 300  # ffmpeg over up to 4500 frames
MAX_IMAGE_BYTES = 8 * 2**20
# LTX at 161 frames (6.4 s at 25 fps, the story-video segment) is about 1.4x the 121-frame clip measured at 18 s
# warm on an L4: well inside LTX_SOFT_S, so the LTX timeouts stay. LatentSync: a 30 s scene is 47 chunks of 16
# frames x 20 steps; 600 s leaves headroom for a cold load and the face pass.
LIPSYNC_TIMEOUT_S = 600
LIPSYNC_SOFT_S = LIPSYNC_TIMEOUT_S - 45
# LtxVideo and LipSync: 3 scenes at once per story video x 2 story videos (worker MEDIA_MAX_CONTAINERS 3, the 3rd
# job gets modal_limit and backs off). Containers start only when called and scale down after SCALEDOWN_S.
PARALLEL_CONTAINERS = 6
OFFLINE_ENV = {"HF_HUB_OFFLINE": "1", "TRANSFORMERS_OFFLINE": "1", "HF_HUB_DISABLE_TELEMETRY": "1"}

app = modal.App(APP_NAME)
# The weights are stored once, in the `main` environment; a deploy to `dev` mounts the same Volume.
weights = modal.Volume.from_name(VOLUME_NAME, environment_name="main", create_if_missing=True)
progress_store = modal.Dict.from_name(PROGRESS_DICT, create_if_missing=True)

ltx_image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg")
    .uv_pip_install(
        "torch==2.15.0", "diffusers==0.43.0", "transformers==5.26.0", "accelerate==1.16.0",
        "safetensors==0.8.0", "huggingface-hub==2.6.0", "sentencepiece==0.2.3", "protobuf==7.36.2",
        "numpy==2.4.6", "pillow==13.0.0",
    )
    .run_commands('python -c "import torch, diffusers, transformers; from diffusers import LTXConditionPipeline"')
)

# LTX-2.5 needs diffusers 0.44 (its LTX2 pipelines) and a transformers with Gemma 4: its own image, so the 0.9.8
# classes keep their tested stack. PyAV: LTX-2.5 re-compresses the start frame as H.264 at CRF 18 (as it was trained;
# diffusers' apply_image_conditioning_crf), which needs av with its bundled libx264; diffusers does not install it.
ltx25_image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg")
    .uv_pip_install(
        "torch==2.16.0", "diffusers==0.44.0", "transformers==5.27.1", "accelerate==1.16.0",
        "safetensors==0.8.0", "huggingface-hub==2.9.0", "numpy==2.4.6", "pillow==13.0.0", "av==19.2.0",
    )
    .run_commands('python -c "import av; av.codec.Codec(\'libx264\', \'w\');'
                  ' from diffusers import LTX2ImageToVideoPipeline;'
                  ' from diffusers.pipelines.ltx2.utils import DISTILLED_SIGMA_VALUES;'
                  ' from transformers import Gemma4UnifiedForConditionalGeneration"')
)

kokoro_image = (
    modal.Image.debian_slim(python_version="3.11")
    .uv_pip_install("kokoro-onnx==0.6.1", "onnxruntime==1.32.0", "numpy==2.4.6", "espeakng-loader==0.2.4",
                    "phonemizer-fork==3.3.2")
    .run_commands('python -c "import kokoro_onnx"')
)


# Ditto's tested stack (torch 2.5.1; distutils + Cython for its blend kernel) on Python 3.11 (Modal 1.7 needs
# 3.11+). CPU onnxruntime runs its ONNX helpers (HuBERT once per clip; face detection once per image).
# "-march=native" is removed from the Cython flags so the kernel built here also runs on another CPU.
ditto_image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg", "git", "build-essential", "libgl1", "libglib2.0-0")
    .uv_pip_install(
        "torch==2.5.1", "numpy==2.0.1", "librosa==0.10.2.post1", "numba==0.60.0", "opencv-python-headless==4.10.0.84",
        "scikit-image==0.25.0", "scipy==1.15.0", "soundfile==0.13.0", "cython==3.0.11", "setuptools==75.1.0",
        "imageio==2.36.1", "imageio-ffmpeg==0.5.1", "filetype==1.2.0", "tqdm==4.67.1", "onnxruntime==1.20.1",
        "mediapipe==0.10.31", "einops==0.8.1", "pillow==11.0.0",
    )
    .run_commands(
        f"git clone --quiet {DITTO_GIT} /opt/ditto && cd /opt/ditto && git checkout --quiet {DITTO_COMMIT}"
        " && rm -rf .git example",
        "sed -i 's/, \"-march=native\"//' /opt/ditto/core/utils/blend/blend.pyxbld",
        "cd /opt/ditto && python -c 'import core.utils.blend; from stream_pipeline_offline import StreamSDK'",
    )
)

# LatentSync's tested stack (its requirements.txt at LATENTSYNC_COMMIT) minus training, Gradio and data-prep
# packages, on Python 3.11. insightface builds from source (Cython), so it goes in after numpy without build
# isolation. The import line at the end fails the image build if anything the inference path needs is missing.
lipsync_image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg", "git", "build-essential", "libgl1", "libglib2.0-0")
    .uv_pip_install(
        "torch==2.5.1", "torchvision==0.20.1", "diffusers==0.32.2", "transformers==4.48.0", "accelerate==0.26.1",
        "huggingface-hub==0.30.2", "einops==0.7.0", "omegaconf==2.3.0", "opencv-python-headless==4.9.0.80",
        "decord==0.6.0", "librosa==0.10.1", "python_speech_features==0.6", "ffmpeg-python==0.2.0",
        "imageio==2.36.1", "imageio-ffmpeg==0.5.1", "numpy==1.26.4", "kornia==0.8.0", "onnxruntime-gpu==1.21.0",
        "DeepCache==0.1.1", "soundfile==0.13.0", "matplotlib==3.9.2", "tqdm==4.67.1", "cython==3.0.11",
        "setuptools==75.1.0", "scikit-image==0.24.0", "pillow==11.0.0",
    )
    # numpy pinned again here: insightface's own unpinned numpy would pull numpy 2.x and break opencv (built for 1.x).
    .pip_install("insightface==0.7.3", "numpy==1.26.4", extra_options="--no-build-isolation")
    .run_commands(
        f"git clone --quiet {LATENTSYNC_GIT} {LATENTSYNC_CODE} && cd {LATENTSYNC_CODE}"
        f" && git checkout --quiet {LATENTSYNC_COMMIT} && rm -rf .git assets checkpoints",
        f"cd {LATENTSYNC_CODE} && python -c 'from latentsync.pipelines.lipsync_pipeline import LipsyncPipeline;"
        " from latentsync.whisper.audio2feature import Audio2Feature; from latentsync.models.unet import"
        " UNet3DConditionModel; from DeepCache import DeepCacheSDHelper; from insightface.app import FaceAnalysis'",
    )
)

# ---------------------------------------------------------------------------------------------- helpers
def _note(token: str | None, stage: str, p: float) -> None:
    if not token:
        return
    try:
        progress_store[token] = {"stage": stage, "p": round(float(p), 3), "t": time.time()}
    except Exception:  # noqa: BLE001 - progress is best effort
        pass


def _tick(token: str | None, stage: str, lo: float, hi: float, expected_s: float, stop: Any,
          every_s: float = 15.0) -> None:
    """Until `stop` is set: a progress note every `every_s` that creeps from lo toward hi (never reaching it), so a
    long blocking call (Ditto on 3 minutes of speech) keeps moving the bar and refreshing the job's heartbeat."""
    t0 = time.monotonic()
    while not stop.wait(every_s):
        t = time.monotonic() - t0
        _note(token, stage, lo + (hi - lo) * t / (t + max(1.0, expected_s)))


def _fail(code: str, reason: str, **extra: Any) -> dict:
    return {"ok": False, "code": code, "reason": reason, **extra}


def _sha256(path: Path) -> str:
    import hashlib

    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(8 * 2**20), b""):
            h.update(chunk)
    return h.hexdigest()


def _lfs_blob_id(sha256: str, size: int) -> str:
    """The git blob id of the LFS pointer for a file with this sha256 and size (what the HF tree lists as its oid)."""
    import hashlib

    ptr = f"version https://git-lfs.github.com/spec/v1\noid sha256:{sha256}\nsize {int(size)}\n".encode()
    return hashlib.sha1(b"blob %d\x00" % len(ptr) + ptr).hexdigest()  # noqa: S324 - git's own id, not security


def _decode_image(data: Any, w: int, h: int) -> Any:
    import io

    from PIL import Image

    if not isinstance(data, (bytes, bytearray)) or not 0 < len(data) <= MAX_IMAGE_BYTES:
        raise ValueError("image_bytes")
    im = Image.open(io.BytesIO(bytes(data)))
    if im.width * im.height > 4096 * 4096:
        raise ValueError("image_too_large")
    im = im.convert("RGB")
    if im.size != (w, h):
        im = im.resize((w, h), Image.Resampling.LANCZOS)
    return im


def encode_mp4(frames: Any, fps: int, out: Path, crf: int = 20) -> None:
    """uint8 frames (N, H, W, 3) -> H.264 yuv420p faststart mp4 with no audio (the worker re-checks all of it)."""
    import subprocess

    n, h, w, _ = frames.shape
    argv = ["ffmpeg", "-hide_banner", "-nostdin", "-loglevel", "error", "-y",
            "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{w}x{h}", "-r", str(fps), "-i", "-",
            "-frames:v", str(n), "-c:v", "libx264", "-preset", "veryfast", "-crf", str(crf),
            "-profile:v", "high", "-level:v", "4.0", "-pix_fmt", "yuv420p", "-g", str(2 * fps),
            "-movflags", "+faststart", "-an", "-map_metadata", "-1", str(out)]
    r = subprocess.run(argv, input=frames.tobytes(), capture_output=True, timeout=120, check=False)
    if r.returncode != 0 or not out.is_file():
        raise RuntimeError("ffmpeg_failed: " + r.stderr.decode("utf-8", "replace")[-400:])


# ---------------------------------------------------------------------------------------------- LTX setup
@app.function(image=ltx_image, cpu=4, memory=40960, timeout=3600, max_containers=1, retries=0,
              volumes={MOUNT: weights})
def fetch_ltx(force: bool = False) -> dict:
    """Download the pinned LTX files, check the sha256, convert to a bf16 diffusers folder on the Volume."""
    import json
    import shutil

    import torch
    from diffusers import (
        AutoencoderKLLTXVideo,
        FlowMatchEulerDiscreteScheduler,
        LTXConditionPipeline,
        LTXVideoTransformer3DModel,
    )
    from huggingface_hub import hf_hub_download, snapshot_download
    from transformers import T5EncoderModel, T5TokenizerFast

    out = Path(LTX_DIR)
    if (out / "READY.json").is_file() and not force:
        return {"status": "already_ready", **json.loads((out / "READY.json").read_text())}
    t0 = time.time()
    cache = Path("/tmp/hf")
    ckpt = Path(hf_hub_download(LTX_REPO, LTX_FILE, revision=LTX_REV, cache_dir=cache))
    sha = _sha256(ckpt)
    if sha != LTX_SHA256:
        return {"status": "sha_mismatch", "got": sha}
    cfg_dir = Path(snapshot_download(LTX_CONFIG_REPO, revision=LTX_CONFIG_REV, cache_dir=cache,
                                     allow_patterns=["transformer/config.json", "vae/config.json"]))
    sched_dir = Path(snapshot_download(LTX_SCHED_REPO, revision=LTX_SCHED_REV, cache_dir=cache,
                                       allow_patterns=["scheduler/*"]))
    te_dir = Path(snapshot_download(LTX_REPO, revision=LTX_REV, cache_dir=cache,
                                    allow_patterns=["text_encoder/*", "tokenizer/*"]))
    t_dl = time.time()
    bf16 = torch.bfloat16
    transformer = LTXVideoTransformer3DModel.from_single_file(str(ckpt), config=str(cfg_dir), subfolder="transformer",
                                                              torch_dtype=bf16)
    vae = AutoencoderKLLTXVideo.from_single_file(str(ckpt), config=str(cfg_dir), subfolder="vae", torch_dtype=bf16)
    scheduler = FlowMatchEulerDiscreteScheduler.from_pretrained(str(sched_dir), subfolder="scheduler")
    text_encoder = T5EncoderModel.from_pretrained(str(te_dir), subfolder="text_encoder", torch_dtype=bf16)
    tokenizer = T5TokenizerFast.from_pretrained(str(te_dir), subfolder="tokenizer")
    pipe = LTXConditionPipeline(scheduler=scheduler, vae=vae, text_encoder=text_encoder, tokenizer=tokenizer,
                                transformer=transformer)
    tmp_out = Path(MOUNT) / ".ltx-tmp"
    shutil.rmtree(tmp_out, ignore_errors=True)
    pipe.save_pretrained(str(tmp_out), safe_serialization=True)
    shutil.rmtree(out, ignore_errors=True)
    tmp_out.rename(out)
    manifest = {
        "source": {"repo": LTX_REPO, "revision": LTX_REV, "file": LTX_FILE, "sha256": LTX_SHA256},
        "config": {"repo": LTX_CONFIG_REPO, "revision": LTX_CONFIG_REV},
        "scheduler": {"repo": LTX_SCHED_REPO, "revision": LTX_SCHED_REV},
        "dtype": "bfloat16",
        "bytes": sum(p.stat().st_size for p in out.rglob("*") if p.is_file()),
        "download_s": round(t_dl - t0, 1),
        "total_s": round(time.time() - t0, 1),
    }
    (out / "READY.json").write_text(json.dumps(manifest, indent=1))
    weights.commit()
    return {"status": "ready", **manifest}


@app.function(image=ltx_image, cpu=4, memory=73728, timeout=3600, max_containers=1, retries=0,
              volumes={MOUNT: weights})
def fetch_ltx13(force: bool = False) -> dict:
    """Download the pinned LTX 13B diffusers folder (~48 GB), check every weight's sha256, save it as bf16 on the
    Volume (~38 GB)."""
    import json
    import shutil

    import torch
    from diffusers import LTXConditionPipeline
    from huggingface_hub import snapshot_download

    out = Path(LTX13_DIR)
    if (out / "READY.json").is_file() and not force:
        return {"status": "already_ready", **json.loads((out / "READY.json").read_text())}
    t0 = time.time()
    src = Path(snapshot_download(LTX_SCHED_REPO, revision=LTX_SCHED_REV, cache_dir=Path("/tmp/hf"),
                                 allow_patterns=LTX13_PATTERNS))
    for name, sha in LTX13_FILES.items():
        got = _sha256(src / name)
        if got != sha:
            return {"status": "sha_mismatch", "file": name, "got": got}
    t_dl = time.time()
    pipe = LTXConditionPipeline.from_pretrained(str(src), torch_dtype=torch.bfloat16)
    tmp_out = Path(MOUNT) / ".ltx13-tmp"
    shutil.rmtree(tmp_out, ignore_errors=True)
    pipe.save_pretrained(str(tmp_out), safe_serialization=True)
    del pipe
    shutil.rmtree(out, ignore_errors=True)
    tmp_out.rename(out)
    manifest = {
        "source": {"repo": LTX_SCHED_REPO, "revision": LTX_SCHED_REV, "files": len(LTX13_FILES)},
        "dtype": "bfloat16",
        "bytes": sum(p.stat().st_size for p in out.rglob("*") if p.is_file()),
        "download_s": round(t_dl - t0, 1),
        "total_s": round(time.time() - t0, 1),
    }
    (out / "READY.json").write_text(json.dumps(manifest, indent=1))
    weights.commit()
    return {"status": "ready", **manifest}


@app.function(image=ltx25_image, cpu=4, memory=LTX25_MEMORY_MIB, timeout=3600, max_containers=1, retries=0,
              volumes={MOUNT: weights})
def fetch_ltx25(hf_token: str, force: bool = False) -> dict:
    """Download the pinned LTX-2.5 diffusers folder (~70 GB) straight onto the Volume, check every weight against
    LTX25_FILES, then load the pipeline once on the CPU so a missing part fails here, not on a paid GPU.
    `hf_token`: a Hugging Face read token whose account accepted the LTX-2.x Community License; used for this
    download only (never written anywhere)."""
    import json
    import shutil

    import torch
    from diffusers import LTX2ImageToVideoPipeline
    from huggingface_hub import snapshot_download

    out = Path(LTX25_DIR)
    if (out / "READY.json").is_file() and not force:
        return {"status": "already_ready", **json.loads((out / "READY.json").read_text())}
    if not isinstance(hf_token, str) or not hf_token.strip():
        return {"status": "token_missing"}
    t0 = time.time()
    tmp = Path(MOUNT) / ".ltx25-tmp"
    shutil.rmtree(tmp, ignore_errors=True)
    kw = {"repo_id": LTX25_REPO, "revision": LTX25_REV, "local_dir": str(tmp), "token": hf_token.strip()}
    try:
        # 1. the small files: model_index, configs, shard indexes, scheduler, tokenizer
        snapshot_download(allow_patterns=["model_index.json", "scheduler/*", "tokenizer/*"]
                          + [f"{c}/*.json" for c in LTX25_COMPONENTS], **kw)
    except Exception as exc:  # noqa: BLE001 - a 401/403 here means the token or the licence step is missing
        return {"status": "download_failed", "reason": f"{type(exc).__name__}: {str(exc)[:300]}"}
    # 2. the weights each component's index names (or its single file), and nothing else
    want: list[str] = []
    for comp in LTX25_COMPONENTS:
        folder = tmp / comp
        idx = sorted(folder.glob("*.safetensors.index.json"))
        if idx:
            want += sorted({f"{comp}/{n}" for n in json.loads(idx[0].read_text())["weight_map"].values()})
        else:
            want += [k for k in LTX25_FILES if k.startswith(comp + "/") and k.count("-of-") == 0
                     and k.endswith(".safetensors")]
    want += [k for k in LTX25_FILES if k.startswith("tokenizer/")]
    unknown = [k for k in want if k not in LTX25_FILES]
    if unknown:
        return {"status": "unpinned_file", "files": unknown}
    try:
        snapshot_download(allow_patterns=want, **kw)
    except Exception as exc:  # noqa: BLE001
        return {"status": "download_failed", "reason": f"{type(exc).__name__}: {str(exc)[:300]}"}
    for name in want:
        blob, size = LTX25_FILES[name]
        f = tmp / name
        if not f.is_file() or f.stat().st_size != size or _lfs_blob_id(_sha256(f), size) != blob:
            return {"status": "sha_mismatch", "file": name}
    shutil.rmtree(tmp / ".cache", ignore_errors=True)
    t_dl = time.time()
    try:
        pipe = LTX2ImageToVideoPipeline.from_pretrained(str(tmp), dtype=torch.bfloat16, processor=None,
                                                        prompt_enhancer=None)
        del pipe
    except Exception as exc:  # noqa: BLE001
        return {"status": "load_failed", "reason": f"{type(exc).__name__}: {str(exc)[:300]}"}
    shutil.rmtree(out, ignore_errors=True)
    tmp.rename(out)
    manifest = {
        "source": {"repo": LTX25_REPO, "revision": LTX25_REV, "files": len(want)},
        "dtype": "bfloat16",
        "bytes": sum(p.stat().st_size for p in out.rglob("*") if p.is_file()),
        "download_s": round(t_dl - t0, 1),
        "total_s": round(time.time() - t0, 1),
    }
    (out / "READY.json").write_text(json.dumps(manifest, indent=1))
    weights.commit()
    return {"status": "ready", **manifest}


@app.local_entrypoint()
def ltx25(force: bool = False) -> None:
    """`modal run --env main ai_worker/real_models/rm_app.py::ltx25`: fetch_ltx25 with the read token in HF_TOKEN of
    your own shell (so the token is never typed on the command line); prints the result, never the token."""
    token = os.environ.get("HF_TOKEN", "").strip()
    if not token:
        raise SystemExit("set HF_TOKEN to a Hugging Face read token first (its account must accept the LTX-2.5 licence)")
    print(fetch_ltx25.remote(token, force))


# ---------------------------------------------------------------------------------------------- LTX runtime
def _ltx_load(obj: Any, folder: str) -> None:
    """@enter of both LTX classes: the bf16 pipeline from `folder` onto the GPU. Never raises: a failure is kept and
    returned by every call."""
    t0 = time.perf_counter()
    obj.pipe = None
    obj.load_error = None
    obj.cold = True
    try:
        if not (Path(folder) / "READY.json").is_file():
            obj.load_error = "weights_missing"
            return
        import torch
        from diffusers import LTXConditionPipeline

        pipe = LTXConditionPipeline.from_pretrained(folder, torch_dtype=torch.bfloat16)
        pipe.to("cuda")
        pipe.vae.enable_tiling()
        pipe.set_progress_bar_config(disable=True)
        obj.pipe = pipe
    except Exception as exc:  # noqa: BLE001
        obj.load_error = f"load_failed:{type(exc).__name__}"
    finally:
        obj.load_ms = int((time.perf_counter() - t0) * 1000)


def _ltx_generate(self: Any, gpu: str, image_png: bytes, end_image_png: bytes | None, prompt: str, width: int,
                  height: int, num_frames: int, fps: int, seed: int, progress_token: str | None) -> dict:
    """generate() of both LTX classes (the 2B and the 13B take the same settings); `self` is the class instance."""
    t0 = time.perf_counter()
    cold, self.cold = self.cold, False
    timings: dict[str, Any] = {"load_ms": self.load_ms if cold else 0, "cold": cold}
    if self.load_error is not None:
        return _fail("ENGINE_UNAVAILABLE", self.load_error, timings=timings)
    try:
        w, h, n, f, s = int(width), int(height), int(num_frames), int(fps), int(seed)
        if not (256 <= w <= 1280 and 256 <= h <= 1280 and w % 32 == 0 and h % 32 == 0):
            return _fail("VALIDATION_FAILED", "bad_size")
        if not (9 <= n <= 257 and n % 8 == 1 and 1 <= f <= 60):
            return _fail("VALIDATION_FAILED", "bad_frames")
        first = _decode_image(image_png, w, h)
        last = _decode_image(end_image_png, w, h) if end_image_png is not None else None
    except Exception:  # noqa: BLE001
        return _fail("VALIDATION_FAILED", "bad_input")
    import tempfile

    import numpy as np
    import torch
    from diffusers.pipelines.ltx.pipeline_ltx_condition import LTXVideoCondition

    steps = len(LTX_TIMESTEPS)
    deadline = time.monotonic() + LTX_SOFT_S - (time.perf_counter() - t0)
    timed_out = {"v": False}

    def on_step(pipe: Any, i: int, t: Any, kw: dict) -> dict:
        _note(progress_token, "rendering", 0.85 * (i + 1) / steps)
        if time.monotonic() > deadline:
            timed_out["v"] = True
            pipe._interrupt = True
        return kw

    conditions = [LTXVideoCondition(image=first, frame_index=0)]
    if last is not None:
        conditions.append(LTXVideoCondition(image=last, frame_index=n - 1))
    _note(progress_token, "rendering", 0.0)
    try:
        t_inf = time.perf_counter()
        out = self.pipe(
            conditions=conditions,
            prompt=str(prompt)[:1200],
            negative_prompt="worst quality, inconsistent motion, blurry, jittery, distorted",
            width=w, height=h, num_frames=n, frame_rate=f,
            timesteps=LTX_TIMESTEPS,
            guidance_scale=1.0, guidance_rescale=0.7,
            decode_timestep=0.05, decode_noise_scale=0.025, image_cond_noise_scale=0.0,
            generator=torch.Generator(device="cuda").manual_seed(s),
            output_type="np",
            callback_on_step_end=on_step,
        )
        timings["infer_ms"] = int((time.perf_counter() - t_inf) * 1000)
        if timed_out["v"]:
            return _fail("TIMEOUT", "remote_soft_deadline", timings=timings)
        frames = np.asarray(out.frames[0])
        if frames.dtype != np.uint8:
            frames = (np.clip(frames, 0.0, 1.0) * 255.0 + 0.5).astype(np.uint8)
        timings["peak_vram_mb"] = int(torch.cuda.max_memory_allocated() / 2**20)
    except torch.cuda.OutOfMemoryError:
        torch.cuda.empty_cache()
        return _fail("GPU_OUT_OF_MEMORY", "cuda_oom", timings=timings)
    except Exception as exc:  # noqa: BLE001
        return _fail("INTERNAL", f"infer_failed:{type(exc).__name__}", timings=timings)
    _note(progress_token, "rendering", 0.95)
    try:
        t_enc = time.perf_counter()
        with tempfile.TemporaryDirectory() as td:
            mp4_path = Path(td) / "out.mp4"
            encode_mp4(frames, f, mp4_path)
            mp4 = mp4_path.read_bytes()
        timings["encode_ms"] = int((time.perf_counter() - t_enc) * 1000)
    except Exception as exc:  # noqa: BLE001
        return _fail("INTERNAL", f"encode_failed:{type(exc).__name__}", timings=timings)
    timings["method_ms"] = int((time.perf_counter() - t0) * 1000)
    _note(progress_token, "rendering", 1.0)
    return {"ok": True, "mp4": mp4, "frames": int(frames.shape[0]), "width": w, "height": h, "fps": f,
            "gpu": gpu, "timings": timings}


@app.cls(image=ltx_image, gpu=LTX_GPU, cpu=4, memory=32768, timeout=LTX_TIMEOUT_S, startup_timeout=STARTUP_TIMEOUT_S,
         scaledown_window=SCALEDOWN_S, max_containers=PARALLEL_CONTAINERS, retries=0, volumes={MOUNT: weights},
         env=OFFLINE_ENV)
class LtxVideo:
    @modal.enter()
    def load(self) -> None:
        _ltx_load(self, LTX_DIR)

    @modal.method()
    def generate(self, image_png: bytes, end_image_png: bytes | None, prompt: str, width: int, height: int,
                 num_frames: int, fps: int, seed: int, progress_token: str | None = None) -> dict:
        return _ltx_generate(self, LTX_GPU, image_png, end_image_png, prompt, width, height, num_frames, fps, seed,
                             progress_token)


# LTX 13B: the same calls on an L40S. Its memory (64 GiB) holds the bf16 pipeline while it loads.
@app.cls(image=ltx_image, gpu=LTX13_GPU, cpu=4, memory=65536, timeout=LTX_TIMEOUT_S,
         startup_timeout=LTX13_STARTUP_TIMEOUT_S, scaledown_window=SCALEDOWN_S, max_containers=PARALLEL_CONTAINERS,
         retries=0, volumes={MOUNT: weights}, env=OFFLINE_ENV)
class LtxVideo13B:
    @modal.enter()
    def load(self) -> None:
        _ltx_load(self, LTX13_DIR)

    @modal.method()
    def generate(self, image_png: bytes, end_image_png: bytes | None, prompt: str, width: int, height: int,
                 num_frames: int, fps: int, seed: int, progress_token: str | None = None) -> dict:
        return _ltx_generate(self, LTX13_GPU, image_png, end_image_png, prompt, width, height, num_frames, fps, seed,
                             progress_token)


# LTX-2.5: its own pipeline (diffusers LTX2ImageToVideoPipeline), one stage at the planned size with the distilled
# 8-step schedule and no guidance, as in the model card's distilled example. It makes sound too; the sound is dropped
# (a story video's speech is ours, lip-synced afterwards). Start frame only: the engine declares end_frame=False, so
# the story job never sends an end image (one sent anyway is refused).
def _ltx25_load(obj: Any) -> None:
    t0 = time.perf_counter()
    obj.pipe = None
    obj.load_error = None
    obj.cold = True
    try:
        if not (Path(LTX25_DIR) / "READY.json").is_file():
            obj.load_error = "weights_missing"
            return
        import torch
        from diffusers import LTX2ImageToVideoPipeline

        pipe = LTX2ImageToVideoPipeline.from_pretrained(LTX25_DIR, dtype=torch.bfloat16, processor=None,
                                                        prompt_enhancer=None)
        pipe.enable_model_cpu_offload()
        pipe.vae.enable_tiling()
        pipe.set_progress_bar_config(disable=True)
        obj.pipe = pipe
    except Exception as exc:  # noqa: BLE001
        obj.load_error = f"load_failed:{type(exc).__name__}"
    finally:
        obj.load_ms = int((time.perf_counter() - t0) * 1000)


def _ltx25_generate(self: Any, image_png: bytes, end_image_png: bytes | None, prompt: str, width: int, height: int,
                    num_frames: int, fps: int, seed: int, progress_token: str | None) -> dict:
    t0 = time.perf_counter()
    cold, self.cold = self.cold, False
    timings: dict[str, Any] = {"load_ms": self.load_ms if cold else 0, "cold": cold}
    if self.load_error is not None:
        return _fail("ENGINE_UNAVAILABLE", self.load_error, timings=timings)
    if end_image_png is not None:
        return _fail("VALIDATION_FAILED", "end_frame_unsupported")
    try:
        w, h, n, f, s = int(width), int(height), int(num_frames), int(fps), int(seed)
        if not (256 <= w <= 1280 and 256 <= h <= 1280 and w % 32 == 0 and h % 32 == 0):
            return _fail("VALIDATION_FAILED", "bad_size")
        if not (9 <= n <= 257 and n % 8 == 1 and 1 <= f <= 60):
            return _fail("VALIDATION_FAILED", "bad_frames")
        first = _decode_image(image_png, w, h)
    except Exception:  # noqa: BLE001
        return _fail("VALIDATION_FAILED", "bad_input")
    import tempfile

    import numpy as np
    import torch
    from diffusers.pipelines.ltx2.utils import DISTILLED_SIGMA_VALUES

    steps = len(DISTILLED_SIGMA_VALUES)
    deadline = time.monotonic() + LTX25_SOFT_S - (time.perf_counter() - t0)
    timed_out = {"v": False}

    def on_step(pipe: Any, i: int, t: Any, kw: dict) -> dict:
        _note(progress_token, "rendering", 0.85 * (i + 1) / steps)
        if time.monotonic() > deadline:
            timed_out["v"] = True
            pipe._interrupt = True
        return kw

    _note(progress_token, "rendering", 0.0)
    try:
        t_inf = time.perf_counter()
        video, _audio = self.pipe(
            image=first,
            prompt=str(prompt)[:1200],
            width=w, height=h, num_frames=n, frame_rate=float(f),
            sigmas=list(DISTILLED_SIGMA_VALUES),
            guidance_scale=1.0, stg_scale=0.0, modality_scale=1.0, guidance_rescale=0.0,
            audio_guidance_scale=1.0, audio_stg_scale=0.0, audio_modality_scale=1.0, audio_guidance_rescale=0.0,
            generator=torch.Generator(device="cpu").manual_seed(s),
            output_type="np", return_dict=False,
            callback_on_step_end=on_step,
        )
        timings["infer_ms"] = int((time.perf_counter() - t_inf) * 1000)
        if timed_out["v"]:
            return _fail("TIMEOUT", "remote_soft_deadline", timings=timings)
        frames = np.asarray(video[0])
        if frames.dtype != np.uint8:
            frames = (np.clip(frames, 0.0, 1.0) * 255.0 + 0.5).astype(np.uint8)
        timings["peak_vram_mb"] = int(torch.cuda.max_memory_allocated() / 2**20)
    except torch.cuda.OutOfMemoryError:
        torch.cuda.empty_cache()
        return _fail("GPU_OUT_OF_MEMORY", "cuda_oom", timings=timings)
    except Exception as exc:  # noqa: BLE001
        return _fail("INTERNAL", f"infer_failed:{type(exc).__name__}", timings=timings)
    if frames.ndim != 4 or frames.shape[1:3] != (h, w):
        return _fail("INTERNAL", "bad_frames_shape", timings=timings)
    _note(progress_token, "rendering", 0.95)
    try:
        t_enc = time.perf_counter()
        with tempfile.TemporaryDirectory() as td:
            mp4_path = Path(td) / "out.mp4"
            encode_mp4(frames, f, mp4_path)
            mp4 = mp4_path.read_bytes()
        timings["encode_ms"] = int((time.perf_counter() - t_enc) * 1000)
    except Exception as exc:  # noqa: BLE001
        return _fail("INTERNAL", f"encode_failed:{type(exc).__name__}", timings=timings)
    timings["method_ms"] = int((time.perf_counter() - t0) * 1000)
    _note(progress_token, "rendering", 1.0)
    return {"ok": True, "mp4": mp4, "frames": int(frames.shape[0]), "width": w, "height": h, "fps": f,
            "gpu": LTX25_GPU, "timings": timings}


@app.cls(image=ltx25_image, gpu=LTX25_GPU, cpu=4, memory=LTX25_MEMORY_MIB, timeout=LTX25_TIMEOUT_S,
         startup_timeout=LTX25_STARTUP_TIMEOUT_S, scaledown_window=SCALEDOWN_S, max_containers=PARALLEL_CONTAINERS,
         retries=0, volumes={MOUNT: weights}, env=OFFLINE_ENV)
class LtxVideo25:
    @modal.enter()
    def load(self) -> None:
        _ltx25_load(self)

    @modal.method()
    def generate(self, image_png: bytes, end_image_png: bytes | None, prompt: str, width: int, height: int,
                 num_frames: int, fps: int, seed: int, progress_token: str | None = None) -> dict:
        return _ltx25_generate(self, image_png, end_image_png, prompt, width, height, num_frames, fps, seed,
                               progress_token)


# ---------------------------------------------------------------------------------------------- Kokoro
@app.function(image=kokoro_image, cpu=1, memory=1024, timeout=900, max_containers=1, retries=0,
              volumes={MOUNT: weights})
def fetch_kokoro(force: bool = False) -> dict:
    import json
    import urllib.request

    out = Path(KOKORO_DIR)
    if (out / "READY.json").is_file() and not force:
        return {"status": "already_ready"}
    out.mkdir(parents=True, exist_ok=True)
    got = {}
    for name, sha in KOKORO_FILES.items():
        dest = out / name
        part = out / (name + ".part")
        with urllib.request.urlopen(f"{KOKORO_RELEASE}/{name}", timeout=300) as r, open(part, "wb") as f:
            while chunk := r.read(4 * 2**20):
                f.write(chunk)
        digest = _sha256(part)
        if digest != sha:
            part.unlink(missing_ok=True)
            return {"status": "sha_mismatch", "file": name, "got": digest}
        part.replace(dest)
        got[name] = {"sha256": digest, "bytes": dest.stat().st_size}
    (out / "READY.json").write_text(json.dumps({"release": KOKORO_RELEASE, "files": got}, indent=1))
    weights.commit()
    return {"status": "ready", "files": got}


@app.cls(image=kokoro_image, cpu=2, memory=2048, timeout=KOKORO_TIMEOUT_S, startup_timeout=120,
         scaledown_window=30, max_containers=1, retries=0, volumes={MOUNT: weights})
class KokoroTts:
    @modal.enter()
    def load(self) -> None:
        t0 = time.perf_counter()
        self.tts: Any = None
        self.load_error: str | None = None
        self.cold = True
        try:
            if not (Path(KOKORO_DIR) / "READY.json").is_file():
                self.load_error = "weights_missing"
                return
            from kokoro_onnx import Kokoro

            self.tts = Kokoro(f"{KOKORO_DIR}/kokoro-v1.0.onnx", f"{KOKORO_DIR}/voices-v1.0.bin")
        except Exception as exc:  # noqa: BLE001
            self.load_error = f"load_failed:{type(exc).__name__}"
        finally:
            self.load_ms = int((time.perf_counter() - t0) * 1000)

    @modal.method()
    def speak(self, text: str, voice: str, rate: float = 1.0, progress_token: str | None = None) -> dict:
        import io
        import wave

        import numpy as np

        t0 = time.perf_counter()
        cold, self.cold = self.cold, False
        timings: dict[str, Any] = {"load_ms": self.load_ms if cold else 0, "cold": cold}
        if self.load_error is not None:
            return _fail("ENGINE_UNAVAILABLE", self.load_error, timings=timings)
        native = KOKORO_VOICES.get(str(voice))
        if native is None:
            return _fail("VOICE_UNAVAILABLE", "unknown_voice")
        text = str(text or "")
        if not text.strip():
            return _fail("NO_SPEECH", "empty_script")
        if len(text) > SCRIPT_MAX:
            return _fail("SCRIPT_TOO_LONG", "script_too_long")
        speed = min(2.0, max(0.5, float(rate)))
        _note(progress_token, "speaking", 0.0)
        try:
            lang = "en-gb" if native.startswith("b") else "en-us"
            samples, sr = self.tts.create(text, voice=native, speed=speed, lang=lang)
        except Exception as exc:  # noqa: BLE001
            return _fail("INTERNAL", f"tts_failed:{type(exc).__name__}", timings=timings)
        pcm = (np.clip(np.asarray(samples, dtype=np.float32), -1.0, 1.0) * 32767.0).astype("<i2")
        buf = io.BytesIO()
        with wave.open(buf, "wb") as wf:
            wf.setnchannels(1)
            wf.setsampwidth(2)
            wf.setframerate(int(sr))
            wf.writeframes(pcm.tobytes())
        timings["method_ms"] = int((time.perf_counter() - t0) * 1000)
        _note(progress_token, "speaking", 1.0)
        return {"ok": True, "wav": buf.getvalue(), "sample_rate": int(sr), "samples": int(pcm.shape[0]),
                "voice": native, "timings": timings}


# ---------------------------------------------------------------------------------------------- Ditto
@app.function(image=ltx_image, cpu=2, memory=4096, timeout=1800, max_containers=1, retries=0,
              volumes={MOUNT: weights})
def fetch_ditto(force: bool = False) -> dict:
    """The PyTorch-backend files only, pinned revision, each checked by sha256."""
    import json
    import shutil

    from huggingface_hub import hf_hub_download

    out = Path(DITTO_DIR)
    if (out / "READY.json").is_file() and not force:
        return {"status": "already_ready"}
    t0 = time.time()
    got = {}
    for rel, sha in DITTO_FILES.items():
        src = Path(hf_hub_download(DITTO_REPO, rel, revision=DITTO_REV, cache_dir="/tmp/hf"))
        digest = _sha256(src)
        if digest != sha:
            return {"status": "sha_mismatch", "file": rel, "got": digest}
        dest = out / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src, dest)
        got[rel] = dest.stat().st_size
    (out / "READY.json").write_text(json.dumps({"repo": DITTO_REPO, "revision": DITTO_REV, "code": DITTO_COMMIT,
                                                "files": got, "total_s": round(time.time() - t0, 1)}, indent=1))
    weights.commit()
    return {"status": "ready", "bytes": sum(got.values())}


@app.cls(image=ditto_image, gpu=LTX_GPU, cpu=4, memory=16384, timeout=DITTO_TIMEOUT_S,
         startup_timeout=STARTUP_TIMEOUT_S, scaledown_window=SCALEDOWN_S, max_containers=1, retries=0,
         volumes={MOUNT: weights})
class DittoTalker:
    @modal.enter()
    def load(self) -> None:
        t0 = time.perf_counter()
        self.sdk: Any = None
        self.load_error: str | None = None
        self.cold = True
        try:
            self._new_sdk()
        except Exception as exc:  # noqa: BLE001
            self.load_error = f"load_failed:{type(exc).__name__}"
        finally:
            self.load_ms = int((time.perf_counter() - t0) * 1000)

    def _new_sdk(self) -> None:
        import sys

        if not (Path(DITTO_DIR) / "READY.json").is_file():
            self.load_error = "weights_missing"
            return
        if "/opt/ditto" not in sys.path:
            sys.path.insert(0, "/opt/ditto")
        os.chdir("/opt/ditto")
        from stream_pipeline_offline import StreamSDK

        self.sdk = StreamSDK(f"{DITTO_DIR}/ditto_cfg/v0.4_hubert_cfg_pytorch.pkl", f"{DITTO_DIR}/ditto_pytorch")

    @modal.method()
    def animate(self, image_png: bytes, wav: bytes, width: int, height: int, seed: int = 0,
                progress_token: str | None = None) -> dict:
        import math
        import subprocess
        import tempfile
        import threading

        t0 = time.perf_counter()
        cold, self.cold = self.cold, False
        timings: dict[str, Any] = {"load_ms": self.load_ms if cold else 0, "cold": cold}
        if self.load_error is not None or self.sdk is None:
            return _fail("ENGINE_UNAVAILABLE", self.load_error or "not_loaded", timings=timings)
        try:
            w, h = int(width), int(height)
            if not (256 <= w <= 1280 and 256 <= h <= 1280 and w % 2 == 0 and h % 2 == 0):
                return _fail("VALIDATION_FAILED", "bad_size")
            if not isinstance(wav, (bytes, bytearray)) or not 44 < len(wav) <= MAX_WAV_BYTES:
                return _fail("VALIDATION_FAILED", "bad_wav")
            img = _decode_image(image_png, w, h)
        except Exception:  # noqa: BLE001
            return _fail("VALIDATION_FAILED", "bad_input")
        import librosa
        import numpy as np
        import torch

        torch.manual_seed(int(seed))
        np.random.seed(int(seed) % (2**32))
        with tempfile.TemporaryDirectory() as td:
            tdp = Path(td)
            src, wav_path, raw, out = tdp / "src.png", tdp / "speech.wav", tdp / "raw.mp4", tdp / "out.mp4"
            img.save(src)
            wav_path.write_bytes(bytes(wav))
            _note(progress_token, "rendering", 0.05)
            try:
                audio, _ = librosa.core.load(str(wav_path), sr=16000)
            except Exception:  # noqa: BLE001
                return _fail("VALIDATION_FAILED", "bad_wav", timings=timings)
            frames = math.ceil(len(audio) / 16000 * DITTO_FPS)
            if not 2 <= frames <= MAX_TALK_FRAMES:
                return _fail("SCRIPT_TOO_LONG" if frames > MAX_TALK_FRAMES else "NO_SPEECH", "bad_audio_length")
            try:
                self.sdk.setup(str(src), str(raw))
            except Exception as exc:  # noqa: BLE001 - registration = face detection + landmarks on the source
                self._reset()
                return _fail("NO_FACE", f"setup_failed:{type(exc).__name__}", timings=timings)
            try:
                t_inf = time.perf_counter()
                self.sdk.setup_Nd(N_d=frames, fade_in=-1, fade_out=-1, ctrl_info={})
                feat = self.sdk.wav2feat.wav2feat(audio)
                self.sdk.audio2motion_queue.put(feat)
                _note(progress_token, "rendering", 0.2)
                done = threading.Event()
                ticker = threading.Thread(target=_tick, daemon=True,
                                          args=(progress_token, "rendering", 0.2, 0.89, frames / 8, done))
                ticker.start()
                try:
                    self.sdk.close()  # blocks until every frame is written (about 8 frames/s on an L4)
                finally:
                    done.set()
                timings["infer_ms"] = int((time.perf_counter() - t_inf) * 1000)
                timings["peak_vram_mb"] = int(torch.cuda.max_memory_allocated() / 2**20)
            except torch.cuda.OutOfMemoryError:
                self._reset()
                return _fail("GPU_OUT_OF_MEMORY", "cuda_oom", timings=timings)
            except Exception as exc:  # noqa: BLE001
                self._reset()
                return _fail("INTERNAL", f"ditto_failed:{type(exc).__name__}", timings=timings)
            _note(progress_token, "rendering", 0.9)
            raw_path = Path(self.sdk.tmp_output_path)
            dur = f"{frames / DITTO_FPS:.3f}"
            argv = ["ffmpeg", "-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-i", str(raw_path),
                    "-i", str(wav_path), "-map", "0:v:0", "-map", "1:a:0",
                    "-vf", f"scale={w}:{h}:flags=lanczos,setsar=1,format=yuv420p", "-r", str(DITTO_FPS),
                    "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-profile:v", "high", "-level:v", "4.0",
                    "-maxrate", "1800k", "-bufsize", "3600k",  # 180 s stays well under MAX_VIDEO_BYTES (50 MiB)
                    "-pix_fmt", "yuv420p", "-g", str(2 * DITTO_FPS),
                    "-af", f"aresample=48000,aformat=channel_layouts=mono,apad=whole_dur={dur}",
                    "-c:a", "aac", "-b:a", "96k", "-ar", "48000", "-ac", "1", "-t", dur,
                    "-movflags", "+faststart", "-map_metadata", "-1", str(out)]
            t_enc = time.perf_counter()
            r = subprocess.run(argv, capture_output=True, timeout=MUX_TIMEOUT_S, check=False)
            raw_path.unlink(missing_ok=True)
            if r.returncode != 0 or not out.is_file():
                return _fail("INTERNAL", "mux_failed", timings=timings)
            timings["encode_ms"] = int((time.perf_counter() - t_enc) * 1000)
            mp4 = out.read_bytes()
        timings["method_ms"] = int((time.perf_counter() - t0) * 1000)
        _note(progress_token, "rendering", 1.0)
        return {"ok": True, "mp4": mp4, "frames": frames, "width": w, "height": h, "fps": DITTO_FPS,
                "gpu": LTX_GPU, "timings": timings}

    def _reset(self) -> None:
        """After a failure the SDK's threads/queues may be half-used: build a fresh one for the next call."""
        try:
            self._new_sdk()
        except Exception as exc:  # noqa: BLE001
            self.sdk = None
            self.load_error = f"reload_failed:{type(exc).__name__}"


# ---------------------------------------------------------------------------------------------- LatentSync
@app.function(image=ltx_image, cpu=2, memory=4096, timeout=1800, max_containers=1, retries=0,
              volumes={MOUNT: weights})
def fetch_latentsync(force: bool = False) -> dict:
    """LatentSync 1.5 UNet + whisper tiny, the sd-vae-ft-mse VAE and InsightFace buffalo_l, each sha256-checked,
    into LATENTSYNC_DIR (buffalo_l unpacked to auxiliary/models/buffalo_l, where LatentSync's detector looks)."""
    import json
    import shutil
    import urllib.request
    import zipfile

    from huggingface_hub import hf_hub_download

    out = Path(LATENTSYNC_DIR)
    if (out / "READY.json").is_file() and not force:
        return {"status": "already_ready"}
    t0 = time.time()
    got: dict[str, int] = {}
    for repo, rev, files, sub in ((LATENTSYNC_REPO, LATENTSYNC_REV, LATENTSYNC_FILES, ""),
                                  (SD_VAE_REPO, SD_VAE_REV, SD_VAE_FILES, "sd-vae-ft-mse/")):
        for rel, sha in files.items():
            src = Path(hf_hub_download(repo, rel, revision=rev, cache_dir="/tmp/hf"))
            digest = _sha256(src)
            if digest != sha:
                return {"status": "sha_mismatch", "file": rel, "got": digest}
            dest = out / (sub + rel)
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(src, dest)
            got[sub + rel] = dest.stat().st_size
    zpath = Path("/tmp/buffalo_l.zip")
    with urllib.request.urlopen(BUFFALO_L_URL, timeout=300) as r, open(zpath, "wb") as f:
        while chunk := r.read(4 * 2**20):
            f.write(chunk)
    digest = _sha256(zpath)
    if digest != BUFFALO_L_SHA256:
        return {"status": "sha_mismatch", "file": "buffalo_l.zip", "got": digest}
    face_dir = out / "auxiliary" / "models" / "buffalo_l"
    face_dir.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(zpath) as zf:
        for info in zf.infolist():
            name = Path(info.filename).name
            if info.is_dir() or not name.endswith(".onnx"):
                continue
            with zf.open(info) as src_f, open(face_dir / name, "wb") as dst_f:
                shutil.copyfileobj(src_f, dst_f)
            got[f"auxiliary/models/buffalo_l/{name}"] = (face_dir / name).stat().st_size
    (out / "READY.json").write_text(json.dumps({
        "weights": {"repo": LATENTSYNC_REPO, "revision": LATENTSYNC_REV},
        "vae": {"repo": SD_VAE_REPO, "revision": SD_VAE_REV},
        "faces": {"url": BUFFALO_L_URL, "sha256": BUFFALO_L_SHA256},
        "code": {"git": LATENTSYNC_GIT, "commit": LATENTSYNC_COMMIT},
        "files": got, "total_s": round(time.time() - t0, 1)}, indent=1))
    weights.commit()
    return {"status": "ready", "bytes": sum(got.values())}


class _SoftDeadline(Exception):
    """Raised from LatentSync's step callback when the soft deadline passed."""


def _probe_size(path: Path) -> tuple[int, int]:
    import json
    import subprocess

    r = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height",
                        "-of", "json", str(path)], capture_output=True, timeout=60, check=False)
    s = json.loads(r.stdout or b"{}").get("streams") or [{}]
    return int(s[0].get("width") or 0), int(s[0].get("height") or 0)


def _decode_frames(path: Path, w: int, h: int, limit: int) -> Any:
    """Every frame of an mp4 as uint8 (N, h, w, 3) RGB, at most `limit` + 1 frames (so too long is visible)."""
    import subprocess

    import numpy as np

    r = subprocess.run(["ffmpeg", "-hide_banner", "-nostdin", "-loglevel", "error", "-i", str(path),
                        "-frames:v", str(limit + 1), "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{w}x{h}", "-"],
                       capture_output=True, timeout=300, check=False)
    if r.returncode != 0:
        raise ValueError("decode_failed")
    n = len(r.stdout) // (w * h * 3)
    return np.frombuffer(r.stdout[: n * w * h * 3], dtype=np.uint8).reshape(n, h, w, 3)


def _feather(cw: int, ch: int) -> Any:
    """(ch, cw, 1) float32 alpha: 1 inside, a linear ramp to 0 over the outer 8% of the box (min 4 px)."""
    import numpy as np

    f = max(4, int(0.08 * min(cw, ch)))
    rx = np.clip(np.minimum(np.arange(cw), np.arange(cw)[::-1]) / f, 0.0, 1.0)
    ry = np.clip(np.minimum(np.arange(ch), np.arange(ch)[::-1]) / f, 0.0, 1.0)
    return (ry[:, None] * rx[None, :]).astype(np.float32)[..., None]


@app.cls(image=lipsync_image, gpu=LTX_GPU, cpu=4, memory=16384, timeout=LIPSYNC_TIMEOUT_S,
         startup_timeout=STARTUP_TIMEOUT_S, scaledown_window=SCALEDOWN_S, max_containers=PARALLEL_CONTAINERS,
         retries=0, volumes={MOUNT: weights}, env=OFFLINE_ENV)
class LipSync:
    @modal.enter()
    def load(self) -> None:
        """Never raises: a failure is kept and returned by every call."""
        t0 = time.perf_counter()
        self.pipe: Any = None
        self.faces: Any = None
        self.load_error: str | None = None
        self.cold = True
        try:
            if not (Path(LATENTSYNC_DIR) / "READY.json").is_file():
                self.load_error = "weights_missing"
                return
            import sys

            if LATENTSYNC_CODE not in sys.path:
                sys.path.insert(0, LATENTSYNC_CODE)
            os.chdir(LATENTSYNC_CODE)  # LatentSync reads configs/, checkpoints/auxiliary and its mask by relative path
            ck = Path(LATENTSYNC_CODE) / "checkpoints"
            if not ck.exists():
                ck.symlink_to(LATENTSYNC_DIR)
            import torch

            try:  # onnxruntime-gpu 1.21 finds the CUDA / cuDNN libraries that torch's wheels bring
                import onnxruntime

                onnxruntime.preload_dlls()
            except Exception:  # noqa: BLE001 - CPU face detection still works
                pass
            from DeepCache import DeepCacheSDHelper
            from diffusers import AutoencoderKL, DDIMScheduler
            from insightface.app import FaceAnalysis
            from latentsync.models.unet import UNet3DConditionModel
            from latentsync.pipelines.lipsync_pipeline import LipsyncPipeline
            from latentsync.whisper.audio2feature import Audio2Feature
            from omegaconf import OmegaConf

            config = OmegaConf.load("configs/unet/stage2.yaml")
            self.config = config
            dtype = torch.float16
            audio_encoder = Audio2Feature(model_path=f"{LATENTSYNC_DIR}/whisper/tiny.pt", device="cuda",
                                          num_frames=config.data.num_frames,
                                          audio_feat_length=config.data.audio_feat_length)
            vae = AutoencoderKL.from_pretrained(f"{LATENTSYNC_DIR}/sd-vae-ft-mse", torch_dtype=dtype)
            vae.config.scaling_factor = 0.18215
            vae.config.shift_factor = 0
            unet, _ = UNet3DConditionModel.from_pretrained(OmegaConf.to_container(config.model),
                                                           f"{LATENTSYNC_DIR}/latentsync_unet.pt", device="cpu")
            pipe = LipsyncPipeline(vae=vae, audio_encoder=audio_encoder, unet=unet.to(dtype=dtype),
                                   scheduler=DDIMScheduler.from_pretrained("configs")).to("cuda")
            pipe.set_progress_bar_config(disable=True)
            helper = DeepCacheSDHelper(pipe=pipe)
            helper.set_params(cache_interval=3, cache_branch_id=0)
            helper.enable()
            self.pipe = pipe
            faces = FaceAnalysis(name="buffalo_l", root=f"{LATENTSYNC_DIR}/auxiliary",
                                 allowed_modules=["detection", "recognition"],
                                 providers=["CUDAExecutionProvider", "CPUExecutionProvider"])
            faces.prepare(ctx_id=0, det_size=(640, 640))
            self.faces = faces
        except Exception as exc:  # noqa: BLE001
            self.load_error = f"load_failed:{type(exc).__name__}"
        finally:
            self.load_ms = int((time.perf_counter() - t0) * 1000)

    def _track(self, frames: Any, speaker: Any) -> tuple[list[list[float]], float | None]:
        """The speaker's face box on every 2nd frame: with an embedding, the best-matching face per frame when the
        median match reaches LIPSYNC_MATCH_MIN; otherwise (or without one) the largest face. Returns the boxes
        and the median cosine of the chosen faces to the embedding (None without one)."""
        import numpy as np

        picks: list[tuple[Any, Any]] = []  # per sampled frame: (largest face, (best-matching face, its cosine))
        best_cos: list[float] = []
        for i in range(0, len(frames), 2):
            found = self.faces.get(np.ascontiguousarray(frames[i][..., ::-1]))  # InsightFace wants BGR
            if not found:
                continue
            largest = max(found, key=lambda f: float((f.bbox[2] - f.bbox[0]) * (f.bbox[3] - f.bbox[1])))
            best, cos = None, None
            if speaker is not None:
                scored = [(float(np.dot(f.normed_embedding, speaker)), f) for f in found]
                cos, best = max(scored, key=lambda t: t[0])
                best_cos.append(cos)
            picks.append((largest, (best, cos)))
        if not picks:
            return [], None
        use_match = speaker is not None and float(np.median(best_cos)) >= LIPSYNC_MATCH_MIN
        boxes, cosines = [], []
        for largest, (best, cos) in picks:
            face = best if use_match else largest
            boxes.append([float(v) for v in face.bbox[:4]])
            if speaker is not None:
                cosines.append(cos if use_match else float(np.dot(largest.normed_embedding, speaker)))
        return boxes, (round(float(np.median(cosines)), 4) if cosines else None)

    @modal.method()
    def sync(self, video_mp4: bytes, wav: bytes, speaker_emb: list[float] | None = None, fps: int = LIPSYNC_FPS,
             seed: int = 0, progress_token: str | None = None) -> dict:
        import subprocess
        import tempfile

        t0 = time.perf_counter()
        cold, self.cold = self.cold, False
        timings: dict[str, Any] = {"load_ms": self.load_ms if cold else 0, "cold": cold}
        if self.load_error is not None or self.pipe is None:
            return _fail("ENGINE_UNAVAILABLE", self.load_error or "not_loaded", timings=timings)
        import numpy as np
        import torch

        try:
            if int(fps) != LIPSYNC_FPS:
                return _fail("VALIDATION_FAILED", "bad_fps")
            if not isinstance(video_mp4, (bytes, bytearray)) or not 64 <= len(video_mp4) <= MAX_CLIP_BYTES:
                return _fail("VALIDATION_FAILED", "bad_video")
            if not isinstance(wav, (bytes, bytearray)) or not 44 < len(wav) <= MAX_WAV_BYTES:
                return _fail("VALIDATION_FAILED", "bad_wav")
            speaker = None
            if speaker_emb is not None:
                speaker = np.asarray([float(x) for x in speaker_emb], dtype=np.float32)
                norm = float(np.linalg.norm(speaker))
                if speaker.shape != (512,) or not np.isfinite(norm) or norm == 0.0:
                    return _fail("VALIDATION_FAILED", "bad_embedding")
                speaker = speaker / norm
        except Exception:  # noqa: BLE001
            return _fail("VALIDATION_FAILED", "bad_input")
        with tempfile.TemporaryDirectory() as td:
            tdp = Path(td)
            src, speech, crop_mp4, sync_wav, synced = (tdp / "src.mp4", tdp / "speech.wav", tdp / "crop.mp4",
                                                       tdp / "sync.wav", tdp / "synced.mp4")
            src.write_bytes(bytes(video_mp4))
            speech.write_bytes(bytes(wav))
            _note(progress_token, "rendering", 0.02)
            try:
                w, h = _probe_size(src)
                if not (64 <= w <= 2048 and 64 <= h <= 2048):
                    return _fail("VALIDATION_FAILED", "bad_size", timings=timings)
                frames = _decode_frames(src, w, h, MAX_SYNC_FRAMES)
            except Exception:  # noqa: BLE001
                return _fail("VALIDATION_FAILED", "bad_video", timings=timings)
            n = int(frames.shape[0])
            if not 2 <= n <= MAX_SYNC_FRAMES:
                return _fail("VALIDATION_FAILED", "bad_frames", timings=timings)
            # 1. the speaker's face, tracked on every 2nd frame
            t_face = time.perf_counter()
            try:
                boxes, match = self._track(frames, speaker)
            except Exception as exc:  # noqa: BLE001
                return _fail("INTERNAL", f"face_failed:{type(exc).__name__}", timings=timings)
            timings["face_ms"] = int((time.perf_counter() - t_face) * 1000)
            if not boxes:
                return _fail("NO_FACE", "no_face", timings=timings)
            b = np.asarray(boxes)
            if float(np.median(b[:, 3] - b[:, 1])) < LIPSYNC_MIN_FACE_PX:
                return _fail("NO_FACE", "face_too_small", timings=timings)
            # 2. one fixed crop for the whole clip: the union of the tracked boxes, padded, even-sized
            ux1, uy1, ux2, uy2 = float(b[:, 0].min()), float(b[:, 1].min()), float(b[:, 2].max()), float(b[:, 3].max())
            cx, cy = (ux1 + ux2) / 2, (uy1 + uy2) / 2
            half_w, half_h = (ux2 - ux1) * LIPSYNC_PAD / 2, (uy2 - uy1) * LIPSYNC_PAD / 2
            x1, y1 = max(0, int(cx - half_w)), max(0, int(cy - half_h))
            x2, y2 = min(w, int(cx + half_w)), min(h, int(cy + half_h))
            x2 -= (x2 - x1) % 2
            y2 -= (y2 - y1) % 2
            cw, ch = x2 - x1, y2 - y1
            if cw < LIPSYNC_MIN_FACE_PX or ch < LIPSYNC_MIN_FACE_PX:
                return _fail("NO_FACE", "face_too_small", timings=timings)
            crop = np.ascontiguousarray(frames[:, y1:y2, x1:x2])
            dur = f"{n / LIPSYNC_FPS:.3f}"
            try:
                encode_mp4(crop, LIPSYNC_FPS, crop_mp4, crf=16)
                # the speech padded / cut to exactly the clip's length, so LatentSync makes n frames
                r = subprocess.run(["ffmpeg", "-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-i", str(speech),
                                    "-af", f"apad=whole_dur={dur}", "-t", dur, "-ar", "16000", "-ac", "1",
                                    str(sync_wav)], capture_output=True, timeout=120, check=False)
                if r.returncode != 0 or not sync_wav.is_file():
                    return _fail("VALIDATION_FAILED", "bad_wav", timings=timings)
            except Exception as exc:  # noqa: BLE001
                return _fail("INTERNAL", f"prepare_failed:{type(exc).__name__}", timings=timings)
            _note(progress_token, "rendering", 0.1)
            # 3. LatentSync on the crop only
            steps_total = max(1, -(-n // int(self.config.data.num_frames))) * LIPSYNC_STEPS
            deadline = time.monotonic() + LIPSYNC_SOFT_S - (time.perf_counter() - t0)
            seen = {"steps": 0}

            def on_step(_i: int, _t: Any, _latents: Any) -> None:
                seen["steps"] += 1
                _note(progress_token, "rendering", 0.1 + 0.8 * min(1.0, seen["steps"] / steps_total))
                if time.monotonic() > deadline:
                    raise _SoftDeadline()

            try:
                t_inf = time.perf_counter()
                torch.manual_seed(int(seed))
                np.random.seed(int(seed) % (2**32))
                self.pipe(video_path=str(crop_mp4), audio_path=str(sync_wav), video_out_path=str(synced),
                          num_frames=self.config.data.num_frames, num_inference_steps=LIPSYNC_STEPS,
                          guidance_scale=LIPSYNC_GUIDANCE, weight_dtype=torch.float16,
                          width=self.config.data.resolution, height=self.config.data.resolution,
                          mask_image_path=self.config.data.mask_image_path,
                          generator=torch.Generator(device="cuda").manual_seed(int(seed)), callback=on_step)
                timings["infer_ms"] = int((time.perf_counter() - t_inf) * 1000)
                timings["peak_vram_mb"] = int(torch.cuda.max_memory_allocated() / 2**20)
            except _SoftDeadline:
                return _fail("TIMEOUT", "remote_soft_deadline", timings=timings)
            except torch.cuda.OutOfMemoryError:
                torch.cuda.empty_cache()
                return _fail("GPU_OUT_OF_MEMORY", "cuda_oom", timings=timings)
            except RuntimeError as exc:
                if "Face not detected" in str(exc):  # LatentSync lost the face on some frame of the crop
                    return _fail("NO_FACE", "face_lost", timings=timings)
                return _fail("INTERNAL", f"sync_failed:{type(exc).__name__}", timings=timings)
            except Exception as exc:  # noqa: BLE001
                return _fail("INTERNAL", f"sync_failed:{type(exc).__name__}", timings=timings)
            _note(progress_token, "rendering", 0.92)
            # 4. paste the synced crop back with a soft edge; exactly n frames, no audio
            try:
                t_enc = time.perf_counter()
                out = _decode_frames(synced, cw, ch, n) if synced.is_file() else crop[:0]
                if out.shape[0] < n:  # LatentSync stops at the speech's last chunk: keep the plain tail
                    out = np.concatenate([out, crop[out.shape[0]:]], axis=0)
                out = out[:n].astype(np.float32)
                alpha = _feather(cw, ch)
                merged = frames.copy()
                merged[:, y1:y2, x1:x2] = (alpha * out + (1.0 - alpha) * crop.astype(np.float32) + 0.5).astype(np.uint8)
                result_path = tdp / "out.mp4"
                encode_mp4(merged, LIPSYNC_FPS, result_path, crf=18)
                mp4 = result_path.read_bytes()
                timings["encode_ms"] = int((time.perf_counter() - t_enc) * 1000)
            except Exception as exc:  # noqa: BLE001
                return _fail("INTERNAL", f"encode_failed:{type(exc).__name__}", timings=timings)
        if len(mp4) > MAX_CLIP_BYTES:
            return _fail("VALIDATION_FAILED", "video_too_large", timings=timings)
        timings["method_ms"] = int((time.perf_counter() - t0) * 1000)
        _note(progress_token, "rendering", 1.0)
        return {"ok": True, "mp4": mp4, "frames": n, "width": w, "height": h, "fps": LIPSYNC_FPS, "gpu": LTX_GPU,
                "face": {"found": True, "match": match, "box": [x1, y1, x2, y2]}, "timings": timings}
