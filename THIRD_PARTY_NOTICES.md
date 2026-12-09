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
| InstantID pipeline code | diffusers `v0.43.0` `examples/community/pipeline_stable_diffusion_xl_instantid.py`, vendored **unmodified** (sha256 `96d2f5aeba0f0f5ee7e9ea6612d14b0a5c99150129e68f5b4c192a96596f511a`) | 1 file, see `python/core/src/clipcart_core/vendor/NOTICE.md` | Apache-2.0 (Copyright 2025 The InstantX Team; header kept) |
| Face detector + conditioning embedder | insightface release `model-zoo`, `antelopev2.zip` (sha256 `8e182f14fc6e80b3bfa375b33eb6cff7ee05d8ef7633e738d1c89021dcf0c5c5`): `scrfd_10g_bnkps.onnx`, `glintr100.onnx` | 2 ONNX | **Non-commercial research purposes only** (insightface model licence). insightface code: MIT. |
| Scoring embedder | insightface release `model-zoo`, `buffalo_l.zip` (sha256 `80ffe37d8a5940d59a7384c201a2a38d4741f2f3c51eef46ebb28218a7b0ca2f`): `w600k_r50.onnx` | 1 ONNX | **Non-commercial research purposes only** (insightface model licence) |

Trained LoRAs (M4) are fine-tunes of SDXL base 1.0 and so inherit its CreativeML Open RAIL++-M use restrictions.
They are made only from photos of a consenting person, stay on the private Modal Volume `clipcart-loras`, are
never downloadable through the app and are deleted with their character. The trainer
(`python/core/src/clipcart_core/lora/train.py`) is adapted from diffusers' Apache-2.0 DreamBooth LoRA SDXL example
(see `python/core/src/clipcart_core/vendor/NOTICE.md`). SimpleTuner (AGPL) is deliberately not used.

## Test bench models (M5)

Fetched by `clipcart-bench fetch-models` into `<models>/bench` with their own `READY.json` (core's
manifest and `READY.json` are never touched). Pinned in `python/bench/src/clipcart_bench/bench_weights.py`.

| Part | Source (pinned) | Files used | Licence |
|---|---|---|---|
| CLIP score | `openai/clip-vit-base-patch32` @ `3d74acf9a28c67741b2f4f2ea7635f0aaf6f0268` | `config.json`, `preprocessor_config.json`, tokenizer files, `pytorch_model.bin` | MIT (OpenAI CLIP). The model card scopes use to research; evaluation fits. Shares OpenAI training data with SDXL's CLIP-L text encoder (disclosed on the bench page). |
| Second identity metric (SFace) | `opencv/face_recognition_sface` @ `3d7082438a6e4551e840c9b2bb60b71e8da4b524` | `face_recognition_sface_2021dec.onnx`, `LICENSE` | Apache-2.0 (the `LICENSE` file at this revision is fetched next to the model) |
| Subject maker (synthetic bench people) | `h94/IP-Adapter` @ `018e402774aeeddd60609b4ecdb7e298259dc729` | `sdxl_models/ip-adapter-plus-face_sdxl_vit-h.safetensors`, `models/image_encoder/{config.json,model.safetensors}` (OpenCLIP ViT-H-14) | Apache-2.0 (model card); OpenCLIP code MIT. Used only to make `subjects-v1`; never benchmarked as a method on those subjects. |
| Bench subjects and calibration sheets | made locally with SDXL base 1.0 (+ IP-Adapter for subjects) | synthetic people only | Our SDXL outputs (CreativeML Open RAIL++-M use restrictions respected: no real people, no impersonation) |

## Python libraries (runtime)

| Library | Licence |
|---|---|
| torch, numpy, scipy, scikit-image | BSD-3-Clause |
| diffusers, transformers, accelerate, peft (LoRA training and loading, M4), safetensors, huggingface-hub, OpenCV (opencv-python-headless), onnx, modal | Apache-2.0 |
| onnxruntime, insightface (code), pydantic | MIT |
| structlog | MIT or Apache-2.0 |
| Pillow | MIT-CMU (HPND) |

Exact versions are pinned in `python/uv.lock`; the Modal image installs `python/worker/requirements.modal.txt`,
exported from that lock.
