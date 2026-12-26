# One-command offline launcher for LocalCodex (Windows).
param(
  [switch]$Rebuild,
  [switch]$DevAuth
)

$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location $Root

$Version = "0.0.0"
$VersionFile = Join-Path $Root "VERSION"
if (Test-Path $VersionFile) {
  $RawVersion = (Get-Content -Path $VersionFile -Raw).Trim()
  if (-not [string]::IsNullOrWhiteSpace($RawVersion)) {
    $Version = $RawVersion
  }
}

$Profile = $env:HARDWARE_PROFILE
if ([string]::IsNullOrWhiteSpace($Profile)) {
  $Profile = "cuda-8gb"
  try {
    $SmiOutput = & nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits 2>$null
    if ($LASTEXITCODE -eq 0 -and $SmiOutput) {
      $FirstLine = (($SmiOutput | Out-String) -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne "" } | Select-Object -First 1)
      $VramMb = 0
      if ([int]::TryParse($FirstLine, [ref]$VramMb)) {
        if ($VramMb -ge 70000) { $Profile = "cuda-80gb" }
        elseif ($VramMb -ge 40000) { $Profile = "cuda-48gb" }
        elseif ($VramMb -ge 20000) { $Profile = "cuda-24gb" }
        else { $Profile = "cuda-8gb" }
      }
    }
  } catch {
    $Profile = "cuda-8gb"
  }
}
$ApiPort = if ($env:LC_PORT) { $env:LC_PORT } else { "8080" }
$UiPort  = if ($env:LC_UI_PORT) { $env:LC_UI_PORT } else { "3000" }
$OllamaUrl = if ($env:LC_OLLAMA_BASE_URL) { $env:LC_OLLAMA_BASE_URL } else { "http://127.0.0.1:11434" }

$DefaultMaxModels = if ($Profile -eq "cuda-8gb") { "1" } else { "2" }
if ([string]::IsNullOrWhiteSpace($env:OLLAMA_FLASH_ATTENTION)) { $env:OLLAMA_FLASH_ATTENTION = "1" }
if ([string]::IsNullOrWhiteSpace($env:OLLAMA_KV_CACHE_TYPE)) { $env:OLLAMA_KV_CACHE_TYPE = "q8_0" }
if ([string]::IsNullOrWhiteSpace($env:OLLAMA_NUM_PARALLEL)) { $env:OLLAMA_NUM_PARALLEL = "1" }
if ([string]::IsNullOrWhiteSpace($env:OLLAMA_MAX_LOADED_MODELS)) { $env:OLLAMA_MAX_LOADED_MODELS = $DefaultMaxModels }
if ([string]::IsNullOrWhiteSpace($env:LC_OLLAMA_KEEP_ALIVE)) { $env:LC_OLLAMA_KEEP_ALIVE = "30m" }

Write-Host "=== LocalCodex v$Version (profile=$Profile) ==="
Write-Host "Ollama tuning: flash_attn=$($env:OLLAMA_FLASH_ATTENTION), kv_cache=$($env:OLLAMA_KV_CACHE_TYPE), num_parallel=$($env:OLLAMA_NUM_PARALLEL), max_loaded=$($env:OLLAMA_MAX_LOADED_MODELS), keep_alive=$($env:LC_OLLAMA_KEEP_ALIVE)"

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
