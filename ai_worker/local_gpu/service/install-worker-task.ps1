# Install the ClipCart GPU worker as a Windows scheduled task that starts at logon (no admin needed).
#
#   .\install-worker-task.ps1 -DryRun     # print what would be registered, change nothing
#   .\install-worker-task.ps1             # register (or update) the task "ClipCart GPU Worker"
#   .\install-worker-task.ps1 -StartNow   # ...and start it right away
#
# The task runs run-worker-service.ps1 (hidden window, below-normal priority) 60 s after you log on, as
# you, only while you are logged on (Interactive / Limited: no stored password, no admin). Logon rather
# than boot because the repo lives in OneDrive and the venv is per user.
# Running it again updates the task in place. It never reads .env.local.
[CmdletBinding()]
param(
    [string]$TaskName = "ClipCart GPU Worker",
    [string]$VenvPath = "$env:LOCALAPPDATA\clipcart\venv-gpu",
    [string]$EnvFile = "",
    [switch]$AllowOnBattery,
    [switch]$StartNow,
    [switch]$DryRun
)

$ErrorActionPreference = "Stop"
$supervisor = Join-Path $PSScriptRoot "run-worker-service.ps1"
# A trailing backslash would escape the closing quote in the task's command line ("C:\venv\" breaks it).
$VenvPath = $VenvPath.TrimEnd('\')
$EnvFile = $EnvFile.TrimEnd('\')
if (-not (Test-Path -LiteralPath $supervisor)) { throw "missing $supervisor" }
$user = "$env:USERDOMAIN\$env:USERNAME"

$argList = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$supervisor`" -VenvPath `"$VenvPath`""
if ($EnvFile -ne "") { $argList += " -EnvFile `"$EnvFile`"" }

$plan = [ordered]@{
    TaskName                   = $TaskName
    User                       = $user
    Trigger                    = "AtLogOn (this user), delay 00:01:00"
    Principal                  = "LogonType Interactive, RunLevel Limited"
    Action                     = "powershell.exe $argList"
    ExecutionTimeLimit         = "00:00:00 (no limit)"
    RestartOnFailure           = "RestartCount 3, RestartInterval 00:01:00"
    MultipleInstances          = "IgnoreNew"
    StartWhenAvailable         = $true
    DisallowStartIfOnBatteries = (-not $AllowOnBattery)
    StopIfGoingOnBatteries     = $false
}

if ($DryRun) {
    Write-Output "DRY RUN: nothing is registered."
    $plan.GetEnumerator() | ForEach-Object { Write-Output ("{0,-27}: {1}" -f $_.Key, $_.Value) }
    exit 0
}

$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $argList -WorkingDirectory $PSScriptRoot
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$trigger.Delay = "PT1M"
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) `
    -MultipleInstances IgnoreNew `
    -StartWhenAvailable `
    -DontStopIfGoingOnBatteries
$settings.DisallowStartIfOnBatteries = (-not $AllowOnBattery)

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal `
    -Settings $settings -Description "ClipCart local GPU worker (run-worker-service.ps1). Pause: worker-control.ps1 pause" `
    -Force | Out-Null
Write-Output "Registered scheduled task '$TaskName' (starts 60 s after logon)."
if ($StartNow) {
    Start-ScheduledTask -TaskName $TaskName
    Write-Output "Started '$TaskName'. Logs: $env:LOCALAPPDATA\clipcart\logs"
}
