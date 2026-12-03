#!/usr/bin/env pwsh
<#
.SYNOPSIS
  Install or uninstall the Native Dark Selector Chrome Native Messaging Host on Windows
  (no Administrator privileges required; registers under HKCU for Chrome, and for Brave, Edge
  and Chromium when they are installed).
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
# The browser runs a copy of the host from here (host\<version>\), not the git checkout.
$DataRoot = Join-Path $env:LOCALAPPDATA 'native-dark-selector'
$HostRoot = Join-Path $DataRoot 'host'

# Vendor is the browser's registry key (HKCU or HKLM), AppExe its App Paths entry and
# UserData its profile folder under %LOCALAPPDATA%. Chrome (all channels share its key) is
# always registered; the others only when one of those is found.
$Browsers = @(
  [pscustomobject]@{ Name = 'Chrome'; Vendor = 'Software\Google\Chrome'; AppExe = 'chrome.exe'; UserData = 'Google\Chrome\User Data'; Always = $true },
  [pscustomobject]@{ Name = 'Brave'; Vendor = 'Software\BraveSoftware\Brave-Browser'; AppExe = 'brave.exe'; UserData = 'BraveSoftware\Brave-Browser\User Data'; Always = $false },
  [pscustomobject]@{ Name = 'Edge'; Vendor = 'Software\Microsoft\Edge'; AppExe = 'msedge.exe'; UserData = 'Microsoft\Edge\User Data'; Always = $false },
  [pscustomobject]@{ Name = 'Chromium'; Vendor = 'Software\Chromium'; AppExe = ''; UserData = 'Chromium\User Data'; Always = $false }
)
function Get-HostRegPath($Browser) { "HKCU:\$($Browser.Vendor)\NativeMessagingHosts\$HostName" }
function Test-BrowserPresent($Browser) {
  if ($Browser.Always) { return $true }
  foreach ($root in @('HKCU:\', 'HKLM:\', 'HKLM:\SOFTWARE\WOW6432Node\')) {
    $key = if ($root -like '*WOW6432Node*') { $root + ($Browser.Vendor -replace '^Software\\', '') } else { $root + $Browser.Vendor }
    if (-not (Test-Path -LiteralPath $key)) { continue }
    # A key holding nothing but NativeMessagingHosts may have been created by a host installer
    # (including older versions of this one), not by the browser.
    $item = Get-Item -LiteralPath $key
    $subkeys = @(Get-ChildItem -LiteralPath $key -ErrorAction SilentlyContinue |
      Where-Object { $_.PSChildName -ne 'NativeMessagingHosts' })
    if ($subkeys.Count -gt 0 -or @($item.Property).Count -gt 0) { return $true }
  }
  if ($Browser.AppExe) {
    foreach ($root in @('HKCU:\', 'HKLM:\')) {
      if (Test-Path -LiteralPath "${root}Software\Microsoft\Windows\CurrentVersion\App Paths\$($Browser.AppExe)") { return $true }
    }
  }
  return (Test-Path -LiteralPath (Join-Path $env:LOCALAPPDATA $Browser.UserData))
}
# Uninstall removes the key for every browser, found or not.
$RegPaths = @($Browsers | ForEach-Object { Get-HostRegPath $_ })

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
  if (Test-Path -LiteralPath $HostRoot) {
    Remove-Item -LiteralPath $HostRoot -Recurse -Force
    Write-Host "Removed installed host files: $HostRoot"
  }
  if ((Test-Path -LiteralPath $DataRoot) -and -not (Get-ChildItem -LiteralPath $DataRoot -Force)) {
    Remove-Item -LiteralPath $DataRoot -Force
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
# passes it to the host so a caller with any other ID is refused. \z, not $: .NET's $ also
# matches before a trailing newline, which would end the launcher line early.
if ($ExtensionId -cnotmatch '^[a-p]{32}\z') {
  throw "Invalid -ExtensionId '$ExtensionId': expected 32 lowercase letters a-p."
}

# Find a working interpreter by running each candidate. The Microsoft Store "App Execution
# Alias" stubs (%LOCALAPPDATA%\Microsoft\WindowsApps\python.exe) are on PATH even when Python
# is not installed; they print "Python was not found" and exit 9009, so taking the first
# python on PATH could register a host that never starts. The launcher uses the
# sys.executable that the probe prints, so it never points at py.exe or a stub.
$MinPython = @(3, 11)
$MinPythonText = "$($MinPython[0]).$($MinPython[1])"
$ProbeCode = "import sys; sys.exit(1) if sys.version_info < ($($MinPython[0]), $($MinPython[1])) else print(sys.executable)"

function Resolve-PythonExecutable([string]$Exe, [string[]]$PrefixArgs) {
  try {
    $out = & $Exe @PrefixArgs -c $ProbeCode 2>$null
  } catch {
    return $null
  }
  if ($LASTEXITCODE -ne 0 -or -not $out) { return $null }
  $exePath = "$(@($out)[-1])".Trim()
  if (-not $exePath -or -not (Test-Path -LiteralPath $exePath -PathType Leaf)) { return $null }
  return $exePath
}

$candidates = @()
if ($PythonPath) {
  $prefix = @()
  if ([System.IO.Path]::GetFileNameWithoutExtension($PythonPath).ToLower() -eq 'py') { $prefix = @('-3') }
  $candidates += [pscustomobject]@{ Exe = $PythonPath; Args = $prefix }
} else {
  # py.exe (installed by python.org even without "Add to PATH") first, then python and
  # python3 from PATH, with WindowsApps aliases tried last.
  foreach ($c in @(Get-Command py -All -CommandType Application -ErrorAction SilentlyContinue)) {
    $candidates += [pscustomobject]@{ Exe = $c.Source; Args = @('-3') }
  }
  $onPath = @(Get-Command python, python3 -All -CommandType Application -ErrorAction SilentlyContinue)
  $aliases = @($onPath | Where-Object { $_.Source -like '*\WindowsApps\*' })
  foreach ($c in @($onPath | Where-Object { $_.Source -notlike '*\WindowsApps\*' }) + $aliases) {
    $candidates += [pscustomobject]@{ Exe = $c.Source; Args = @() }
  }
}

$ResolvedPython = $null
foreach ($c in $candidates) {
  $ResolvedPython = Resolve-PythonExecutable $c.Exe $c.Args
  if ($ResolvedPython) { break }
  Write-Verbose "Skipped Python candidate (did not run, or older than ${MinPythonText}): $($c.Exe)"
}
if (-not $ResolvedPython) {
  if ($PythonPath) {
    throw "-PythonPath '$PythonPath' did not run as Python $MinPythonText or newer."
  }
  throw ("No working Python $MinPythonText or newer was found (tried py -3, python, python3; Microsoft Store " +
    "alias stubs that do not run are skipped). Install Python from python.org or pass -PythonPath 'C:\Path\to\python.exe'.")
}
$PythonPath = $ResolvedPython
Write-Host "Using Python: $PythonPath"

# Copy the host into a versioned per-user directory with SHA-256 digests, so the browser does
# not run whatever the checkout currently holds (a pull, a branch switch, a stray file) and
# the bridge keeps working if the clone moves. native_host.py refuses to start if a copied
# file no longer matches SHA256SUMS. Re-run the installer after updating the checkout.
$HostVersion = [string]((Get-Content -LiteralPath (Join-Path $RepoRoot 'manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version)
if ($HostVersion -notmatch '^[0-9][0-9A-Za-z.+-]*$') {
  throw "Unexpected version '$HostVersion' in manifest.json."
}
$InstallDir = Join-Path $HostRoot $HostVersion
$StageDir = Join-Path $HostRoot ".staging-$PID"
New-Item -ItemType Directory -Force -Path $HostRoot | Out-Null
if (Test-Path -LiteralPath $StageDir) { Remove-Item -LiteralPath $StageDir -Recurse -Force }
New-Item -ItemType Directory -Path $StageDir | Out-Null
$sumLines = foreach ($src in @($NativeHostPy, $McpServerPy)) {
  $name = Split-Path -Leaf $src
  Copy-Item -LiteralPath $src -Destination (Join-Path $StageDir $name)
  $digest = (Get-FileHash -LiteralPath (Join-Path $StageDir $name) -Algorithm SHA256).Hash.ToLowerInvariant()
  "$digest  $name`n"
}
[System.IO.File]::WriteAllText((Join-Path $StageDir 'SHA256SUMS'), (-join $sumLines), [System.Text.UTF8Encoding]::new($false))
Get-ChildItem -LiteralPath $StageDir -File | ForEach-Object { $_.IsReadOnly = $true }
if (Test-Path -LiteralPath $InstallDir) { Remove-Item -LiteralPath $InstallDir -Recurse -Force }
Move-Item -LiteralPath $StageDir -Destination $InstallDir
# Only the version just installed is kept.
Get-ChildItem -LiteralPath $HostRoot -Directory | Where-Object { $_.FullName -ne $InstallDir } |
  ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force }
$InstalledHostPy = Join-Path $InstallDir 'native_host.py'
# Loads the copy the way the browser will (python -I), which also runs the SHA256SUMS check.
& $PythonPath -I $InstalledHostPy --help | Out-Null
if ($LASTEXITCODE -ne 0) {
  throw "The installed host at $InstallDir does not start with $PythonPath."
}

New-Item -ItemType Directory -Force -Path $ConfigDir | Out-Null

# Windows Chrome requires a .exe / .cmd / .bat executable in the native messaging manifest
# cmd.exe expands %...% even inside quotes, so every % in a path is doubled to stay literal.
function ConvertTo-CmdLiteral([string]$Value) {
  if ($Value.Contains('"')) { throw "Path contains a double quote and cannot be used in the launcher: $Value" }
  return $Value.Replace('%', '%%')
}
$cmdPython = ConvertTo-CmdLiteral $PythonPath
$cmdHostPy = ConvertTo-CmdLiteral $InstalledHostPy
# -I (isolated mode) ignores PYTHON* variables and user site-packages from the browser's environment.
$pyExecLine = "`"$cmdPython`" -I -u `"$cmdHostPy`" --extension-id $ExtensionId %*"
# cmd.exe parses a batch file in the console's OEM code page, so a non-ASCII user or folder
# name in a UTF-8 file would be mis-decoded. chcp 65001 switches the (private, hidden) console
# to UTF-8 before the line holding the paths is read; cmd reads the file line by line.
$cmdContent = "@echo off`r`nchcp 65001 >nul 2>&1`r`n$pyExecLine`r`n"
[System.IO.File]::WriteAllText($LauncherCmd, $cmdContent, [System.Text.UTF8Encoding]::new($false))

$manifestObj = [ordered]@{
  name            = $HostName
  # [char]0x2014 is an em dash: the script stays ASCII so Windows PowerShell 5.1 reads it correctly.
  description     = "Native Dark Selector $([char]0x2014) Local AI Agent & MCP Bridge"
  path            = $LauncherCmd
  type            = 'stdio'
  allowed_origins = @("chrome-extension://$ExtensionId/")
}
$manifestJson = ($manifestObj | ConvertTo-Json -Depth 4) + "`n"
[System.IO.File]::WriteAllText($ManifestPath, $manifestJson, [System.Text.UTF8Encoding]::new($false))

$Registered = 0
foreach ($b in $Browsers) {
  $rp = Get-HostRegPath $b
  # A key left by an earlier install is refreshed even if the browser is no longer detected.
  if (-not (Test-BrowserPresent $b) -and -not (Test-Path -LiteralPath $rp)) {
    Write-Host "Skipped $($b.Name): not found (re-run this installer after installing it)."
    continue
  }
  New-Item -Path $rp -Force | Out-Null
  Set-ItemProperty -Path $rp -Name '(default)' -Value $ManifestPath
  Write-Host "Registered: $rp"
  $Registered++
}

Write-Host ""
Write-Host "Native Dark Selector Native Messaging Host installed ($Registered browser target(s))!"
Write-Host "  Manifest : $ManifestPath"
Write-Host "  Launcher : $LauncherCmd"
Write-Host "  Host     : $InstallDir (re-run this installer after updating the checkout)"
Write-Host "  Origin   : chrome-extension://$ExtensionId/"
Write-Host ""

# Generate the Bearer token (kept if config.json already has one). With it set, every
# loopback client must authenticate. The script prints the MCP URL and client config.
& $PythonPath $McpServerPy --init-token
if ($LASTEXITCODE -ne 0) {
  Write-Warning "Could not create the Bearer token. Fix config.json, then run: & `"$PythonPath`" `"$McpServerPy`" --init-token"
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
