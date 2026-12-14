# Vendored code

## pipeline_stable_diffusion_xl_instantid.py

- Source: https://github.com/huggingface/diffusers/blob/v0.43.0/examples/community/pipeline_stable_diffusion_xl_instantid.py
- Tag: `v0.43.0` (identical to `main` on 2026-12-07)
- sha256: `96d2f5aeba0f0f5ee7e9ea6612d14b0a5c99150129e68f5b4c192a96596f511a` (1066 lines)
- Status: **unmodified**, byte-identical. A T0 test checks the sha256. `.gitattributes` marks this
  directory `-text` so Git never rewrites its line endings.
- Copyright 2025 The InstantX Team. Licensed under the Apache License, Version 2.0
  (http://www.apache.org/licenses/LICENSE-2.0). The original licence header is kept in the file.

Any change we need (SDPA processors, prompt-only mode) is made from `clipcart_core/engine.py`,
never by editing this file. Re-vendoring is a file copy plus a new sha256 in the test.

## Adapted (not vendored): the LoRA trainer

`clipcart_core/lora/train.py` is our own code, adapted from diffusers
`examples/dreambooth/train_dreambooth_lora_sdxl.py` at tag `v0.43.0`
(https://github.com/huggingface/diffusers/blob/v0.43.0/examples/dreambooth/train_dreambooth_lora_sdxl.py),
Copyright The HuggingFace Team, Apache License 2.0. Kept from it: the SDXL caption encoding (penultimate hidden
states + pooled output), `add_time_ids`, the peft `LoraConfig` on `to_q/to_k/to_v/to_out.0` with gaussian init,
fp32 LoRA weights over a frozen UNet, AdamW, gradient clipping and the `save_lora_weights` file format. Removed:
accelerate, class images and prior preservation, text-encoder training, captions per image, validation runs.
No file is copied; nothing in this directory changes.
