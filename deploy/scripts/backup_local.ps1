<#
.SYNOPSIS
    LocalCodex (MRPL PS 26117) — Offline Local Backup Script (Windows PowerShell 5.1+)

.DESCRIPTION
    Creates a timestamped ZIP archive and SHA-256 manifest of sovereign local assets
    (`docs`, `config`, `contracts`, plus optional `artifacts` and `audit` directories
    when present). Zero network commands.

.PARAMETER BackupDir
    Optional output directory for backup archive and SHA-256 manifest.
    Defaults to `<repo_root>\backups`.

.EXAMPLE
    .\deploy\scripts\backup_local.ps1
    .\deploy\scripts\backup_local.ps1 -BackupDir D:\Backups\LocalCodex
#>

[CmdletBinding()]
param(
    [Parameter(Position = 0)]
    [string]$BackupDir
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = (Resolve-Path (Join-Path $ScriptDir "..\..")).Path

if ([string]::IsNullOrWhiteSpace($BackupDir)) {
    $BackupDir = Join-Path $RepoRoot "backups"
}

$Timestamp = (Get-Date).ToUniversalTime().ToString("yyyyMMddTHHmmssZ")
$ArchiveName = "localcodex-backup-$Timestamp.zip"
$ArchivePath = Join-Path $BackupDir $ArchiveName
$ManifestPath = Join-Path $BackupDir "localcodex-backup-$Timestamp.sha256"

if (-not (Test-Path -LiteralPath $BackupDir)) {
    New-Item -ItemType Directory -Path $BackupDir -Force | Out-Null
}

$CandidateDirs = @("docs", "config", "contracts", "artifacts", "audit")
$Targets = @()
foreach ($RelDir in $CandidateDirs) {
    $FullPath = Join-Path $RepoRoot $RelDir
    if (Test-Path -LiteralPath $FullPath -PathType Container) {
        $Targets += $RelDir
    }
}

if ($Targets.Count -eq 0) {
    Write-Error "No target directories found under $RepoRoot."
    exit 1
}

Write-Host "Creating offline backup archive: $ArchivePath"
Write-Host "Included directories: $($Targets -join ', ')"

Push-Location -LiteralPath $RepoRoot
try {
    Compress-Archive -Path $Targets -DestinationPath $ArchivePath -CompressionLevel Optimal -Force
}
finally {
    Pop-Location
}

$HashObj = Get-FileHash -LiteralPath $ArchivePath -Algorithm SHA256
$HashHex = $HashObj.Hash.ToLowerInvariant()
$ManifestLine = "$HashHex  $ArchiveName"
Set-Content -LiteralPath $ManifestPath -Value $ManifestLine -Encoding ASCII

Write-Host "Archive created:  $ArchivePath"
Write-Host "SHA-256 manifest: $ManifestPath"
Write-Host $ManifestLine
