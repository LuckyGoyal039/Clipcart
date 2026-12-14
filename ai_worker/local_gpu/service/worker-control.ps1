# Control the background ClipCart GPU worker.
#
#   .\worker-control.ps1 pause    # finish the current job, then stop and free the GPU (for games or the bench)
#   .\worker-control.ps1 resume   # start again (within ~30 s)
#   .\worker-control.ps1 status   # task state, paused or not, newest log lines
#   .\worker-control.ps1 logs     # follow the newest worker log (Ctrl-C to stop following)
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true, Position = 0)]
    [ValidateSet("pause", "resume", "status", "logs")]
    [string]$Command,
    [string]$TaskName = "ClipCart GPU Worker",
    [string]$StopFile = "$env:LOCALAPPDATA\clipcart\worker.stop",
    [string]$LogDir = "$env:LOCALAPPDATA\clipcart\logs",
    [int]$Lines = 20
)

$ErrorActionPreference = "Stop"

function Get-NewestWorkerLog([string]$Suffix) {
    Get-ChildItem -Path $LogDir -Filter "worker-*.$Suffix.log" -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1
}

switch ($Command) {
    "pause" {
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $StopFile) | Out-Null
        Set-Content -Path $StopFile -Value "paused" -Encoding ASCII
        Write-Output "Paused: the worker stops after its current job and stays stopped until 'resume'."
    }
    "resume" {
        Remove-Item -LiteralPath $StopFile -Force -ErrorAction SilentlyContinue
        Write-Output "Resumed: the supervisor starts the worker again within about 30 s."
    }
    "status" {
        $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        if ($null -eq $task) { Write-Output "Task '$TaskName': not installed" }
        else { Write-Output "Task '$TaskName': $($task.State)" }
        Write-Output ("Paused (stop file): {0}" -f (Test-Path -LiteralPath $StopFile))
        $pidFile = Join-Path $LogDir "worker.pid"
        if (Test-Path -LiteralPath $pidFile) { Write-Output "Worker pid: $((Get-Content -LiteralPath $pidFile -TotalCount 1).Trim())" }
        $sup = Join-Path $LogDir "supervisor.log"
        if (Test-Path -LiteralPath $sup) {
            Write-Output "--- supervisor.log (last $Lines lines)"
            Get-Content -LiteralPath $sup -Tail $Lines
        }
    }
    "logs" {
        $log = Get-NewestWorkerLog "err"
        if ($null -eq $log) { Write-Output "No worker logs in $LogDir yet."; exit 0 }
        Write-Output "--- $($log.FullName)"
        Get-Content -LiteralPath $log.FullName -Tail $Lines -Wait
    }
}
