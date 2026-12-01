#!/usr/bin/env pwsh
<#
.SYNOPSIS
  Install or uninstall the Native Dark Selector Chrome Native Messaging Host on Windows
  (no Administrator privileges required; installs under HKCU for Chrome, Brave, Edge, Chromium).
.EXAMPLE
  .\scripts\install-native-host.ps1
  .\scripts\install-native-host.ps1 -ExtensionId gahpeifhefgehkjjbnjhflncnoonkhkl
  .\scripts\install-native-host.ps1 -Uninstall
#>
[CmdletBinding()]
param(
  [string]$ExtensionId = 'gahpeifhefgehkjjbnjhflncnoonkhkl',
  [string]$PythonPath = '',
  [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'

$HostName = 'com.native_dark_selector.host'
$RepoRoot = Split-Path -Parent $PSScriptRoot
$NativeHostPy = Join-Path $RepoRoot 'mcp\native_host.py'
$ConfigDir = Join-Path $env:USERPROFILE '.config\native-dark-selector'
$LauncherCmd = Join-Path $ConfigDir 'native_host.cmd'
$ManifestPath = Join-Path $ConfigDir "$HostName.json"

$RegPaths = @(
  "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName",
  "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\$HostName",
  "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$HostName",
  "HKCU:\Software\Chromium\NativeMessagingHosts\$HostName"
)

if ($Uninstall) {
  foreach ($rp in $RegPaths) {
    if (Test-Path $rp) {
      Remove-Item -Path $rp -Recurse -Force
      Write-Host "Removed registry key: $rp"
    }
  }
  foreach ($f in @($ManifestPath, $LauncherCmd)) {
    if (Test-Path $f) {
      Remove-Item -Path $f -Force
      Write-Host "Removed file: $f"
    }
  }
  # state.json mirrors the rule set (older versions also recorded the active tab's URL and title).
  # config.json is kept: it holds the user's bridge settings.
  $StateDir = if ($env:NDS_STATE_DIR) { $env:NDS_STATE_DIR } else { $ConfigDir }
  $StateFile = Join-Path $StateDir 'state.json'
  if (Test-Path -LiteralPath $StateFile) {
    Remove-Item -LiteralPath $StateFile -Force
    Write-Host "Removed bridge state: $StateFile"
  }
  Write-Host "Native Dark Selector native messaging host uninstalled."
  exit 0
}

if (-not (Test-Path $NativeHostPy)) {
  throw "Could not find $NativeHostPy"
}

if (-not $PythonPath) {
  $pyCmd = Get-Command python -ErrorAction SilentlyContinue
  if (-not $pyCmd) { $pyCmd = Get-Command python3 -ErrorAction SilentlyContinue }
  if (-not $pyCmd) { $pyCmd = Get-Command py -ErrorAction SilentlyContinue }
  if (-not $pyCmd) {
    throw "Python 3.9+ was not found on PATH. Install Python 3 or pass -PythonPath 'C:\Path\to\python.exe'."
  }
  $PythonPath = $pyCmd.Source
}

New-Item -ItemType Directory -Force -Path $ConfigDir | Out-Null

# Windows Chrome requires a .exe / .cmd / .bat executable in the native messaging manifest
$pyExecLine = if ([System.IO.Path]::GetFileNameWithoutExtension($PythonPath).ToLower() -eq 'py') {
  "`"$PythonPath`" -3 -u `"$NativeHostPy`" %*"
} else {
  "`"$PythonPath`" -u `"$NativeHostPy`" %*"
}
$cmdContent = "@echo off`r`n$pyExecLine`r`n"
[System.IO.File]::WriteAllText($LauncherCmd, $cmdContent, [System.Text.UTF8Encoding]::new($false))

$manifestObj = [ordered]@{
  name            = $HostName
  description     = 'Native Dark Selector — Local AI Agent & MCP Bridge'
  path            = $LauncherCmd
  type            = 'stdio'
  allowed_origins = @("chrome-extension://$ExtensionId/")
}
$manifestJson = ($manifestObj | ConvertTo-Json -Depth 4) + "`n"
[System.IO.File]::WriteAllText($ManifestPath, $manifestJson, [System.Text.UTF8Encoding]::new($false))

foreach ($rp in $RegPaths) {
  New-Item -Path $rp -Force | Out-Null
  Set-ItemProperty -Path $rp -Name '(default)' -Value $ManifestPath
  Write-Host "Registered: $rp"
}

Write-Host ""
Write-Host "Native Dark Selector Native Messaging Host installed!"
Write-Host "  Manifest : $ManifestPath"
Write-Host "  Launcher : $LauncherCmd"
Write-Host "  Origin   : chrome-extension://$ExtensionId/"
Write-Host "  MCP URL  : http://127.0.0.1:18435/mcp (live whenever Chrome is running)"
Write-Host ""
Write-Host "Next step: Reload the Native Dark Selector extension (or click 'MCP' in the popup) to connect."
