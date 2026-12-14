"""M4 LoRA: presets, request handling, dataset and the small SDXL LoRA trainer.

presets, spec and dataset are light (stdlib, pydantic, numpy, Pillow). train imports torch, diffusers and peft
lazily, inside functions only.
"""
