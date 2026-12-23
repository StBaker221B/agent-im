param(
  [string]$ServerDir = "dist\matrix-node",
  [string]$OutDir = "dist"
)
$ErrorActionPreference = "Stop"
$root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path

function Resolve-RepoPath([string]$path) {
  if ([System.IO.Path]::IsPathRooted($path)) {
    return (Resolve-Path -LiteralPath $path).Path
  }
  return (Resolve-Path -LiteralPath (Join-Path $root $path)).Path
}

try {
  $server = Resolve-RepoPath $ServerDir
} catch {
  throw "matrix package not found: $ServerDir; run: node scripts/package-matrix.mjs --out $ServerDir"
}
foreach ($required in @("app\server.mjs", "app\matrix-launcher.mjs", "app\init-instance.mjs", "runtime\node.exe", "runtime\tuwunel-rootfs.tar.gz", "start.cmd", "start-hidden.vbs", "stop.cmd", "web\dist\index.html")) {
  if (-not (Test-Path -LiteralPath (Join-Path $server $required))) {
    throw "matrix package is incomplete: missing $(Join-Path $server $required)"
  }
}

$dataDir = Join-Path $server "app\data"
$dataFiles = @(Get-ChildItem -LiteralPath $dataDir -Recurse -File -Force -ErrorAction SilentlyContinue)
if ($dataFiles.Count -gt 0) {
  throw "refusing to build an installer from a package containing app\data ($($dataFiles.Count) files); use a clean matrix package"
}

$version = (Get-Content -LiteralPath (Join-Path $root "package.json") -Raw | ConvertFrom-Json).version
$manifest = Join-Path $server "package-manifest.json"
if (Test-Path -LiteralPath $manifest) {
  $manifestVersion = (Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json).version
  if ($manifestVersion) { $version = $manifestVersion }
}
$numericVersion = "0.1.0.0"
if ($version -match '^(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?') {
  $patch4 = if ($Matches[4]) { $Matches[4] } else { "0" }
  $numericVersion = "$($Matches[1]).$($Matches[2]).$($Matches[3]).$patch4"
}

$iscc = $null
$command = Get-Command ISCC.exe -ErrorAction SilentlyContinue
if ($command) { $iscc = $command.Source }
if (-not $iscc) {
  $candidates = @()
  foreach ($base in @(${env:ProgramFiles(x86)}, $env:ProgramFiles, (Join-Path $env:LOCALAPPDATA "Programs"))) {
    if ($base) { $candidates += Join-Path $base "Inno Setup 6\ISCC.exe" }
  }
  $iscc = $candidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
}
if (-not $iscc) {
  throw "Inno Setup 6 (ISCC.exe) not found."
}

$outPath = if ([System.IO.Path]::IsPathRooted($OutDir)) { $OutDir } else { Join-Path $root $OutDir }
New-Item -ItemType Directory -Force -Path $outPath | Out-Null
$exe = Join-Path $outPath "agent-im-matrix-setup.exe"
Remove-Item -LiteralPath $exe -Force -ErrorAction SilentlyContinue

Push-Location $root
try {
  & $iscc "/DServerDir=$server" "/DMyAppVersion=$version" "/DMyAppVersionNumeric=$numericVersion" "/O$outPath" "packaging\agent-im-matrix.iss"
  $exitCode = $LASTEXITCODE
} finally {
  Pop-Location
}
if ($exitCode -ne 0) { throw "ISCC failed with exit code $exitCode" }
if (-not (Test-Path -LiteralPath $exe)) { throw "ISCC reported success but $exe is missing" }

$sizeMb = [math]::Round((Get-Item -LiteralPath $exe).Length / 1MB, 2)
$hash = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash
Write-Host ""
Write-Host "installer: $exe ($sizeMb MB)"
Write-Host "version:   $version"
Write-Host "includes:  bundled Node + Agent IM Matrix + web/dist + Tuwunel WSL2 rootfs"
Write-Host "sha256:    $hash"
Write-Host "unsigned:  no code-signing certificate is applied"
