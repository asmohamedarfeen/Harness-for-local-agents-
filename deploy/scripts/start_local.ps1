<#
.SYNOPSIS
    LocalCodex (MRPL PS 26117) — Native Windows Launcher (PowerShell 5.1+)

.DESCRIPTION
    Auto-detects NVIDIA CUDA (`nvidia-smi`) to select `win-cuda-ollama` or
    `win-cpu-ollama` unless `-Profile` or `$env:HARDWARE_PROFILE` is set.
    Configures strict offline & Ollama tuning environment variables, checks
    local Ollama at `http://127.0.0.1:11434/api/tags`, locates `lc-server.exe`,
    and launches it (or prints resolved config with `-DryRun`).

.PARAMETER Profile
    Hardware profile override (e.g. `win-cuda-ollama`, `win-cpu-ollama`).

.PARAMETER DryRun
    Print the resolved environment and binary path without launching `lc-server.exe`.

.EXAMPLE
    .\deploy\scripts\start_local.ps1 -DryRun
    .\deploy\scripts\start_local.ps1 -Profile win-cpu-ollama
#>

[CmdletBinding()]
param(
    [Parameter()]
    [string]$Profile,

    [Parameter()]
    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = (Resolve-Path (Join-Path $ScriptDir "..\..")).Path

function Resolve-HardwareProfile {
    param([string]$RequestedProfile)

    if (-not [string]::IsNullOrWhiteSpace($RequestedProfile)) {
        return $RequestedProfile
    }
    if (-not [string]::IsNullOrWhiteSpace($env:HARDWARE_PROFILE)) {
        return $env:HARDWARE_PROFILE
    }

    $NvidiaSmi = Get-Command "nvidia-smi" -ErrorAction SilentlyContinue
    if ($null -ne $NvidiaSmi) {
        try {
            $null = & $NvidiaSmi.Source -L 2>$null
            if ($LASTEXITCODE -eq 0) {
                return "win-cuda-ollama"
            }
        }
        catch {
            # Fall back to CPU profile if nvidia-smi probe fails
        }
    }

    return "win-cpu-ollama"
}

function Find-LcServerBinary {
    param([string]$RootPath)

    $CandidatePaths = @(
        (Join-Path $RootPath "rust_daemon\target\release\lc-server.exe"),
        (Join-Path $RootPath "rust_daemon\target\debug\lc-server.exe"),
        (Join-Path $RootPath "target\release\lc-server.exe"),
        (Join-Path $RootPath "target\debug\lc-server.exe")
    )

    foreach ($Candidate in $CandidatePaths) {
        if (Test-Path -LiteralPath $Candidate -PathType Leaf) {
            return (Resolve-Path -LiteralPath $Candidate).Path
        }
    }

    $InPath = Get-Command "lc-server.exe" -ErrorAction SilentlyContinue
    if ($null -ne $InPath) {
        return $InPath.Source
    }

    $InPathNoExt = Get-Command "lc-server" -ErrorAction SilentlyContinue
    if ($null -ne $InPathNoExt) {
        return $InPathNoExt.Source
    }

    return $null
}

$ResolvedProfile = Resolve-HardwareProfile -RequestedProfile $Profile
$OllamaBaseUrl = "http://127.0.0.1:11434"
$OllamaTagsUrl = "$OllamaBaseUrl/api/tags"

# Sovereign offline & Ollama tuning environment variables
$env:HARDWARE_PROFILE = $ResolvedProfile
$env:LC_INFERENCE_PROVIDER = "ollama"
$env:LC_OLLAMA_BASE_URL = $OllamaBaseUrl
$env:HF_HUB_OFFLINE = "1"
$env:TRANSFORMERS_OFFLINE = "1"
$env:DO_NOT_TRACK = "1"
$env:OLLAMA_FLASH_ATTENTION = "1"
$env:OLLAMA_KV_CACHE_TYPE = "q8_0"
$env:OLLAMA_NUM_PARALLEL = "1"
$env:OLLAMA_KEEP_ALIVE = "10m"
$env:OLLAMA_MAX_LOADED_MODELS = "1"

# Check local Ollama daemon
$OllamaReachable = $false
try {
    $Response = Invoke-WebRequest -Uri $OllamaTagsUrl -Method Get -TimeoutSec 3 -UseBasicParsing -ErrorAction Stop
    if ($Response.StatusCode -ge 200 -and $Response.StatusCode -lt 300) {
        $OllamaReachable = $true
    }
}
catch {
    Write-Warning "Local Ollama daemon not reachable at $OllamaTagsUrl. Ensure Ollama is running offline before sending inference requests."
}

$LcServerBin = Find-LcServerBinary -RootPath $RepoRoot

Write-Host "=== LocalCodex Native Windows Launcher ==="
Write-Host "Repo Root:               $RepoRoot"
Write-Host "HARDWARE_PROFILE:        $env:HARDWARE_PROFILE"
Write-Host "LC_INFERENCE_PROVIDER:   $env:LC_INFERENCE_PROVIDER"
Write-Host "LC_OLLAMA_BASE_URL:      $env:LC_OLLAMA_BASE_URL (reachable: $OllamaReachable)"
Write-Host "HF_HUB_OFFLINE:          $env:HF_HUB_OFFLINE"
Write-Host "TRANSFORMERS_OFFLINE:    $env:TRANSFORMERS_OFFLINE"
Write-Host "DO_NOT_TRACK:            $env:DO_NOT_TRACK"
Write-Host "OLLAMA_FLASH_ATTENTION:  $env:OLLAMA_FLASH_ATTENTION"
Write-Host "OLLAMA_KV_CACHE_TYPE:    $env:OLLAMA_KV_CACHE_TYPE"
Write-Host "OLLAMA_NUM_PARALLEL:     $env:OLLAMA_NUM_PARALLEL"
Write-Host "OLLAMA_KEEP_ALIVE:       $env:OLLAMA_KEEP_ALIVE"
Write-Host "OLLAMA_MAX_LOADED_MODELS:$env:OLLAMA_MAX_LOADED_MODELS"
if ($null -ne $LcServerBin) {
    Write-Host "lc-server binary:        $LcServerBin"
}
else {
    Write-Host "lc-server binary:        <not found>"
}

if ($DryRun) {
    Write-Host "[DryRun] Configuration resolved; skipping process launch."
    exit 0
}

if ($null -eq $LcServerBin) {
    Write-Error "Could not locate lc-server.exe under rust_daemon\target\{release,debug}, target\{release,debug}, or PATH. Build with 'cargo build --release' first."
    exit 1
}

Push-Location -LiteralPath $RepoRoot
try {
    & $LcServerBin
    exit $LASTEXITCODE
}
finally {
    Pop-Location
}
