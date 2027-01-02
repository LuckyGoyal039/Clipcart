# Third-party notices

ClipCart is a non-commercial portfolio project. No model weights are stored in this repository or
redistributed: they are downloaded at pinned revisions by `clipcart-m0 fetch-local` (laptop) or
`clipcart-m0 setup-weights` (Modal Volume) and verified by sha256 / git object id.

## Models and weights (M0)

| Part | Source (pinned) | Files used | Licence |
|---|---|---|---|
| SDXL base 1.0 | `stabilityai/stable-diffusion-xl-base-1.0` @ `462165984030d82259a11f4367a4eed129e94a7b` | `model_index.json`, `scheduler/*`, `tokenizer/*`, `tokenizer_2/*`, `text_encoder/{config.json,model.fp16.safetensors}`, `text_encoder_2/{config.json,model.fp16.safetensors}`, `unet/{config.json,diffusion_pytorch_model.fp16.safetensors}` | CreativeML Open RAIL++-M (use restrictions apply; outputs usable; not redistributed) |
| VAE fp16 fix | `madebyollin/sdxl-vae-fp16-fix` @ `207b116dae70ace3637169f1ddd2434b91b3a8cd` | `config.json`, `diffusion_pytorch_model.safetensors` | MIT |
| InstantID checkpoints | `InstantX/InstantID` @ `57b32dfee076092ad2930c71fd6d439c2c3b1820` | `ControlNetModel/config.json`, `ControlNetModel/diffusion_pytorch_model.safetensors`, `ip-adapter.bin` | The Hugging Face card is tagged apache-2.0, **but the InstantID GitHub README says the released checkpoints are "for research purposes only"**. ClipCart treats them as research-only / non-commercial. |
| InstantID pipeline code | diffusers `v0.43.0` `examples/community/pipeline_stable_diffusion_xl_instantid.py`, vendored **unmodified** (sha256 `96d2f5aeba0f0f5ee7e9ea6612d14b0a5c99150129e68f5b4c192a96596f511a`) | 1 file, see `ai_worker/core/src/clipcart_core/vendor/NOTICE.md` | Apache-2.0 (Copyright 2025 The InstantX Team; header kept) |
| Face detector + conditioning embedder | insightface release `model-zoo`, `antelopev2.zip` (sha256 `8e182f14fc6e80b3bfa375b33eb6cff7ee05d8ef7633e738d1c89021dcf0c5c5`): `scrfd_10g_bnkps.onnx`, `glintr100.onnx` | 2 ONNX | **Non-commercial research purposes only** (insightface model licence). insightface code: MIT. |
| Scoring embedder | insightface release `model-zoo`, `buffalo_l.zip` (sha256 `80ffe37d8a5940d59a7384c201a2a38d4741f2f3c51eef46ebb28218a7b0ca2f`): `w600k_r50.onnx` | 1 ONNX | **Non-commercial research purposes only** (insightface model licence) |

Trained LoRAs (M4) are fine-tunes of SDXL base 1.0 and so inherit its CreativeML Open RAIL++-M use restrictions.
They are made only from photos of a consenting person, stay on the private Modal Volume `clipcart-loras`, are
never downloadable through the app and are deleted with their character. The trainer
(`ai_worker/core/src/clipcart_core/lora/train.py`) is adapted from diffusers' Apache-2.0 DreamBooth LoRA SDXL example
(see `ai_worker/core/src/clipcart_core/vendor/NOTICE.md`). SimpleTuner (AGPL) is deliberately not used.

## Test bench models (M5)

Fetched by `clipcart-bench fetch-models` into `<models>/bench` with their own `READY.json` (core's
manifest and `READY.json` are never touched). Pinned in `ai_worker/bench/src/clipcart_bench/bench_weights.py`.

