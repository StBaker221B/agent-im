param(
  [string]$Distro = $env:AGENT_IM_WSL_DISTRO,
  [switch]$Once
)

$ErrorActionPreference = "Continue"
$start = Join-Path $PSScriptRoot "start-agent-im.ps1"
if (-not (Test-Path $start)) { throw "start script not found: $start" }

# Per-user fallback when the scheduled-task API is unavailable (it needs
# elevation on some machines). start-agent-im.ps1 is idempotent: it only
# starts Tuwunel/app when the health check is down.
while ($true) {
  try {
    & $start -Distro $Distro | Out-Null
  } catch {
    Write-Error "Agent IM watchdog tick failed: $_"
  }
  if ($Once) { break }
  Start-Sleep -Seconds 300
}
