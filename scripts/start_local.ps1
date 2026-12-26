# One-command offline launcher for LocalCodex (Windows RTX 4060 8 GB).
param(
  [switch]$Rebuild,
  [switch]$DevAuth
)

$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location $Root

$VersionFile = Join-Path $Root "VERSION"
$Version = if (Test-Path $VersionFile) { (Get-Content -Path $VersionFile -Raw).Trim() } else { "0.0.0" }

$Profile = if ($env:HARDWARE_PROFILE) { $env:HARDWARE_PROFILE } else { "cuda-8gb" }
$ApiPort = if ($env:LC_PORT) { $env:LC_PORT } else { "8080" }
$UiPort  = if ($env:LC_UI_PORT) { $env:LC_UI_PORT } else { "3000" }
$OllamaUrl = if ($env:LC_OLLAMA_BASE_URL) { $env:LC_OLLAMA_BASE_URL } else { "http://127.0.0.1:11434" }

Write-Host "=== LocalCodex v$Version (profile=$Profile) ==="

Write-Host "Building lc-server..."
Push-Location "$Root\rust_daemon"
cargo build -p lc-server
Pop-Location

$DistDir = Join-Path $Root "frontend\dist"
$DistIndex = Join-Path $DistDir "index.html"
if ($Rebuild -or -not (Test-Path $DistDir) -or -not (Test-Path $DistIndex)) {
  Write-Host "Building React UI..."
  Push-Location "$Root\frontend"
  npm run build
  Pop-Location
}

$env:LC_DRY_RUN = "0"
$env:LC_OLLAMA_BASE_URL = $OllamaUrl
$env:HARDWARE_PROFILE = $Profile
$env:LC_PORT = $ApiPort
$env:LC_DEV_AUTH = if ($DevAuth) { "1" } elseif ($env:LC_DEV_AUTH) { $env:LC_DEV_AUTH } else { "0" }
if (-not $env:LC_JWT_SECRET) {
  $env:LC_JWT_SECRET = ([guid]::NewGuid().ToString("N") + [guid]::NewGuid().ToString("N"))
}

Write-Host "Starting lc-server on http://127.0.0.1:$ApiPort (LC_DEV_AUTH=$($env:LC_DEV_AUTH)) ..."
$ServerProc = Start-Process -FilePath "$Root\rust_daemon\target\debug\lc-server.exe" -WorkingDirectory "$Root\rust_daemon" -PassThru -NoNewWindow

Write-Host "Starting React UI on http://127.0.0.1:$UiPort ..."
$UiProc = Start-Process -FilePath "python" -ArgumentList "-m","http.server",$UiPort,"--bind","127.0.0.1","--directory","$Root\frontend\dist" -PassThru -NoNewWindow

Write-Host "Ready! Open http://127.0.0.1:$UiPort  (Press Ctrl+C to stop)"
try {
  Wait-Process -Id $ServerProc.Id, $UiProc.Id
} finally {
  Stop-Process -Id $ServerProc.Id, $UiProc.Id -ErrorAction SilentlyContinue
}
