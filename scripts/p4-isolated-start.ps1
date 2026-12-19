# P4 instance launcher (admin clean shell).
# Modes:
# - isolated ("full"): dedicated loopback homeserver (not 8008), server_name localhost
# - shared ("-AllowSharedHomeserver", NON-ISOLATED): admin-authorized production Tuwunel on 8008,
#   requires matching -ServerName (e.g. wdpc00066.agentim.lan), p4-* namespace, cleanup afterwards
# - "-ServiceOnly": no Matrix/registration/fixtures; health/restart/rollback checks only
# Default is -DryRun (prints plan only; starts nothing, writes nothing).
# Use -Execute to create the P4_ROOT, start the server, and initialize fixtures.
# Never touches 8790/8791 or repository app/data; never prints passwords/tokens.
[CmdletBinding()]
param(
  [string]$RunId = "",
  [int]$Port = 18991,
  [string]$P4Root = "",
  [string]$Worktree = "",
  [ValidateSet("auto", "full", "service-only")]
  [string]$MatrixMode = "auto",
  [string]$Homeserver = "",
  [string]$ServerName = "localhost",
  [string]$RegistrationToken = "",
  [string]$AdminUser = "p4-admin",
  [int]$HealthTimeoutSec = 60,
  [switch]$SkipFixtures,
  [switch]$ReuseExisting,
  [switch]$AllowSharedHomeserver,
  [switch]$ServiceOnly,
  [switch]$DryRun,
  [switch]$Execute,
  [switch]$SelfTest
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

function New-RandomSecret([int]$Bytes = 24) {
  $buffer = New-Object byte[] $Bytes
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try {
    $rng.GetBytes($buffer)
  } finally {
    $rng.Dispose()
  }
  return ([Convert]::ToBase64String($buffer).Replace("+", "-").Replace("/", "_").TrimEnd("="))
}

function Get-PortProblem([int]$Value) {
  if ($Value -lt 1 -or $Value -gt 65535) { return "port must be between 1 and 65535" }
  if ($Value -eq 8790 -or $Value -eq 8791) {
    return "port $Value is a production port; choose an isolated loopback port (e.g. 18991)"
  }
  return $null
}

function Get-RunIdProblem([string]$Value) {
  if ([string]::IsNullOrWhiteSpace($Value)) { return "runId is required" }
  if ($Value -notmatch "^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$") {
    return "runId must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$"
  }
  return $null
}

function Test-PathInside([string]$Child, [string]$Parent) {
  $c = [System.IO.Path]::GetFullPath($Child).TrimEnd("\", "/")
  $p = [System.IO.Path]::GetFullPath($Parent).TrimEnd("\", "/")
  if ($c.Equals($p, [System.StringComparison]::OrdinalIgnoreCase)) { return $true }
  $prefix = $p + [System.IO.Path]::DirectorySeparatorChar
  return $c.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)
}

function Get-P4RootProblem([string]$Value, [string]$WorktreeFull) {
  if ([string]::IsNullOrWhiteSpace($Value)) { return "P4_ROOT is required" }
  $full = [System.IO.Path]::GetFullPath($Value)
  $repoData = Join-Path $WorktreeFull "app\data"
  if (Test-PathInside $full $repoData) {
    return "refusing repository app/data (or a subpath) as P4_ROOT"
  }
  if ($full -eq [System.IO.Path]::GetPathRoot($full)) { return "refusing a drive root as P4_ROOT" }
  return $null
}

function Get-HomeserverProblem([string]$Value, [bool]$AllowShared = $false) {
  if ([string]::IsNullOrWhiteSpace($Value)) { return "homeserver URL is required for Matrix modes" }
  $uri = $null
  try { $uri = [Uri]$Value } catch { return "invalid homeserver URL" }
  if ($uri.Scheme -ne "http" -and $uri.Scheme -ne "https") { return "homeserver must be http(s)" }
  if ($uri.UserInfo) { return "homeserver URL must not contain credentials" }
  $hostName = $uri.Host.ToLowerInvariant()
  $loopback = @("127.0.0.1", "localhost", "::1", "[::1]")
  if ($loopback -notcontains $hostName) { return "homeserver must be loopback for P4" }
  $effectivePort = $uri.Port
  if ($effectivePort -eq 8790 -or $effectivePort -eq 8791) {
    return "homeserver port $effectivePort is a production app port"
  }
  if ($effectivePort -eq 8008) {
    if (-not $AllowShared) {
      return "homeserver port 8008 is the production Matrix server (Tuwunel); isolated mode uses a dedicated loopback port (e.g. 18008) + server_name localhost. If admin explicitly authorized shared production Tuwunel, add -AllowSharedHomeserver -ServerName <actual server_name> (NON-ISOLATED; p4-* namespace only)"
    }
    return $null
  }
  return $null
}

function Get-HomeserverServerName([string]$HomeserverUrl) {
  $errors = @()
  foreach ($probePath in @("/_matrix/key/v2/server", "/_synapse/admin/v1/server_version")) {
    try {
      $doc = Invoke-RestMethod -Uri ($HomeserverUrl + $probePath) -Method Get -TimeoutSec 5
      $name = [string]$doc.server_name
      if (-not [string]::IsNullOrWhiteSpace($name)) { return @{ serverName = $name; error = $null } }
      $errors += "$probePath returned no server_name"
    } catch {
      $errors += "$probePath failed: $($_.Exception.Message)"
    }
  }
  return @{ serverName = $null; error = ($errors -join "; ") }
}

function Get-HomeserverPreflightProblem([string]$HomeserverUrl, [string]$ExpectedServerName, [bool]$AllowShared = $false) {
  $probe = Get-HomeserverServerName $HomeserverUrl
  $actual = [string]$probe.serverName
  if ([string]::IsNullOrWhiteSpace($actual)) {
    $hint = "Query it manually with: curl -s $HomeserverUrl/_matrix/key/v2/server (or /_synapse/admin/v1/server_version)"
    return "cannot verify homeserver server_name before registration ($($probe.error)); refusing before user registration. $hint"
  }
  if ($actual -ne $ExpectedServerName) {
    $hint = "Actual server_name is '$actual'; query with: curl -s $HomeserverUrl/_matrix/key/v2/server"
    if ($AllowShared) {
      return "homeserver server_name '$actual' does not match -ServerName '$ExpectedServerName' (shared mode requires -ServerName $actual); refusing before user registration. $hint"
    }
    return "homeserver server_name '$actual' does not match -ServerName '$ExpectedServerName'; refusing before user registration. $hint"
  }
  if ($AllowShared) {
    Write-Host "WARNING: SHARED HOMESERVER MODE (NON-ISOLATED): $HomeserverUrl server_name=$actual; P4 Matrix identities/rooms use p4-* namespace and must be cleaned after tests."
  }
  return $null
}

function Write-PrivateFileAcl([string]$Path) {
  try {
    if ($env:OS -eq "Windows_NT") {
      $user = if ($env:USERNAME) { $env:USERNAME } else { [System.Security.Principal.WindowsIdentity]::GetCurrent().Name }
      & icacls.exe $Path /inheritance:r /grant:r "$($user):(F)" | Out-Null
    }
  } catch {
    # ACL tightening is best-effort on non-standard filesystems; never print contents.
  }
}

function Write-JsonFile([string]$Path, $Object) {
  $json = $Object | ConvertTo-Json -Depth 12
  $utf8 = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($Path, $json + "`n", $utf8)
}

function Set-IsolatedEnvironment([System.Collections.Specialized.OrderedDictionary]$Values) {
  $keys = @([System.Environment]::GetEnvironmentVariables().Keys)
  foreach ($key in $keys) {
    $name = [string]$key
    $remove = $false
    if ($name.StartsWith("AGENT_IM_", [System.StringComparison]::OrdinalIgnoreCase)) { $remove = $true }
    if ($name -in @("CLAUDECODE", "CLAUDE_PID", "CLAUDE_AGENT_SDK_VERSION", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_EXECPATH")) { $remove = $true }
    if ($name.StartsWith("CLAUDE_CODE_", [System.StringComparison]::OrdinalIgnoreCase)) { $remove = $true }
    if ($name -in @("ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL")) {
      $v = [string]([System.Environment]::GetEnvironmentVariable($name))
      if ($v -match "\[[^\]]*\]") { $remove = $true }
    }
    if ($remove) { Remove-Item -Path ("Env:" + $name) -ErrorAction SilentlyContinue }
  }
  foreach ($entry in $Values.GetEnumerator()) {
    Set-Item -Path ("Env:" + $entry.Key) -Value ([string]$entry.Value)
  }
}

function Invoke-Api([string]$BaseUrl, [string]$Method, [string]$Path, [string]$Token, $Body) {
  $headers = @{ Accept = "application/json" }
  if ($Token) { $headers["Authorization"] = "Bearer $Token" }
  $params = @{
    Uri = "$BaseUrl$Path"
    Method = $Method
    Headers = $headers
    TimeoutSec = 20
    ErrorAction = "Stop"
  }
  if ($null -ne $Body) {
    $params["ContentType"] = "application/json; charset=utf-8"
    $params["Body"] = ($Body | ConvertTo-Json -Depth 12 -Compress)
  }
  try {
    return Invoke-RestMethod @params
  } catch {
    $status = $null
    if ($_.Exception.Response -and $_.Exception.Response.StatusCode) {
      $status = [int]$_.Exception.Response.StatusCode
    }
    throw "API $Method $Path failed (HTTP $status): $($_.Exception.Message)"
  }
}

function Resolve-Worktree([string]$Value) {
  if (-not [string]::IsNullOrWhiteSpace($Value)) { return [System.IO.Path]::GetFullPath($Value) }
  return [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot ".."))
}

function Show-Plan(
  [string]$RunIdValue,
  [int]$PortValue,
  [string]$P4RootValue,
  [string]$WorktreeValue,
  [string]$EffectiveMode,
  [string]$HomeserverValue,
  [string]$BaseUrlValue,
  [string]$DataDirValue,
  [bool]$SkipFixturesValue,
  [int]$TimeoutValue
) {
  $dataDir = Join-Path $P4RootValue "data"
  $secretsPath = Join-Path $P4RootValue "secrets.local.json"
  Write-Host "P4 isolated instance plan (dry-run; nothing started or written)"
  Write-Host "runId: $RunIdValue"
  Write-Host "port: $PortValue"
  Write-Host "P4_ROOT: $P4RootValue"
  Write-Host "dataDir: $DataDirValue"
  Write-Host "worktree: $WorktreeValue"
  if ($EffectiveMode -eq "shared") {
    Write-Host "matrixMode: shared (WARNING: NON-ISOLATED - authorized shared production homeserver relay)"
    Write-Host "homeserver: $HomeserverValue (registration token from parameter/env; never printed)"
    Write-Host "WARNING: SHARED HOMESERVER MODE: Matrix identities/history are on the production homeserver; business dataDir/workspace/parallelism remain isolated. Use only p4-* users/rooms and run cleanup after tests."
    Write-Host "steps: init-instance -> start app/server.mjs -> health poll -> fixtures via admin API (p4-* namespace)"
  } elseif ($EffectiveMode -eq "full") {
    Write-Host "matrixMode: full (isolated homeserver)"
    Write-Host "homeserver: $HomeserverValue (registration token from parameter/env; never printed)"
    Write-Host "steps: init-instance -> start app/server.mjs -> health poll -> fixtures via admin API"
  } else {
    Write-Host "matrixMode: service-only"
    Write-Host "homeserver: none (service-only; M1-M6 need Matrix/fixtures or manual work)"
    Write-Host "steps: service-only minimal state -> start app/server.mjs -> health poll -> fixtures SKIP (no Matrix registration)"
  }
  Write-Host "required isolated env:"
  foreach ($line in @(
    "AGENT_IM_HOST=127.0.0.1", "PORT=$PortValue", "AGENT_IM_DATA_DIR=$DataDirValue", "AGENT_IM_BUS=1",
    "AGENT_IM_WEB_DIST=$(Join-Path $WorktreeValue 'web\dist')", "AGENT_IM_AUTH=enabled", "AGENT_IM_SECRETS=enabled",
    "AGENT_IM_NODE_DISCOVERY=disabled", "AGENT_IM_NODE_ENDPOINT=$BaseUrlValue", "AGENT_IM_PEER_PING_MS=0",
    "AGENT_IM_AGENT_SELF_CHECK_MS=0", "AGENT_IM_AGENT_PARALLELISM=2", "AGENT_IM_NODE_PARALLELISM=2",
    "AGENT_IM_LANE_SCHEDULER=production", "AGENT_IM_SHARED_MEMORY=1", "AGENT_IM_REQUIRE_TOOL_GATE=1",
    "AGENT_IM_WRITE_RATE_LIMIT=1000"
  )) { Write-Host "  $line" }
  Write-Host "env sanitization: strips all AGENT_IM_* (re-added explicit isolated set), CLAUDE session vars, bracketed model aliases"
  Write-Host "generated credentials: written only on -Execute to $secretsPath (ACL restricted; never printed)"
  Write-Host "markers: $(Join-Path $DataDirValue 'agents\p4-agent-a\workspace\p4-marker-a.txt'), $(Join-Path $DataDirValue 'agents\p4-agent-b\workspace\p4-marker-b.txt')"
  if ($SkipFixturesValue) {
    Write-Host "fixtures: SKIP (-SkipFixtures)"
  } elseif ($EffectiveMode -eq "full" -or $EffectiveMode -eq "shared") {
    Write-Host "fixtures: p4-human (member), p4-agent-a (claude, coder, toolsMode=template, fullAccess=false, toolGate=true), p4-agent-b (codex optional), rooms p4-room-a/b/c via admin API"
  } else {
    Write-Host "fixtures: SKIP in service-only mode; M1-M6 require Matrix fixtures or manual setup"
  }
  Write-Host "health poll: ${BaseUrlValue}/api/health until ok===true, running===true, parallelism.featureState===p3_production, laneScheduler.effectiveMode===production (timeout ${TimeoutValue}s)"
  Write-Host "next (after -Execute): load AGENT_IM_P4_USER/PASSWORD from $secretsPath without printing, then run:"
  Write-Host "  node scripts/parallel-live-verify.mjs --live --base $BaseUrlValue --data-dir `"$DataDirValue`" --agents p4-agent-a --phase pre --raw-sentinels `"RAW-A-$RunIdValue,RAW-C-$RunIdValue`" --out docs/design/p4-evidence/$RunIdValue/pre.json"
}

# ---- resolve and validate -------------------------------------------------
$worktreeFull = Resolve-Worktree $Worktree
$serverPath = Join-Path $worktreeFull "app\server.mjs"
$webDist = Join-Path $worktreeFull "web\dist"
$initScript = Join-Path $worktreeFull "scripts\init-instance.mjs"

if ($SelfTest) {
  $fails = @()
  if (-not (Get-PortProblem 8791)) { $fails += "port 8791 was not refused" }
  if (-not (Get-PortProblem 8790)) { $fails += "port 8790 was not refused" }
  if (Get-PortProblem 18991) { $fails += "port 18991 was rejected" }
  if (-not (Get-RunIdProblem "../bad")) { $fails += "bad runId was not refused" }
  if (Get-RunIdProblem "p4-test") { $fails += "valid runId was rejected" }
  if (-not (Get-P4RootProblem (Join-Path $worktreeFull "app\data") $worktreeFull)) { $fails += "app/data was not refused" }
  if (-not (Get-P4RootProblem (Join-Path $worktreeFull "app\data\p4") $worktreeFull)) { $fails += "app/data subpath was not refused" }
  if (Get-P4RootProblem (Join-Path $env:TEMP "agent-im-p4-selftest") $worktreeFull) { $fails += "temp P4_ROOT was rejected" }
  if (-not (Get-HomeserverProblem "http://example.com:18008")) { $fails += "non-loopback homeserver was not refused" }
  if (-not (Get-HomeserverProblem "http://127.0.0.1:8791")) { $fails += "homeserver production app port was not refused" }
  if (-not (Get-HomeserverProblem "http://127.0.0.1:8008")) { $fails += "homeserver production Matrix port 8008 was not refused in isolated mode" }
  if (Get-HomeserverProblem "http://127.0.0.1:8008" $true) { $fails += "shared mode with -AllowSharedHomeserver was rejected" }
  if (Get-HomeserverProblem "http://127.0.0.1:18008") { $fails += "valid isolated loopback homeserver port 18008 was rejected" }
  if (-not (Get-P4RootProblem "" $worktreeFull)) { $fails += "empty P4_ROOT was not refused" }
  if ($fails.Count -gt 0) {
    foreach ($item in $fails) { Write-Host "FAIL: $item" }
    Write-Host "SELFTEST FAIL ($($fails.Count))"
    exit 1
  }
  Write-Host "PASS selftest port rejects 8790/8791 and accepts 18991"
  Write-Host "PASS selftest runId validation"
  Write-Host "PASS selftest P4_ROOT rejects app/data and app/data subpaths"
  Write-Host "PASS selftest homeserver loopback/production-port validation"
  Write-Host "PASS selftest no credentials are generated or printed in dry-run/selftest"
  Write-Host "SELFTEST PASS"
  exit 0
}

if ([string]::IsNullOrWhiteSpace($RunId)) {
  $RunId = "p4-" + (Get-Date -Format "yyyyMMdd-HHmmss")
}
$runProblem = Get-RunIdProblem $RunId
if ($runProblem) { Refuse $runProblem }
$portProblem = Get-PortProblem $Port
if ($portProblem) { Refuse $portProblem }
if ([string]::IsNullOrWhiteSpace($P4Root)) {
  $P4Root = Join-Path $env:TEMP ("agent-im-p4-" + $RunId)
}
$P4RootFull = [System.IO.Path]::GetFullPath($P4Root)
$rootProblem = Get-P4RootProblem $P4RootFull $worktreeFull
if ($rootProblem) { Refuse $rootProblem }

if (-not (Test-Path -LiteralPath $serverPath)) { Fail "server entry not found: $serverPath" }
if (-not (Test-Path -LiteralPath $webDist)) { Fail "web dist not found: $webDist" }
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) { Fail "node executable not found in PATH" }
$node = $nodeCmd.Source

if ([string]::IsNullOrWhiteSpace($Homeserver)) { $Homeserver = [string]$env:AGENT_IM_P4_HOMESERVER }
if ([string]::IsNullOrWhiteSpace($RegistrationToken)) { $RegistrationToken = [string]$env:AGENT_IM_P4_MATRIX_TOKEN }
if ($Homeserver) { $Homeserver = $Homeserver.TrimEnd("/") }

if ($ServiceOnly.IsPresent) {
  if ($MatrixMode -ne "auto" -and $MatrixMode -ne "service-only") {
    Refuse "-ServiceOnly cannot be combined with -MatrixMode $MatrixMode"
  }
  if ($AllowSharedHomeserver.IsPresent) {
    Refuse "-ServiceOnly cannot be combined with -AllowSharedHomeserver"
  }
  if (-not [string]::IsNullOrWhiteSpace($Homeserver)) {
    Refuse "-ServiceOnly cannot be combined with -Homeserver / AGENT_IM_P4_HOMESERVER"
  }
}

$effectiveMatrixMode = $MatrixMode
if ($ServiceOnly.IsPresent) {
  $effectiveMatrixMode = "service-only"
} elseif ($AllowSharedHomeserver.IsPresent) {
  if ($MatrixMode -eq "service-only") { Refuse "-MatrixMode service-only cannot be combined with -AllowSharedHomeserver" }
  $effectiveMatrixMode = "shared"
} elseif ($MatrixMode -eq "auto") {
  if ($Homeserver) { $effectiveMatrixMode = "full" } else { $effectiveMatrixMode = "service-only" }
} elseif ($MatrixMode -eq "service-only") {
  $effectiveMatrixMode = "service-only"
} else {
  $effectiveMatrixMode = "full"
}
$usesMatrix = $effectiveMatrixMode -eq "full" -or $effectiveMatrixMode -eq "shared"
if ($usesMatrix) {
  $hsProblem = Get-HomeserverProblem $Homeserver $AllowSharedHomeserver.IsPresent
  if ($hsProblem) { Refuse $hsProblem }
  if ($effectiveMatrixMode -eq "shared" -and $ServerName -eq "localhost") {
    Refuse "shared homeserver mode requires -ServerName matching the actual homeserver server_name (e.g. wdpc00066.agentim.lan), not localhost"
  }
  if ([string]::IsNullOrWhiteSpace($RegistrationToken)) {
    Refuse "Matrix mode ($effectiveMatrixMode) requires -RegistrationToken or AGENT_IM_P4_MATRIX_TOKEN"
  }
  if (-not (Test-Path -LiteralPath $initScript)) { Fail "init script not found: $initScript" }
}
if ($AdminUser -notmatch "^[a-z0-9][a-z0-9._-]{1,31}$") {
  Refuse "AdminUser must match ^[a-z0-9][a-z0-9._-]{1,31}$"
}

$baseUrl = "http://127.0.0.1:$Port"
$dataDir = Join-Path $P4RootFull "data"
$serverOut = Join-Path $P4RootFull "server.log"
$serverErr = Join-Path $P4RootFull "server.err.log"
$pidPath = Join-Path $P4RootFull "server.pid"
$instancePath = Join-Path $P4RootFull "instance.json"
$fixturesPath = Join-Path $P4RootFull "fixtures.json"
$secretsPath = Join-Path $P4RootFull "secrets.local.json"
$doExecute = $Execute.IsPresent -and -not $DryRun.IsPresent

Show-Plan -RunIdValue $RunId -PortValue $Port -P4RootValue $P4RootFull -WorktreeValue $worktreeFull -EffectiveMode $effectiveMatrixMode -HomeserverValue $Homeserver -BaseUrlValue $baseUrl -DataDirValue $dataDir -SkipFixturesValue $SkipFixtures.IsPresent -TimeoutValue $HealthTimeoutSec
if (-not $doExecute) {
  Write-Host "DRY-RUN complete; pass -Execute to start the isolated instance."
  exit 0
}
if ($usesMatrix) {
  $preflightProblem = Get-HomeserverPreflightProblem $Homeserver $ServerName $AllowSharedHomeserver.IsPresent
  if ($preflightProblem) { Refuse $preflightProblem }
}

# ---- execute --------------------------------------------------------------
if ((Test-Path -LiteralPath $P4RootFull) -and -not $ReuseExisting) {
  $existing = @(Get-ChildItem -LiteralPath $P4RootFull -Force -ErrorAction SilentlyContinue)
  if ($existing.Count -gt 0) {
    Refuse "P4_ROOT exists and is not empty: $P4RootFull; choose a new -RunId or clean it deliberately"
  }
}
New-Item -ItemType Directory -Path $P4RootFull -Force | Out-Null

$adminPassword = New-RandomSecret 24
$humanPassword = New-RandomSecret 24
$humanUsername = "p4-human"
$secretRecord = [ordered]@{
  runId = $RunId
  baseUrl = $baseUrl
  adminUsername = $AdminUser
  adminPassword = $adminPassword
  p4HumanUsername = $humanUsername
  p4HumanPassword = $humanPassword
}
Write-JsonFile $secretsPath $secretRecord
Write-PrivateFileAcl $secretsPath

$isolatedEnv = [ordered]@{
  AGENT_IM_HOST = "127.0.0.1"
  PORT = "$Port"
  AGENT_IM_DATA_DIR = $dataDir
  AGENT_IM_BUS = "1"
  AGENT_IM_WEB_DIST = $webDist
  AGENT_IM_AUTH = "enabled"
  AGENT_IM_SECRETS = "enabled"
  AGENT_IM_NODE_DISCOVERY = "disabled"
  AGENT_IM_NODE_ENDPOINT = $baseUrl
  AGENT_IM_PEER_PING_MS = "0"
  AGENT_IM_AGENT_SELF_CHECK_MS = "0"
  AGENT_IM_AGENT_PARALLELISM = "2"
  AGENT_IM_NODE_PARALLELISM = "2"
  AGENT_IM_LANE_SCHEDULER = "production"
  AGENT_IM_SHARED_MEMORY = "1"
  AGENT_IM_REQUIRE_TOOL_GATE = "1"
  AGENT_IM_WRITE_RATE_LIMIT = "1000"
}

if ($usesMatrix) {
  if (Test-Path -LiteralPath (Join-Path $dataDir "state.json")) {
    if (-not $ReuseExisting) { Refuse "state.json already exists under $dataDir; use a fresh P4_ROOT" }
  } else {
    Set-IsolatedEnvironment $isolatedEnv
    $env:AGENT_IM_HOMESERVER = $Homeserver
    $env:AGENT_IM_SERVER_NAME = $ServerName
    $env:AGENT_IM_USERNAME = $AdminUser
    $env:AGENT_IM_PASSWORD = $adminPassword
    $env:AGENT_IM_REGISTRATION_TOKEN = $RegistrationToken
    $env:AGENT_IM_OUT = $dataDir
    $initLog = Join-Path $P4RootFull "init-instance.log"
    & $node $initScript *> $initLog
    $initCode = $LASTEXITCODE
    if ($initCode -ne 0 -or -not (Test-Path -LiteralPath (Join-Path $dataDir "state.json"))) {
      Fail "init-instance failed (exit $initCode); inspect $initLog and stop with scripts/p4-isolated-stop.ps1 -RunId $RunId -Execute"
    }
    Write-Host "init-instance finished; isolated state created at $dataDir"
  }
} else {
  New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
  $fixtureSecrets = [ordered]@{
    version = 1
    secrets = [ordered]@{
      "human.accessToken" = "p4-service-only-placeholder-token"
      "human.password" = (New-RandomSecret 18)
    }
  }
  Write-JsonFile (Join-Path $dataDir "secrets.json") $fixtureSecrets
  Write-PrivateFileAcl (Join-Path $dataDir "secrets.json")
  $fixtureState = [ordered]@{
    version = 1
    createdAt = (Get-Date).ToUniversalTime().ToString("o")
    homeserver = "http://127.0.0.1:9"
    serverName = $ServerName
    human = [ordered]@{
      id = "@p4-admin:localhost"
      name = $AdminUser
      displayName = "P4 Admin"
      tenantId = "default"
      secrets = [ordered]@{ accessToken = "human.accessToken"; password = "human.password" }
    }
    agents = @()
    rooms = @()
    policy = [ordered]@{}
    registrationTokenRef = $null
    workspaces = @()
    teams = @()
  }
  Write-JsonFile (Join-Path $dataDir "state.json") $fixtureState
  Write-Host "service-only minimal isolated state created at $dataDir (no Matrix homeserver)"
}

foreach ($agentName in @("p4-agent-a", "p4-agent-b")) {
  $workspace = Join-Path $dataDir ("agents\" + $agentName + "\workspace")
  New-Item -ItemType Directory -Path $workspace -Force | Out-Null
  $marker = Join-Path $workspace ("p4-marker-" + $agentName.Substring($agentName.Length - 1) + ".txt")
  $markerText = "P4 isolated marker runId=$RunId agent=$agentName workspace=$workspace`n"
  $utf8 = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($marker, $markerText, $utf8)
}

Set-IsolatedEnvironment $isolatedEnv
if ($effectiveMatrixMode -eq "service-only") {
  $env:AGENT_IM_ADMIN_USER = $AdminUser
  $env:AGENT_IM_ADMIN_PASSWORD = $adminPassword
}
Write-Host "starting isolated server: node $serverPath (logs: $serverOut / $serverErr)"
$proc = Start-Process -FilePath $node -ArgumentList ("`"" + $serverPath + "`"") -WorkingDirectory $worktreeFull -RedirectStandardOutput $serverOut -RedirectStandardError $serverErr -PassThru -WindowStyle Hidden
$serverPid = $proc.Id
$utf8 = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($pidPath, "$serverPid`n", $utf8)
$instanceRecord = [ordered]@{
  runId = $RunId
  port = $Port
  baseUrl = $baseUrl
  p4Root = $P4RootFull
  dataDir = $dataDir
  worktree = $worktreeFull
  pid = $serverPid
  matrixMode = $effectiveMatrixMode
  sharedHomeserver = ($effectiveMatrixMode -eq "shared")
  homeserver = if ($usesMatrix) { $Homeserver } else { $null }
  startedAt = (Get-Date).ToUniversalTime().ToString("o")
  status = "starting"
  fixtures = "pending"
}
Write-JsonFile $instancePath $instanceRecord

$deadline = (Get-Date).AddSeconds($HealthTimeoutSec)
$health = $null
$lastHealthError = ""
while ((Get-Date) -lt $deadline) {
  if ($proc.HasExited) { break }
  try {
    $candidate = Invoke-RestMethod -Uri ($baseUrl + "/api/health") -Method Get -TimeoutSec 2
    if ($candidate.ok -eq $true -and $candidate.running -eq $true -and $candidate.parallelism.featureState -eq "p3_production" -and $candidate.laneScheduler.effectiveMode -eq "production") {
      $health = $candidate
      break
    }
    $lastHealthError = "health not ready: ok=$($candidate.ok) running=$($candidate.running) featureState=$($candidate.parallelism.featureState) effectiveMode=$($candidate.laneScheduler.effectiveMode) blockedReason=$($candidate.laneScheduler.blockedReason) missing=$(@($candidate.laneScheduler.missing) -join ',')"
  } catch {
    $lastHealthError = $_.Exception.Message
  }
  Start-Sleep -Milliseconds 500
}

if (-not $health) {
  Write-Host "HEALTH FAILED after start: $lastHealthError"
  Write-Host "pid=$serverPid (recorded in $pidPath); logs: $serverOut ; $serverErr"
  Write-Host "Diagnostics: stop with scripts/p4-isolated-stop.ps1 -RunId $RunId -Execute; inspect logs; do not touch 8791."
  exit 1
}

Write-Host "health OK: ok=$($health.ok) running=$($health.running) featureState=$($health.parallelism.featureState) effectiveMode=$($health.laneScheduler.effectiveMode) effectiveParallelism=$($health.laneScheduler.effectiveParallelism)"

$warnings = @()
$fixtureSummary = $null
$agentsArg = ""
if (-not $usesMatrix) {
  $warnings += "service-only: no Matrix homeserver; p4-human/agents/rooms fixtures and M1-M6 require Matrix mode or manual setup"
  $warnings += "service-only: M7 local tests do not require this instance; P4-T2 rollback needs M1-M6 state"
} elseif ($SkipFixtures) {
  $warnings += "fixtures skipped by -SkipFixtures"
} else {
  try {
    $adminLogin = Invoke-Api $baseUrl "POST" "/api/auth/login" $null @{ username = $AdminUser; password = $adminPassword }
    $adminToken = [string]$adminLogin.token
    if (-not $adminToken) { throw "admin login returned no token" }

    $humanResponse = Invoke-Api $baseUrl "POST" "/api/users" $adminToken @{
      username = $humanUsername
      displayName = "P4 Human"
      password = $humanPassword
      role = "member"
      tenantId = "default"
    }
    $humanUserId = [string]$humanResponse.user.id

    $humanLogin = Invoke-Api $baseUrl "POST" "/api/auth/login" $null @{ username = $humanUsername; password = $humanPassword }
    $humanToken = [string]$humanLogin.token
    if (-not $humanToken) { throw "p4-human login returned no token" }

    $workspaceA = Join-Path $dataDir "agents\p4-agent-a\workspace"
    $workspaceB = Join-Path $dataDir "agents\p4-agent-b\workspace"
    $agentA = Invoke-Api $baseUrl "POST" "/api/agents" $adminToken @{
      username = "p4-agent-a"
      displayName = "P4 Agent A"
      runtime = "claude"
      parallelism = 2
      templateId = "coder"
      roles = @("coder")
      toolsMode = "template"
      fullAccess = $false
      toolGate = $true
      visibility = "public"
      cwd = $workspaceA
      systemPrompt = "P4 isolated fixture agent A. Follow only the P4 verification instructions in this isolated instance."
    }
    $agentAId = [string]$agentA.id
    if (-not $agentAId) { throw "p4-agent-a creation returned no id" }

    $agentBId = $null
    try {
      $agentB = Invoke-Api $baseUrl "POST" "/api/agents" $adminToken @{
        username = "p4-agent-b"
        displayName = "P4 Agent B"
        runtime = "codex"
        parallelism = 2
        templateId = "coder"
        roles = @("coder")
        toolsMode = "template"
        fullAccess = $false
        toolGate = $true
        visibility = "public"
        cwd = $workspaceB
        systemPrompt = "P4 isolated fixture agent B. Follow only the P4 verification instructions in this isolated instance."
      }
      $agentBId = [string]$agentB.id
    } catch {
      $warnings += "p4-agent-b SKIP: $($_.Exception.Message)"
    }

    $rooms = [ordered]@{}
    foreach ($roomName in @("p4-room-a", "p4-room-b", "p4-room-c")) {
      $roomBody = @{
        kind = "group"
        name = $roomName
        agentIds = @($agentAId)
        speakingMode = "lead"
      }
      $roomResponse = Invoke-Api $baseUrl "POST" "/api/rooms" $humanToken $roomBody
      $roomId = [string]$roomResponse.room.id
      if (-not $roomId) { throw "room $roomName creation returned no id" }
      $rooms[$roomName] = $roomId
    }

    $agentsArg = if ($agentBId) { "$agentAId,$agentBId" } else { $agentAId }
    $fixtureSummary = [ordered]@{
      status = "created"
      p4Human = [ordered]@{ username = $humanUsername; id = $humanUserId }
      agents = [ordered]@{ "p4-agent-a" = $agentAId; "p4-agent-b" = $agentBId }
      rooms = $rooms
      markers = @(
        (Join-Path $dataDir "agents\p4-agent-a\workspace\p4-marker-a.txt"),
        (Join-Path $dataDir "agents\p4-agent-b\workspace\p4-marker-b.txt")
      )
    }
  } catch {
    Write-Host "FIXTURE INIT FAILED: $($_.Exception.Message)"
    Write-Host "Server is running at $baseUrl (pid $serverPid); stop with scripts/p4-isolated-stop.ps1 -RunId $RunId -Execute"
    exit 1
  }
}

$fixtureRecord = if ($fixtureSummary) { $fixtureSummary } else {
  [ordered]@{
    status = $(if ($usesMatrix) { "skipped" } else { "service-only-skipped" })
    warnings = $warnings
  }
}
if ($fixtureRecord.Contains("warnings") -and $warnings.Count -gt 0) {
  $fixtureRecord["warnings"] = $warnings
} elseif ($fixtureSummary) {
  $fixtureRecord["warnings"] = $warnings
}
Write-JsonFile $fixturesPath $fixtureRecord

$instanceRecord["status"] = "running"
$instanceRecord["fixtures"] = $fixtureRecord.status
$instanceRecord["updatedAt"] = (Get-Date).ToUniversalTime().ToString("o")
Write-JsonFile $instancePath $instanceRecord

if (-not $agentsArg) {
  $agentsArg = "p4-agent-a"
}
$preOut = "docs/design/p4-evidence/$RunId/pre.json"
$preCommand = "node scripts/parallel-live-verify.mjs --live --base $baseUrl --data-dir `"$dataDir`" --agents `"$agentsArg`" --phase pre --raw-sentinels `"RAW-A-$RunId,RAW-C-$RunId`" --out $preOut"

Write-Host "P4 isolated instance READY runId=$RunId url=$baseUrl pid=$serverPid"
Write-Host "P4_ROOT=$P4RootFull"
Write-Host "matrixMode=$effectiveMatrixMode"
if ($effectiveMatrixMode -eq "shared") {
  Write-Host "WARNING: SHARED HOMESERVER MODE (NON-ISOLATED): Matrix users/rooms were created with p4-* prefix on $Homeserver ($ServerName); clean them after tests."
}
Write-Host "credentials file (not printed): $secretsPath"
if ($warnings.Count -gt 0) {
  foreach ($warning in $warnings) { Write-Host "WARN: $warning" }
}
Write-Host "Next steps (load credentials from the file without echoing them, then run the verifier):"
Write-Host ("  `$sec = Get-Content -LiteralPath '" + $secretsPath + "' -Raw | ConvertFrom-Json")
Write-Host "  `$env:AGENT_IM_P4_USER = `$sec.p4HumanUsername"
Write-Host "  `$env:AGENT_IM_P4_PASSWORD = `$sec.p4HumanPassword"
Write-Host "  $preCommand"
Write-Host "Stop (only this isolated PID tree): powershell -NoProfile -ExecutionPolicy Bypass -File scripts/p4-isolated-stop.ps1 -RunId $RunId -Execute"
if ($usesMatrix) {
  Write-Host "Cleanup after tests (dry-run first; then add --execute --confirm-cleanup):"
  $sharedFlag = if ($effectiveMatrixMode -eq "shared") { " --allow-shared-homeserver" } else { "" }
  Write-Host "  node scripts/p4-cleanup-shared.mjs --homeserver $Homeserver --server-name ${ServerName}${sharedFlag}"
  Write-Host "  (requires AGENT_IM_P4_MATRIX_ADMIN_TOKEN or AGENT_IM_P4_MATRIX_ADMIN_USER/PASSWORD; only p4-* targets; never prints secrets)"
}
Write-Host "Cleanup/archive instructions: docs/agent-concurrency-p4-plan.md section 'P4 isolated instance one-click scripts'"
exit 0
