# ============================================================
#  Registers an "At log on" scheduled task that keeps the
#  ModelSwap control service running (via run-loop.bat).
#
#  Run from a PowerShell in this folder:
#      powershell -ExecutionPolicy Bypass -File .\install-task.ps1
#  If it fails with an access error, re-run from an ELEVATED shell.
# ============================================================
$ErrorActionPreference = "Stop"

$taskName = "ModelSwapControlService"
$batPath  = Join-Path $PSScriptRoot "run-loop.bat"

if (-not (Test-Path $batPath)) {
    throw "run-loop.bat not found at: $batPath"
}

$action   = New-ScheduledTaskAction -Execute "cmd.exe" -Argument ("/c `"$batPath`"")
$trigger  = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1)

# Idempotent: remove any previous registration first.
Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue

Register-ScheduledTask `
    -TaskName $taskName `
    -Action $action `
    -Trigger $trigger `
    -Settings $settings `
    -Description "ModelSwap llama-server control service (restarts on crash)" | Out-Null

Write-Host ""
Write-Host "Scheduled task '$taskName' registered." -ForegroundColor Green
Write-Host "  Runs at log on for user: $env:USERNAME"
Write-Host "  Executes:                cmd /c `"$batPath`""
Write-Host ""
Write-Host "Start it now (optional):   Start-ScheduledTask -TaskName '$taskName'"
