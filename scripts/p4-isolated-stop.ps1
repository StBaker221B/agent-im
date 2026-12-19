# Stop a P4 instance started by scripts/p4-isolated-start.ps1 (isolated, shared, or service-only).
# Only stops <P4_ROOT>/server.pid and its verified child process tree.
# Verifies command line and listening port; never matches 8790/8791.
# Default is -DryRun; pass -Execute to actually stop.
# Does NOT delete Matrix users/rooms; after stopping, clean p4-* on a shared homeserver
# with scripts/p4-cleanup-shared.mjs (dry-run first, then --execute --confirm-cleanup).
[CmdletBinding()]
param(
  [string]$RunId = "",
  [string]$P4Root = "",
  [switch]$DryRun,
  [switch]$Execute
)

$ErrorActionPreference = "Stop"

function Refuse([string]$Message) {
  Write-Host "REFUSED: $Message"
  exit 2
}

function Fail([string]$Message) {
  Write-Host "ERROR: $Message"
  exit 1
}

function Normalize-CommandPath([string]$Value) {
  if (-not $Value) { return "" }
  return ([string]$Value).Replace("/", "\").ToLowerInvariant()
}

if (-not [string]::IsNullOrWhiteSpace($P4Root)) {
  $root = [System.IO.Path]::GetFullPath($P4Root)
} else {
  if ([string]::IsNullOrWhiteSpace($RunId)) { Refuse "pass -RunId or -P4Root" }
  if ($RunId -notmatch "^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$") { Refuse "invalid runId" }
  $root = [System.IO.Path]::GetFullPath((Join-Path $env:TEMP ("agent-im-p4-" + $RunId)))
}
$worktreeDefault = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot ".."))
$repoData = Join-Path $worktreeDefault "app\data"
$rootTrim = $root.TrimEnd("\", "/")
$repoTrim = $repoData.TrimEnd("\", "/")
if ($rootTrim.Equals($repoTrim, [System.StringComparison]::OrdinalIgnoreCase) -or $rootTrim.StartsWith($repoTrim + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)) {
  Refuse "refusing repository app/data as P4_ROOT"
}

$instancePath = Join-Path $root "instance.json"
$pidPath = Join-Path $root "server.pid"
$instance = $null
if (Test-Path -LiteralPath $instancePath) {
  try { $instance = Get-Content -LiteralPath $instancePath -Raw | ConvertFrom-Json } catch { $instance = $null }
}
$port = 0
if ($instance -and $instance.port) { $port = [int]$instance.port }
if ($port -eq 8790 -or $port -eq 8791) { Refuse "instance port $port is a production port" }
$serverPid = 0
if ($instance -and $instance.pid) {
  $serverPid = [int]$instance.pid
} elseif (Test-Path -LiteralPath $pidPath) {
  $rawPid = (Get-Content -LiteralPath $pidPath -Raw).Trim()
  $parsed = 0
  if ([int]::TryParse($rawPid, [ref]$parsed)) { $serverPid = $parsed }
}
if ($serverPid -le 0) { Refuse "no valid server pid recorded under $root" }

$worktree = if ($instance -and $instance.worktree) { [string]$instance.worktree } else { $worktreeDefault }
$expectedScript = Normalize-CommandPath (Join-Path $worktree "app\server.mjs")

$procInfo = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $serverPid) -ErrorAction SilentlyContinue
if (-not $procInfo) {
  Write-Host "No running process for pid $serverPid (already stopped)."
  if ($Execute.IsPresent -and -not $DryRun.IsPresent) {
    Remove-Item -LiteralPath $pidPath -ErrorAction SilentlyContinue
  }
  exit 0
}
$cmdLine = Normalize-CommandPath ([string]$procInfo.CommandLine)
if (-not ($cmdLine.Contains($expectedScript) -or ($cmdLine.Contains("app\server.mjs") -and $cmdLine.Contains((Normalize-CommandPath $worktree))))) {
  Refuse "pid $serverPid command line does not match the isolated worktree server ($expectedScript); refusing to stop"
}

$allProcesses = @(Get-CimInstance Win32_Process)
$tree = New-Object System.Collections.Generic.List[int]
$queue = New-Object System.Collections.Generic.Queue[int]
$queue.Enqueue($serverPid)
while ($queue.Count -gt 0) {
  $current = $queue.Dequeue()
  $tree.Add($current)
  foreach ($child in @($allProcesses | Where-Object { $_.ParentProcessId -eq $current })) {
    if ($child.ProcessId -ne $current -and -not $tree.Contains([int]$child.ProcessId)) {
      $queue.Enqueue([int]$child.ProcessId)
    }
  }
}
if ($tree.Contains(8791) -or $tree.Contains(8790)) {
  Refuse "process tree unexpectedly includes port-like pid 8790/8791; refusing"
}

if ($port -gt 0) {
  try {
    $listeners = @(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue)
    if ($listeners.Count -gt 0) {
      $foreign = @($listeners | Where-Object { -not $tree.Contains([int]$_.OwningProcess) })
      if ($foreign.Count -gt 0) {
        Refuse "port $port is owned by a process outside the verified isolated tree"
      }
    }
  } catch {
    # Listener check is best-effort if the cmdlet is unavailable.
  }
}

Write-Host "P4 isolated stop plan"
Write-Host "runId: $(if ($instance -and $instance.runId) { $instance.runId } else { '(from instance.json)' })"
Write-Host "P4_ROOT: $root"
Write-Host "server pid: $serverPid"
Write-Host "tree pids: $(@($tree | Sort-Object -Descending) -join ', ')"
Write-Host "port: $port"
Write-Host "command line verified: $expectedScript"

if (-not $Execute.IsPresent -or $DryRun.IsPresent) {
  Write-Host "DRY-RUN complete; pass -Execute to stop only this verified isolated tree."
  exit 0
}

$stopped = 0
$ordered = @($tree | Sort-Object -Descending)
foreach ($targetPid in $ordered) {
  try {
    if (Get-Process -Id $targetPid -ErrorAction SilentlyContinue) {
      Stop-Process -Id $targetPid -Force -ErrorAction SilentlyContinue
      $stopped += 1
    }
  } catch {
    # best effort; verification below reports survivors
  }
}
Start-Sleep -Milliseconds 800
$survivors = @()
foreach ($targetPid in $ordered) {
  if (Get-Process -Id $targetPid -ErrorAction SilentlyContinue) { $survivors += $targetPid }
}
if ($survivors.Count -gt 0) {
  Fail "some isolated processes are still running: $($survivors -join ', '); inspect manually (never touch 8791/8790)"
}
Remove-Item -LiteralPath $pidPath -ErrorAction SilentlyContinue
if ($instance) {
  $instance.status = "stopped"
  $instance.updatedAt = (Get-Date).ToUniversalTime().ToString("o")
  $json = $instance | ConvertTo-Json -Depth 12
  $utf8 = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($instancePath, $json + "`n", $utf8)
}
Write-Host "stopped $stopped isolated process(es); 8791/8790 untouched"
Write-Host "Matrix cleanup (shared/isolated mode; dry-run first): node scripts/p4-cleanup-shared.mjs --homeserver <url> --server-name <name> [--allow-shared-homeserver]"
Write-Host "Cleanup: archive/delete P4_ROOT only after reviewing docs/agent-concurrency-p4-plan.md section 'P4 isolated instance one-click scripts'"
exit 0