| Part | Source (pinned) | Files used | Licence |
|---|---|---|---|
| CLIP score | `openai/clip-vit-base-patch32` @ `3d74acf9a28c67741b2f4f2ea7635f0aaf6f0268` | `config.json`, `preprocessor_config.json`, tokenizer files, `pytorch_model.bin` | MIT (OpenAI CLIP). The model card scopes use to research; evaluation fits. Shares OpenAI training data with SDXL's CLIP-L text encoder (disclosed on the bench page). |
| Second identity metric (SFace) | `opencv/face_recognition_sface` @ `3d7082438a6e4551e840c9b2bb60b71e8da4b524` | `face_recognition_sface_2021dec.onnx`, `LICENSE` | Apache-2.0 (the `LICENSE` file at this revision is fetched next to the model) |
| Subject maker (synthetic bench people) | `h94/IP-Adapter` @ `018e402774aeeddd60609b4ecdb7e298259dc729` | `sdxl_models/ip-adapter-plus-face_sdxl_vit-h.safetensors`, `models/image_encoder/{config.json,model.safetensors}` (OpenCLIP ViT-H-14) | Apache-2.0 (model card); OpenCLIP code MIT. Used only to make `subjects-v1`; never benchmarked as a method on those subjects. |
| Bench subjects and calibration sheets | made locally with SDXL base 1.0 (+ IP-Adapter for subjects) | synthetic people only | Our SDXL outputs (CreativeML Open RAIL++-M use restrictions respected: no real people, no impersonation) |

## Real-model plug-ins on Modal (TEST ONLY, `CLIPCART_REAL_MODELS=1`)

Downloaded by `ai_worker/real_models/rm_app.py` (`fetch_ltx`, `fetch_ltx13`, `fetch_ltx25`, `fetch_kokoro`, `fetch_ditto`, `fetch_latentsync`) **inside Modal**
into the Volume `clipcart-rm-weights`; never downloaded to the laptop and never redistributed.

