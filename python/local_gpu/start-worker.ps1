# Start the ClipCart local GPU worker (Windows PowerShell).
#   .\start-worker.ps1                 # run until Ctrl-C (once: finish current job; twice: abort it)
#   .\start-worker.ps1 --once          # process at most one job, then exit
#   .\start-worker.ps1 --offload model # other flags pass through (see --help)
# Secrets are read from CLIPCART_ENV_FILE, else <repo root>\.env.local (never printed).
$ErrorActionPreference = "Stop"
$env:UV_LINK_MODE = "copy"
$env:UV_PROJECT_ENVIRONMENT = "$env:LOCALAPPDATA\clipcart\venv-gpu"
$env:HF_HUB_OFFLINE = "1"
$env:TRANSFORMERS_OFFLINE = "1"
$env:HF_HUB_DISABLE_TELEMETRY = "1"
Push-Location $PSScriptRoot
try {
    uv run --frozen --no-sync clipcart-local-worker @args
    exit $LASTEXITCODE
} finally {
    Pop-Location
}
