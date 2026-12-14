# ClipCart GPU worker supervisor (Windows PowerShell 5.1+).
#
# Keeps clipcart-local-worker running in the background: starts it, restarts it when it exits, waits
# while the stop file exists (worker-control.ps1 pause), and writes logs to %LOCALAPPDATA%\clipcart\logs.
# Normally started by the scheduled task from install-worker-task.ps1 at logon; can also be run by hand.
#
#   exit code of the worker -> what happens next
#     0   run again (a stop file is checked first)
#     3   config error or tables missing: wait 10 min
#     4   no CUDA GPU: wait 60 s
#     5   retired after a CUDA error: wait 10 s
#     41  interrupted on purpose (Ctrl-C twice): the supervisor exits too
#     any other: crash backoff 10, 30, 60, 120, 300 s (reset after 30 min of uptime)
#
# Runs at below-normal priority; the worker (uv, then python) inherits it and also lowers itself.
# Secrets: the worker reads them itself (CLIPCART_ENV_FILE or <repo>\.env.local); this script never does.
[CmdletBinding()]
param(
    [string]$VenvPath = "$env:LOCALAPPDATA\clipcart\venv-gpu",
    [string]$EnvFile = "",
    [string]$LogDir = "$env:LOCALAPPDATA\clipcart\logs",
    [string]$StopFile = "$env:LOCALAPPDATA\clipcart\worker.stop",
    [string]$MutexName = "Local\ClipCartWorkerSupervisor",
    # Testing: run this program instead of the worker (arguments as one string), stop after N loop turns,
    # and scale every wait (0 = no waiting).
    [string]$WorkerExe = "",
    [string]$WorkerArgs = "",
    [int]$MaxRuns = 0,
    [double]$SleepScale = 1.0,
    [int]$KeepLogDays = 14
)

$ErrorActionPreference = "Stop"
(Get-Process -Id $PID).PriorityClass = "BelowNormal"
$env:CLIPCART_WORKER_PRIORITY = "below_normal"
# A trailing backslash would escape the closing quote in the task's command line ("C:\venv\" breaks it).
$VenvPath = $VenvPath.TrimEnd('\')
$EnvFile = $EnvFile.TrimEnd('\')

New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$SupervisorLog = Join-Path $LogDir "supervisor.log"
$PidFile = Join-Path $LogDir "worker.pid"

function Write-Log([string]$Message) {
    $line = "{0} {1}" -f (Get-Date).ToString("yyyy-MM-ddTHH:mm:ss"), $Message
    Add-Content -Path $SupervisorLog -Value $line -Encoding UTF8
}

function Wait-Seconds([double]$Seconds) {
    $ms = [int]([Math]::Max(0, $Seconds * $SleepScale * 1000))
    if ($ms -gt 0) { Start-Sleep -Milliseconds $ms }
}

function Remove-OldLogs {
    $cutoff = (Get-Date).AddDays(-$KeepLogDays)
    Get-ChildItem -Path $LogDir -Filter "worker-*.log" -ErrorAction SilentlyContinue |
        Where-Object { $_.LastWriteTime -lt $cutoff } |
        Remove-Item -Force -ErrorAction SilentlyContinue
}

$mutex = New-Object System.Threading.Mutex($false, $MutexName)
$owned = $false
try {
    try { $owned = $mutex.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $owned = $true }
    if (-not $owned) {
        Write-Log "another supervisor is already running; exiting"
        exit 0
    }

    $workerDir = Split-Path -Parent $PSScriptRoot   # ai_worker\local_gpu
    if ($WorkerExe -eq "") {
        $uv = Get-Command uv -ErrorAction SilentlyContinue
        if ($null -eq $uv) { Write-Log "uv not found on PATH; exiting"; exit 3 }
        $exe = $uv.Source
        $arguments = "run --frozen --no-sync clipcart-local-worker"
        $env:UV_LINK_MODE = "copy"
        $env:UV_PROJECT_ENVIRONMENT = $VenvPath
        $env:HF_HUB_OFFLINE = "1"
        $env:TRANSFORMERS_OFFLINE = "1"
        $env:HF_HUB_DISABLE_TELEMETRY = "1"
    } else {
        $exe = $WorkerExe
        $arguments = $WorkerArgs
    }
    if ($EnvFile -ne "") { $env:CLIPCART_ENV_FILE = $EnvFile }

    $backoff = @(10, 30, 60, 120, 300)
    $crashes = 0
    $turns = 0
    Write-Log "supervisor started pid=$PID priority=BelowNormal"
    Remove-OldLogs
    while ($true) {
        if ($MaxRuns -gt 0 -and $turns -ge $MaxRuns) { Write-Log "max runs reached; exiting"; break }
        $turns++
        if (Test-Path -LiteralPath $StopFile) {
            Write-Log "paused (stop file present); checking again in 30 s"
            Wait-Seconds 30
            continue
        }
        $stamp = (Get-Date).ToString("yyyyMMdd-HHmmss")
        $out = Join-Path $LogDir "worker-$stamp.out.log"
        $err = Join-Path $LogDir "worker-$stamp.err.log"
        Write-Log "start run=$turns"
        $started = Get-Date
        $spArgs = @{ FilePath = $exe; NoNewWindow = $true; PassThru = $true; WorkingDirectory = $workerDir;
                     RedirectStandardOutput = $out; RedirectStandardError = $err }
        if ($arguments -ne "") { $spArgs.ArgumentList = $arguments }
        try {
            $p = Start-Process @spArgs
        } catch {
            Write-Log "could not start the worker: $($_.Exception.Message)"
            Wait-Seconds 60
            continue
        }
        $null = $p.Handle   # keeps the exit code readable after the process ends
        Set-Content -Path $PidFile -Value $p.Id -Encoding ASCII
        $p.WaitForExit()
        $code = $p.ExitCode
        Remove-Item -LiteralPath $PidFile -Force -ErrorAction SilentlyContinue
        $uptime = ((Get-Date) - $started).TotalSeconds
        Write-Log ("exit code={0} uptime={1:N0}s" -f $code, $uptime)
        if ($uptime -ge 1800) { $crashes = 0 }
        switch ($code) {
            0 { $crashes = 0 }
            3 { Write-Log "config error or tables missing; waiting 10 min"; Wait-Seconds 600 }
            4 { Write-Log "no CUDA GPU; waiting 60 s"; Wait-Seconds 60 }
            5 { Write-Log "worker retired after a CUDA error; restarting in 10 s"; Wait-Seconds 10 }
            41 { Write-Log "worker was interrupted on purpose; supervisor exiting"; exit 0 }
            default {
                $delay = $backoff[[Math]::Min($crashes, $backoff.Length - 1)]
                $crashes++
                Write-Log "crash backoff ${delay}s (crash $crashes)"
                Wait-Seconds $delay
            }
        }
    }
} finally {
    if ($owned) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
