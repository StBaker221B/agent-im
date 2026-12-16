param(
  [string]$Distro = $env:AGENT_IM_WSL_DISTRO,
  [string]$TuwunelBin = $(if ($env:AGENT_IM_TUWUNEL_BIN) { $env:AGENT_IM_TUWUNEL_BIN } else { "/opt/tuwunel/usr/sbin/tuwunel" }),
  [string]$TuwunelConfig = $(if ($env:AGENT_IM_TUWUNEL_CONFIG) { $env:AGENT_IM_TUWUNEL_CONFIG } else { "/etc/tuwunel/tuwunel.toml" }),
  [string]$TuwunelLog = "/var/log/tuwunel.log",
  [int]$MatrixPort = 8008,
  [int]$Port = 8790,
  [switch]$NoTuwunel,
  [switch]$NoBus
)

$ErrorActionPreference = "Stop"
$root = Resolve-Path (Join-Path $PSScriptRoot "..")
$app = Join-Path $root "app"
$data = if ($env:AGENT_IM_DATA_DIR) { $env:AGENT_IM_DATA_DIR } else { Join-Path $app "data" }
New-Item -ItemType Directory -Force -Path $data | Out-Null

function Test-Http($url) {
  try {
    $res = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 3
    return $res.StatusCode -eq 200
  } catch {
    return $false
  }
}

if (-not $NoTuwunel -and -not (Test-Http "http://127.0.0.1:$MatrixPort/_matrix/client/versions")) {
  if (-not $Distro) {
    throw "WSL distro required to start Tuwunel: pass -Distro or set AGENT_IM_WSL_DISTRO"
  }
  Write-Host "Starting Tuwunel in WSL distro '$Distro'..."
  $cmd = "nohup '$TuwunelBin' -c '$TuwunelConfig' > '$TuwunelLog' 2>&1 &"
  & wsl.exe -d $Distro -u root -- bash -lc $cmd | Out-Null
  Start-Sleep -Seconds 2
}

if (-not (Test-Http "http://127.0.0.1:$Port/api/health")) {
  Write-Host "Starting Agent IM app on 127.0.0.1:$Port..."
  if (-not $env:AGENT_IM_BUS) {
    $env:AGENT_IM_BUS = if ($NoBus) { "0" } else { "1" }
  }
  $out = Join-Path $data "server.log"
  $err = Join-Path $data "server.err.log"
  Start-Process -FilePath "node" -ArgumentList "server.mjs" -WorkingDirectory $app -WindowStyle Hidden `
    -RedirectStandardOutput $out -RedirectStandardError $err
  Start-Sleep -Seconds 2
}

if (Test-Http "http://127.0.0.1:$Port/api/health") {
  Write-Host "Agent IM: http://127.0.0.1:$Port"
  Write-Host "Homeserver: http://127.0.0.1:$MatrixPort"
} else {
  Write-Error "Agent IM did not become healthy. Check $data\server.log and $data\server.err.log."
}
