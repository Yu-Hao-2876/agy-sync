<#
.SYNOPSIS
  Non-invasive in-place installer for AGY Sync into ~/.gemini/config/plugins/agy-sync.
  Never modifies host app.asar, CDP shortcuts, or ~/.gemini/config/config.json.
#>
[CmdletBinding()]
param(
  [string]$TargetDir = (Join-Path $env:USERPROFILE ".gemini\config\plugins\agy-sync"),
  [switch]$Uninstall
)

$ErrorActionPreference = "Stop"
$SourceDir = Split-Path -Parent $PSScriptRoot

if ($Uninstall) {
  if (Test-Path $TargetDir) {
    Remove-Item -Path $TargetDir -Recurse -Force
    Write-Host "[agy-sync] Removed plugin directory: $TargetDir" -ForegroundColor Green
  } else {
    Write-Host "[agy-sync] Plugin directory not found: $TargetDir" -ForegroundColor Yellow
  }
  Write-Host "[agy-sync] Note: local sidecar data under ~/.gemini/antigravity/sidecar_data/agy-sync was kept safe; remove manually if desired."
  exit 0
}

$IncludeItems = @(
  "plugin.json",
  "package.json",
  "README.md",
  "assets",
  "skills",
  "src",
  "sidecars",
  "scripts"
)

if (-not (Test-Path $TargetDir)) {
  New-Item -ItemType Directory -Path $TargetDir -Force | Out-Null
}

# In-place copy without deleting the locked root directory so a running sidecar CWD stays intact
foreach ($item in $IncludeItems) {
  $srcPath = Join-Path $SourceDir $item
  $dstPath = Join-Path $TargetDir $item
  if (-not (Test-Path $srcPath)) { continue }

  if (Test-Path $srcPath -PathType Container) {
    if (-not (Test-Path $dstPath)) {
      New-Item -ItemType Directory -Path $dstPath -Force | Out-Null
    }
    $files = Get-ChildItem -Path $srcPath -Recurse -File
    foreach ($f in $files) {
      $rel = $f.FullName.Substring($srcPath.Length).TrimStart('\', '/')
      $outFile = Join-Path $dstPath $rel
      $outParent = Split-Path -Parent $outFile
      if (-not (Test-Path $outParent)) {
        New-Item -ItemType Directory -Path $outParent -Force | Out-Null
      }
      Copy-Item -Path $f.FullName -Destination $outFile -Force
    }
  } else {
    Copy-Item -Path $srcPath -Destination $dstPath -Force
  }
}

Write-Host "[agy-sync] Installed cleanly to: $TargetDir" -ForegroundColor Green
Write-Host "[agy-sync] Zero persistent token cost (no rules/hooks/MCP registered). Open AGY Sync Studio via sidecar://agy-sync/sync_studio/" -ForegroundColor Cyan
