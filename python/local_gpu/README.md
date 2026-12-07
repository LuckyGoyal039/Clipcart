# Local GPU worker (laptop)

Runs ClipCart `generate` jobs from the Postgres `jobs` table on the laptop GPU, with the same
`clipcart_core.run_job` pipeline the Modal worker uses. It stands in for Modal while there is no
Modal account. Zero Modal calls, zero spend.

Machine it was built for: NVIDIA RTX 4050 Laptop (6 GB VRAM), driver 581.86 (CUDA 13.0), 23.7 GB RAM,
Windows 11.

## Why a separate uv project

`python/uv.lock` pins `torch==2.15.0` (CPU wheel on Windows, cu132 on Modal). The cu132 build needs a
newer driver than 581.86, so this project (`python/local_gpu/`, **not** a workspace member) has its own
`uv.lock` with `torch==2.14.1+cu130` from the PyTorch cu130 index. `clipcart-core` is installed from
`../core` (editable); every other package is constrained to the exact version in `python/uv.lock`.
Face models stay on CPU onnxruntime, as in core.

## Setup (once)

PowerShell, from `python/local_gpu/`:

```powershell
$env:UV_LINK_MODE = "copy"
$env:UV_PROJECT_ENVIRONMENT = "$env:LOCALAPPDATA\clipcart\venv-gpu"
uv sync --frozen            # ~3 min, ~3 GB (torch cu130)
uv run --frozen python -c "import torch; print(torch.__version__, torch.cuda.is_available())"
```

Model weights must already be in `%LOCALAPPDATA%\clipcart\models` (`READY.json` present), from
`uv run --frozen clipcart-m0 fetch-local --with-diffusion` in `python/`.
