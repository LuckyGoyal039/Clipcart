# Run the ClipCart laptop sweeper by hand (Windows PowerShell). Loads no torch, needs no GPU.
#   .\sweep.ps1                          # DRY RUN of every step: shows what would change, changes nothing
#   .\sweep.ps1 jobs --apply             # reset stuck jobs and fail overdue ones
#   .\sweep.ps1 uploads --apply          # remove photo uploads that never finished (older than a day)
#   .\sweep.ps1 orphans                  # list stored files whose rows (or users) are gone
#   .\sweep.ps1 orphans --apply --delete # ...and delete them (breaker: stops if it looks like the wrong DB)
# Exit codes: 0 ok, 2 orphan breaker tripped, 3 config error, 6 a step errored.
# Secrets are read from CLIPCART_ENV_FILE, else <repo root>\.env.local (never printed).
$ErrorActionPreference = "Stop"
$env:UV_LINK_MODE = "copy"
if (-not $env:UV_PROJECT_ENVIRONMENT) { $env:UV_PROJECT_ENVIRONMENT = "$env:LOCALAPPDATA\clipcart\venv-gpu" }
Push-Location $PSScriptRoot
try {
    uv run --frozen --no-sync python -m clipcart_local.sweeper @args  # works before a re-sync adds the clipcart-local-sweep script
    exit $LASTEXITCODE
} finally {
    Pop-Location
}
