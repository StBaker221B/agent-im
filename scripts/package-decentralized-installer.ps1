param(
  [string]$ServerDir = "dist/decentralized-node",
  [string]$OutDir = "dist"
)
$ErrorActionPreference = "Stop"
$root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
function Resolve-RepoPath([string]$path) {
  if ([System.IO.Path]::IsPathRooted($path)) { return (Resolve-Path -LiteralPath $path).Path }
  return (Resolve-Path -LiteralPath (Join-Path $root $path)).Path
}
$server = Resolve-RepoPath $ServerDir
foreach ($required in @("app\decentralized-node.mjs", "start.cmd", "web\dist\index.html")) {
  if (-not (Test-Path -LiteralPath (Join-Path $server $required))) {
    throw "decentralized package is incomplete: missing $required; run: node scripts/package-decentralized.mjs --out $ServerDir"
  }
}
$dataDir = Join-Path $server "app\data"
$dataFiles = @(Get-ChildItem -LiteralPath $dataDir -Recurse -File -Force -ErrorAction SilentlyContinue)
if ($dataFiles.Count -gt 0) {
  throw "refusing to build installer from a package containing app\data ($($dataFiles.Count) files)"
}
$version = (Get-Content -LiteralPath (Join-Path $root "package.json") -Raw | ConvertFrom-Json).version
$numericVersion = "0.1.0.0"
if ($version -match '^(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?') {
  $patch4 = if ($Matches[4]) { $Matches[4] } else { "0" }
  $numericVersion = "$($Matches[1]).$($Matches[2]).$($Matches[3]).$patch4"
}
$iscc = $null
$command = Get-Command ISCC.exe -ErrorAction SilentlyContinue
if ($command) { $iscc = $command.Source }
if (-not $iscc) {
  foreach ($candidate in @((Join-Path $root "packaging\ISCC.exe"), "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe", "$env:ProgramFiles\Inno Setup 6\ISCC.exe")) {
    if ($candidate -and (Test-Path -LiteralPath $candidate)) { $iscc = $candidate; break }
  }
}
if (-not $iscc) { throw "ISCC.exe (Inno Setup 6) not found; install Inno Setup 6 or run from a repo with packaging\ISCC.exe" }
$outPath = if ([System.IO.Path]::IsPathRooted($OutDir)) { $OutDir } else { Join-Path $root $OutDir }
New-Item -ItemType Directory -Force -Path $outPath | Out-Null
$exe = Join-Path $outPath "agent-im-decentralized-setup.exe"
Remove-Item -LiteralPath $exe -Force -ErrorAction SilentlyContinue
$isccArgs = @("/DServerDir=$server", "/DMyAppVersion=$version", "/DMyAppVersionNumeric=$numericVersion", "/O$outPath", "packaging\agent-im-decentralized.iss")
Push-Location $root
try { & $iscc @isccArgs; $exitCode = $LASTEXITCODE } finally { Pop-Location }
if ($exitCode -ne 0) { throw "ISCC failed with exit code $exitCode" }
if (-not (Test-Path -LiteralPath $exe)) { throw "ISCC reported success but $exe is missing" }
$sizeMb = [math]::Round((Get-Item -LiteralPath $exe).Length / 1MB, 2)
$hash = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash
Write-Host "installer: $exe ($sizeMb MB)"
Write-Host "version:   $version"
Write-Host "sha256:    $hash"