| Part | Source (pinned) | Files used | Licence |
|---|---|---|---|
| LTX-Video 0.9.8 2B distilled | `Lightricks/LTX-Video` @ `8984fa25007f376c1a299016d0957a37a2f797bb` | `ltxv-2b-0.9.8-distilled.safetensors` (sha256 `76aa8c4786af752fa6f951947129d5290c3c6c0b2fadcadea6b5e114ae2cad8f`), `text_encoder/*` (T5-XXL, converted to bf16 in Modal), `tokenizer/*` | LTX-Video Open Weights License 0.X: free use for entities under $10M revenue; use restrictions (including labelling AI output) apply. Portfolio / demo use fits. |
| LTX-Video 0.9.8 13B distilled (story videos, model `ltx_13b`) | `Lightricks/LTX-Video-0.9.8-13B-distilled` @ `7c64400e1861cc0d7b98d570a1926d5408ec60cd` | the diffusers folder: `transformer/*`, `text_encoder/*` (T5-XXL), `tokenizer/*`, `vae/config.json` + `vae/diffusion_pytorch_model.safetensors`, `scheduler/*`, `model_index.json` (every weight sha256-pinned in `ai_worker/real_models/rm_app.py`; saved as bf16 in Modal) | same licence as the 2B above |
| LTX-2.5 22B distilled (story videos, model `ltx_2_5`) | `Lightricks/LTX-2.5-Diffusers` @ `6c8059af7e66620e0c6bab3237cd591e2fdf61b7` (gated: the downloading account accepts the licence) | the diffusers folder: `transformer/*` (distilled), `text_encoder/*` (Gemma 4), `tokenizer/*`, `connectors/*`, `vae/*`, `audio_vae/*`, `vocoder/*`, `duration_head/*`, `scheduler/*`, `model_index.json` (every weight pinned by git blob id + size in `ai_worker/real_models/rm_app.py`, which fixes its sha256; not `transformer_full`, the prompt enhancer, upsamplers or diffusion decoder) | LTX-2.x Community License Agreement: free commercial use under $10M annual revenue; above that a paid licence from Lightricks |
| LTX-Video configs | `Lightricks/LTX-Video-0.9.5` @ `e58e28c39631af4d1468ee57a853764e11c1d37e` (`transformer/config.json`, `vae/config.json`); `Lightricks/LTX-Video-0.9.8-13B-distilled` @ `7c64400e1861cc0d7b98d570a1926d5408ec60cd` (`scheduler/*`) | config JSON only | same licence as above |
| Ditto talking head (PyTorch backend, v0.4 HuBERT) | code `antgroup/ditto-talkinghead` @ `c3e47eee2e626500017a0556b470d6d4182f85e8`; weights `digital-avatar/ditto-talkinghead` @ `e4a2f60328ee7c32af585ac4b3cce299e4c8e254` | `ditto_cfg/v0.4_hubert_cfg_pytorch.pkl`, `ditto_pytorch/models/*.pth`, `ditto_pytorch/aux_models/*` (sha256-pinned in `ai_worker/real_models/rm_app.py`) | Ditto code and weights Apache-2.0. Its aux face detector `det_10g.onnx` and `2d106det.onnx` come from insightface: **non-commercial research purposes only**. Runs only inside the Modal container. |
| Kokoro-82M (ONNX export) | `thewh1teagle/kokoro-onnx` release `model-files-v1.1` | `kokoro-v1.0.onnx` (sha256 `beb0d1848dee9a49da392cc3df26958d46cfa35d321edf434f52949153f0df3a`), `voices-v1.0.bin` (sha256 `bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d`) | Kokoro-82M weights Apache-2.0; kokoro-onnx MIT. Its G2P (phonemizer-fork + espeak-ng via espeakng-loader) is **GPL-3.0**; it runs only inside the Modal container (not linked into or shipped with ClipCart). |
| LatentSync 1.5 (lip-sync of story videos) | code `bytedance/LatentSync` @ `7b380d6adde7aa23cba4a53bb15cd5cfb3c168e7` (cloned into the Modal image); weights `ByteDance/LatentSync-1.5` @ `32a20d29aead0498e3e885e90dbbe8027da1b61b` | `latentsync_unet.pt` (sha256 `6440b49a7ccceff56cdc001f5f17605216337f5bbd66fa360139768926e23f51`), `whisper/tiny.pt` (sha256 `65147644a518d12f04e32d6f3b26facc3f8dd46e5390956a9424a650c0ce22b9`) | Code **Apache-2.0**. Weights **CreativeML Open RAIL++-M** (openrail++): use restrictions apply, among them no generating or spreading content that impersonates or deceives about a real person without consent, and no harmful or illegal use; the restrictions must be passed on to anyone the weights or outputs are shared with. ClipCart only lip-syncs pictures the user uploaded with the upload consent (which covers these clauses) or AI portraits it made. The bundled whisper tiny weights are MIT (OpenAI Whisper). |
| sd-vae-ft-mse (LatentSync's VAE) | `stabilityai/sd-vae-ft-mse` @ `31f26fdeee1355a5c34592e401dd41e45d25a493` | `config.json`, `diffusion_pytorch_model.safetensors` (sha256 `a1d993488569e928462932c8c38a0760b874d166399b14414135bd9c42df5815`) | MIT |
| InsightFace buffalo_l (LatentSync's face detector + the speaker match) | `deepinsight/insightface` release `model-zoo`, `buffalo_l.zip` (sha256 `80ffe37d8a5940d59a7384c201a2a38d4741f2f3c51eef46ebb28218a7b0ca2f`, the same zip as the worker's face models) | `det_10g.onnx`, `2d106det.onnx`, `w600k_r50.onnx` (unpacked inside Modal) | **Non-commercial research purposes only** (as for the worker's own face models): ClipCart is a non-commercial portfolio project and must never be monetised while these are used. |
| DeepCache (LatentSync speed-up, pip `DeepCache==0.1.1`) | PyPI | library | Apache-2.0 |

Not used: Wav2Lip (non-commercial licence) and MuseTalk (MIT code, but the weights' commercial terms are unclear). MuseTalk is the fallback to consider if LatentSync falls short (not wired in).

## Python libraries (runtime)

| Library | Licence |
|---|---|
| torch, numpy, scipy, scikit-image | BSD-3-Clause |
| diffusers, transformers, accelerate, peft (LoRA training and loading, M4), safetensors, huggingface-hub, OpenCV (opencv-python-headless), onnx, modal | Apache-2.0 |
| onnxruntime, insightface (code), pydantic | MIT |
| structlog | MIT or Apache-2.0 |
| Pillow | MIT-CMU (HPND) |
| comtypes (local worker only, Windows; the dev-only `sapi` voice engine) | MIT |

The dev-only `sapi` voice engine speaks through the Windows SAPI desktop voices installed on the machine (an OS
component); ClipCart does not ship or redistribute them, and they are never used in production.

Exact versions are pinned in `ai_worker/uv.lock`; the Modal image installs `ai_worker/worker/requirements.modal.txt`,
exported from that lock.
