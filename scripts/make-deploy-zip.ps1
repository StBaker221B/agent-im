param(
  [string]$ServerDir = "dist\server-final",
  [string]$HostDir = "dist\host-final",
  [string]$DataDir = "app\data",
  [string]$Out = "",
  [switch]$IncludeData,
  [switch]$IncludeHost,
  [switch]$Force
)

# Build a portable deployment zip from dist\server-deploy (and optionally
# dist\host-deploy). app\data is EXCLUDED by default because it contains
# Matrix tokens, password hashes, and secrets.json. Pass -IncludeData to embed
# the current data directory (and stop the app first). The zip and its
# .sha256 stay under dist\, which is gitignored.

$ErrorActionPreference = "Stop"
$root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path

function Resolve-RepoPath([string]$path) {
  if ([System.IO.Path]::IsPathRooted($path)) {
    return (Resolve-Path -LiteralPath $path).Path
  }
  return (Resolve-Path -LiteralPath (Join-Path $root $path)).Path
}

function Get-SizeMb([string]$path) {
  return [math]::Round(((Get-ChildItem -LiteralPath $path -Recurse -File -Force |
    Measure-Object -Property Length -Sum).Sum) / 1MB, 2)
}

try {
  $server = Resolve-RepoPath $ServerDir
} catch {
  throw "server package not found: $ServerDir; run: node scripts/package-server.mjs --out $ServerDir --no-node"
}
foreach ($required in @(
    "app\server.mjs",
    "web\dist\index.html",
    "scripts\claude-tool-gate.mjs",
    "app\role-knowledge"
  )) {
  if (-not (Test-Path -LiteralPath (Join-Path $server $required))) {
    throw "server package is incomplete: missing $(Join-Path $server $required); rebuild with scripts/package-server.mjs"
  }
}

if (-not $Out) {
  $Out = Join-Path $root ("dist\agent-im-server-{0}.zip" -f (Get-Date -Format "yyyyMMdd-HHmm"))
} elseif (-not [System.IO.Path]::IsPathRooted($Out)) {
  $Out = Join-Path $root $Out
}
$Out = [System.IO.Path]::GetFullPath($Out)
$outDir = Split-Path -Parent $Out
if (-not (Test-Path -LiteralPath $outDir)) {
  New-Item -ItemType Directory -Force -Path $outDir | Out-Null
}
if ((Test-Path -LiteralPath $Out) -and -not $Force) {
  throw "output already exists: $Out; pass -Force to overwrite"
}

$data = $null
if ($IncludeData) {
  $data = Resolve-RepoPath $DataDir
  $listening = Get-NetTCPConnection -LocalPort 8790 -State Listen -ErrorAction SilentlyContinue
  if ($listening -and -not $Force) {
    throw "port 8790 is still listening; stop the app before -IncludeData (or pass -Force for a risky snapshot)"
  }
  if (-not (Test-Path -LiteralPath (Join-Path $data "state.json"))) {
    Write-Warning "no state.json in ${data}; the archive will not contain an initialized control plane"
  }
}

$hostPkg = $null
if ($IncludeHost) {
  try {
    $hostPkg = Resolve-RepoPath $HostDir
  } catch {
    throw "host package not found: $HostDir; run: node scripts/package-host.mjs --out $HostDir --no-node"
  }
  if (-not (Test-Path -LiteralPath (Join-Path $hostPkg "runtime-host.mjs"))) {
    throw "host package is incomplete: missing runtime-host.mjs; rebuild with scripts/package-host.mjs"
  }
}

$stage = Join-Path $root ("dist\.deploy-stage-{0}-{1}" -f (Get-Date -Format "yyyyMMdd-HHmmss"), ([guid]::NewGuid().ToString("N").Substring(0, 8)))
New-Item -ItemType Directory -Force -Path $stage | Out-Null
try {
  $stageServer = Join-Path $stage "server"
  New-Item -ItemType Directory -Force -Path $stageServer | Out-Null
  Copy-Item -Path (Join-Path $server "*") -Destination $stageServer -Recurse -Force

  # Never inherit stale data from the build directory.
  $stageData = Join-Path $stageServer "app\data"
  New-Item -ItemType Directory -Force -Path $stageData | Out-Null
  Get-ChildItem -LiteralPath $stageData -Force | Remove-Item -Recurse -Force

  if ($IncludeData) {
    Copy-Item -Path (Join-Path $data "*") -Destination $stageData -Recurse -Force
    $dataFiles = @(Get-ChildItem -LiteralPath $stageData -Recurse -File -Force)
    Write-Host ("Included app\data: {0} files, {1} MB (contains secrets)" -f $dataFiles.Count, (Get-SizeMb $stageData))
    Write-Warning "the archive now contains Matrix tokens, auth hashes, and secrets.json; handle it like a credential"
  } else {
    $marker = @(
      "This package does not contain app\data.",
      "",
      "Copy the existing data directory from the old install into app\data",
      "before first start, or initialize a prepared Matrix setup.",
      "",
      "app\data contains Matrix tokens and secrets. Never commit or email it."
    ) -join "`r`n"
    Set-Content -LiteralPath (Join-Path $stageServer "DATA-NOT-INCLUDED.txt") -Value $marker -Encoding UTF8
  }

  if ($IncludeHost) {
    $stageHost = Join-Path $stage "host"
    New-Item -ItemType Directory -Force -Path $stageHost | Out-Null
    Copy-Item -Path (Join-Path $hostPkg "*") -Destination $stageHost -Recurse -Force
  }

  Compress-Archive -Path (Join-Path $stage "*") -DestinationPath $Out -CompressionLevel Optimal -Force

  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $zip = [System.IO.Compression.ZipFile]::OpenRead($Out)
  try {
    $dataEntries = @($zip.Entries | Where-Object {
        $name = $_.FullName.Replace("\", "/")
        $name -like "server/app/data/*" -and -not $name.EndsWith("/")
      })
    $sensitiveEntries = @($zip.Entries | Where-Object {
        $name = $_.FullName.Replace("\", "/")
        $_.Name -in @("secrets.json", "auth.json") -or $name -like "*app/data/secrets.json"
      })
  } finally {
    $zip.Dispose()
  }
  if (-not $IncludeData -and $dataEntries.Count -gt 0) {
    Remove-Item -LiteralPath $Out -Force
    throw "safety check failed: archive contains app/data files without -IncludeData"
  }

  $sizeMb = [math]::Round((Get-Item -LiteralPath $Out).Length / 1MB, 2)
  $hash = (Get-FileHash -LiteralPath $Out -Algorithm SHA256).Hash
  $hashFile = "$Out.sha256"
  Set-Content -LiteralPath $hashFile -Value ("{0} *{1}" -f $hash, (Split-Path -Leaf $Out)) -Encoding ASCII

  Write-Host ""
  Write-Host "Deploy zip: $Out ($sizeMb MB)"
  Write-Host "SHA256:     $hashFile"
  Write-Host ("Contents:   server{0}{1}" -f $(if ($IncludeHost) { ", host" } else { "" }), $(if ($IncludeData) { ", app/data (SENSITIVE)" } else { ", no app/data" }))
  if ($sensitiveEntries.Count -gt 0 -and -not $IncludeData) {
    Write-Warning "unexpected sensitive entry names were found in the archive"
  }
  if (-not $IncludeData) {
    Write-Host "Next: copy the zip to the target, extract, then copy the old app\data into server\app\data."
  } else {
    Write-Host "Next: move the zip over a protected channel; it contains credentials."
  }
} finally {
  if (Test-Path -LiteralPath $stage) {
    Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
  }
}
