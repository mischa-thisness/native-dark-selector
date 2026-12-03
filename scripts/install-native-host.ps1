#!/usr/bin/env pwsh
<#
.SYNOPSIS
  Install or uninstall the Native Dark Selector Chrome Native Messaging Host on Windows
  (no Administrator privileges required; installs under HKCU for Chrome, Brave, Edge, Chromium).
.EXAMPLE
  .\scripts\install-native-host.ps1
  .\scripts\install-native-host.ps1 -ExtensionId gahpeifhefgehkjjbnjhflncnoonkhkl
  .\scripts\install-native-host.ps1 -Uninstall
  .\scripts\install-native-host.ps1 -Uninstall -Purge   # also deletes config.json (token), logs and audit.log
#>
[CmdletBinding()]
param(
  [string]$ExtensionId = 'gahpeifhefgehkjjbnjhflncnoonkhkl',
  [string]$PythonPath = '',
  [switch]$Uninstall,
  [switch]$Purge
)

$ErrorActionPreference = 'Stop'

$HostName = 'com.native_dark_selector.host'
$RepoRoot = Split-Path -Parent $PSScriptRoot
$NativeHostPy = Join-Path $RepoRoot 'mcp\native_host.py'
$McpServerPy = Join-Path $RepoRoot 'mcp\native_dark_mcp.py'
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
  # config.json (bridge settings and the Bearer token), the host log and audit.log are kept unless -Purge.
  $StateDir = if ($env:NDS_STATE_DIR) { $env:NDS_STATE_DIR } else { $ConfigDir }
  $StateFile = Join-Path $StateDir 'state.json'
  if (Test-Path -LiteralPath $StateFile) {
    Remove-Item -LiteralPath $StateFile -Force
    Write-Host "Removed bridge state: $StateFile"
  }
  # Per-profile rule mirrors (profiles\<profile-id>\state.json) and the active-profile marker.
  $ProfilesDir = Join-Path $StateDir 'profiles'
  if (Test-Path -LiteralPath $ProfilesDir) {
    Remove-Item -LiteralPath $ProfilesDir -Recurse -Force
    Write-Host "Removed per-profile bridge state: $ProfilesDir"
  }
  $Leftovers = @(Join-Path $StateDir 'config.json') + @(
    Get-ChildItem -LiteralPath $StateDir -Filter 'native-host.log*' -File -ErrorAction SilentlyContinue |
      ForEach-Object { $_.FullName }
  ) + @(
    Get-ChildItem -LiteralPath $StateDir -Filter 'audit.log*' -File -ErrorAction SilentlyContinue |
      ForEach-Object { $_.FullName }
  )
  foreach ($f in $Leftovers) {
    if (-not (Test-Path -LiteralPath $f)) { continue }
    if ($Purge) {
      Remove-Item -LiteralPath $f -Force
      Write-Host "Removed: $f"
    } else {
      Write-Host "Kept: $f (run with -Uninstall -Purge to delete it)"
    }
  }
  if ($Purge -and (Test-Path -LiteralPath $StateDir) -and -not (Get-ChildItem -LiteralPath $StateDir -Force)) {
    Remove-Item -LiteralPath $StateDir -Force
    Write-Host "Removed empty directory: $StateDir"
  }
  Write-Host "Native Dark Selector native messaging host uninstalled."
  exit 0
}

if (-not (Test-Path $NativeHostPy)) {
  throw "Could not find $NativeHostPy"
}

# Chrome extension IDs are 32 characters a-p. The ID is written into the launcher, which
# passes it to the host so a caller with any other ID is refused.
if ($ExtensionId -cnotmatch '^[a-p]{32}$') {
  throw "Invalid -ExtensionId '$ExtensionId': expected 32 lowercase letters a-p."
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
# cmd.exe expands %...% even inside quotes, so every % in a path is doubled to stay literal.
function ConvertTo-CmdLiteral([string]$Value) {
  if ($Value.Contains('"')) { throw "Path contains a double quote and cannot be used in the launcher: $Value" }
  return $Value.Replace('%', '%%')
}
$cmdPython = ConvertTo-CmdLiteral $PythonPath
$cmdHostPy = ConvertTo-CmdLiteral $NativeHostPy
$pyExecLine = if ([System.IO.Path]::GetFileNameWithoutExtension($PythonPath).ToLower() -eq 'py') {
  "`"$cmdPython`" -3 -u `"$cmdHostPy`" --extension-id $ExtensionId %*"
} else {
  "`"$cmdPython`" -u `"$cmdHostPy`" --extension-id $ExtensionId %*"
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
Write-Host ""

# Generate the Bearer token (kept if config.json already has one). With it set, every
# loopback client must authenticate. The script prints the MCP URL and client config.
$pyArgs = @()
if ([System.IO.Path]::GetFileNameWithoutExtension($PythonPath).ToLower() -eq 'py') { $pyArgs += '-3' }
& $PythonPath @pyArgs $McpServerPy --init-token
if ($LASTEXITCODE -ne 0) {
  Write-Warning "Could not create the Bearer token. Fix config.json, then run: python `"$McpServerPy`" --init-token"
} else {
  # config.json holds the token: restrict it to the current user (no inherited ACEs).
  # --init-token writes to NDS_STATE_DIR when it is set, like the uninstaller's state file.
  $TokenDir = if ($env:NDS_STATE_DIR) { $env:NDS_STATE_DIR } else { $ConfigDir }
  $ConfigJson = Join-Path $TokenDir 'config.json'
  try {
    $acl = Get-Acl -LiteralPath $ConfigJson
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($rule in @($acl.Access)) { [void]$acl.RemoveAccessRule($rule) }
    $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($me, 'FullControl', 'Allow')))
    Set-Acl -LiteralPath $ConfigJson -AclObject $acl
  } catch {
    Write-Warning "Could not restrict permissions on ${ConfigJson}: $_"
  }
}
Write-Host ""
Write-Host "Next step: Click 'MCP' in the Native Dark Selector popup and allow native messaging to connect (once per browser profile)."
