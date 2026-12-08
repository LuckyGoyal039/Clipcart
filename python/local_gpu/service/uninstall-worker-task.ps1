# Remove the ClipCart GPU worker scheduled task, letting a running job finish first.
#
#   .\uninstall-worker-task.ps1           # ask the worker to stop after its current job (up to 15 min), then remove
#   .\uninstall-worker-task.ps1 -Force    # do not wait for the job
#   .\uninstall-worker-task.ps1 -DryRun   # print what would happen
#
# Steps: create the stop file -> wait until the supervised worker has exited -> stop and unregister the task
# -> remove the stop file. Only the worker started by the supervisor (logs\worker.pid) is waited for; a
# worker you started by hand (start-worker.ps1) is never touched.
[CmdletBinding()]
param(
    [string]$TaskName = "ClipCart GPU Worker",
    [string]$StopFile = "$env:LOCALAPPDATA\clipcart\worker.stop",
    [string]$LogDir = "$env:LOCALAPPDATA\clipcart\logs",
    [int]$WaitMinutes = 15,
    [switch]$Force,
    [switch]$DryRun
)

$ErrorActionPreference = "Stop"
$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($null -eq $task) {
    Write-Output "No scheduled task named '$TaskName'; nothing to remove."
    exit 0
}
if ($DryRun) {
    Write-Output "DRY RUN: would create $StopFile, wait up to $WaitMinutes min for the worker, then stop and unregister '$TaskName'."
    exit 0
}

New-Item -ItemType Directory -Force -Path (Split-Path -Parent $StopFile) | Out-Null
Set-Content -Path $StopFile -Value "uninstall" -Encoding ASCII
$pidFile = Join-Path $LogDir "worker.pid"
if (-not $Force) {
    $deadline = (Get-Date).AddMinutes($WaitMinutes)
    while ((Get-Date) -lt $deadline) {
        $workerPid = if (Test-Path -LiteralPath $pidFile) { (Get-Content -LiteralPath $pidFile -TotalCount 1).Trim() } else { "" }
        if ($workerPid -eq "" -or $null -eq (Get-Process -Id ([int]$workerPid) -ErrorAction SilentlyContinue)) { break }
        Write-Output "Waiting for the worker (pid $workerPid) to finish its current job..."
        Start-Sleep -Seconds 10
    }
}
Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
Remove-Item -LiteralPath $StopFile -Force -ErrorAction SilentlyContinue
Write-Output "Removed scheduled task '$TaskName'."
