#!/usr/bin/env pwsh
param(
  [switch]$SkipTests
)

$ErrorActionPreference = 'Stop'

$Root = Split-Path -Parent $PSScriptRoot
$ManifestPath = Join-Path $Root 'manifest.json'
$Manifest = Get-Content $ManifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
if ($Manifest.manifest_version -ne 3 -or [string]::IsNullOrWhiteSpace($Manifest.version)) {
  throw 'Invalid manifest.json (expected manifest_version 3 and non-empty version).'
}
$Ver = $Manifest.version

# Run Node test suite when available (mirrors build.sh parity)
if (-not $SkipTests -and (Get-Command node -ErrorAction SilentlyContinue) -and (Test-Path (Join-Path $Root 'tests'))) {
  Push-Location $Root
  try {
    $TestFiles = @(Get-ChildItem -Path (Join-Path $Root 'tests') -Filter '*.test.mjs' | ForEach-Object { $_.FullName })
    if ($TestFiles.Count -gt 0) {
      & node --test @TestFiles
      if ($LASTEXITCODE -ne 0) { throw "Node tests failed with exit code $LASTEXITCODE" }
    }
  } finally {
    Pop-Location
  }
}

$Dist = Join-Path $Root 'dist'
New-Item -ItemType Directory -Force -Path $Dist | Out-Null
$ZipName = "native-dark-selector-v$Ver-chrome.zip"
$Out = Join-Path $Dist $ZipName
$Sums = Join-Path $Dist 'SHA256SUMS.txt'
if (Test-Path $Out) { Remove-Item -Force $Out }
if (Test-Path $Sums) { Remove-Item -Force $Sums }

# Collect files deterministically and write POSIX '/' ZIP entry paths via .NET ZipFile
# (avoids PowerShell 5.1 Compress-Archive backslash path bugs on macOS/Linux/Chrome Web Store)
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$TopFiles = @(
  'manifest.json',
  'background.js',
  'content.js',
  'shared.js',
  'popup.html',
  'popup.js',
  'popup.css',
  'prepaint-light.css',
  'prepaint-force.css',
  'assistant.html',
  'assistant.css',
  'assistant.js',
  'assistant-nlu.js'
)
$Ignored = @('.DS_Store', 'Thumbs.db', 'desktop.ini')

$Entries = New-Object System.Collections.Generic.List[object]
foreach ($Rel in $TopFiles) {
  $Full = Join-Path $Root $Rel
  if (-not (Test-Path $Full -PathType Leaf)) {
    throw "Missing required extension file: $Rel"
  }
  $Entries.Add([PSCustomObject]@{ Full = $Full; ArcName = $Rel })
}

$IconsDir = Join-Path $Root 'icons'
Get-ChildItem -Path $IconsDir -Recurse -File | ForEach-Object {
  if ($Ignored -contains $_.Name -or $_.Name.StartsWith('._')) { return }
  $Rel = $_.FullName.Substring($Root.Length).TrimStart([char[]]@('\', '/')) -replace '\\', '/'
  $Entries.Add([PSCustomObject]@{ Full = $_.FullName; ArcName = $Rel })
}

$Sorted = $Entries | Sort-Object -Property ArcName

$Zip = [System.IO.Compression.ZipFile]::Open($Out, [System.IO.Compression.ZipArchiveMode]::Create)
try {
  foreach ($Entry in $Sorted) {
    [void][System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
      $Zip,
      $Entry.Full,
      $Entry.ArcName,
      [System.IO.Compression.CompressionLevel]::Optimal
    )
  }
} finally {
  $Zip.Dispose()
}

# Generate SHA256SUMS.txt in standard lowercase format (matches build.sh & GitHub releases)
$Hash = (Get-FileHash -Path $Out -Algorithm SHA256).Hash.ToLowerInvariant()
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($Sums, "$Hash  $ZipName`n", $Utf8NoBom)

Get-Item $Out, $Sums | Select-Object FullName, Length
Get-Content $Sums
