param(
  [string]$TaskName = "AgentIM",
  [string]$Distro = $env:AGENT_IM_WSL_DISTRO,
  [switch]$Remove
)

$ErrorActionPreference = "Stop"

$startupDir = [Environment]::GetFolderPath("Startup")
$startupCmd = Join-Path $startupDir "AgentIM.cmd"

if ($Remove) {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
  if (Test-Path $startupCmd) { Remove-Item -LiteralPath $startupCmd -Force }
  Write-Host "Removed Agent IM autostart (scheduled task and user Startup entry)."
  exit 0
}

$start = Join-Path $PSScriptRoot "start-agent-im.ps1"
if (-not (Test-Path $start)) { throw "start script not found: $start" }
$watchScript = Join-Path $PSScriptRoot "agent-im-watch.ps1"
if (-not (Test-Path $watchScript)) { throw "watch script not found: $watchScript" }

$action = New-ScheduledTaskAction `
  -Execute "powershell.exe" `
  -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$start`" -Distro $Distro"

$logon = New-ScheduledTaskTrigger -AtLogOn
# Also check every 5 minutes; start-agent-im.ps1 is idempotent and only starts
# missing Tuwunel/app, so this acts as a simple watchdog after a crash.
$watchTrigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) `
  -RepetitionInterval (New-TimeSpan -Minutes 5) `
  -RepetitionDuration (New-TimeSpan -Days 3650)

$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -MultipleInstances IgnoreNew

try {
  Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $action `
    -Trigger @($logon, $watchTrigger) `
    -Settings $settings `
    -Description "Agent IM: start Tuwunel/app at logon and check every 5 minutes" `
    -Force | Out-Null
  if (Test-Path $startupCmd) { Remove-Item -LiteralPath $startupCmd -Force }
  Write-Host "Installed scheduled task: $TaskName"
  Write-Host "It runs at logon and every 5 minutes; start-agent-im.ps1 is idempotent."
} catch {
  # Some machines require elevation for Register-ScheduledTask. Fall back to
  # the current user's Startup folder, which runs a hidden 5-minute watchdog.
  $cmd = @"
@echo off
start "" /b powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "$watchScript" -Distro $Distro
"@
  Set-Content -LiteralPath $startupCmd -Value $cmd -Encoding ASCII
  Write-Host "Scheduled task was denied (elevation required); installed per-user Startup fallback:"
  Write-Host "  $startupCmd"
  Write-Host "It launches agent-im-watch.ps1 at logon; the watchdog checks every 5 minutes."
}
Write-Host "Remove with: powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1 -Remove"
