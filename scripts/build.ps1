#!/usr/bin/env pwsh
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$Ver = (Get-Content (Join-Path $Root 'manifest.json') -Raw | ConvertFrom-Json).version
$Dist = Join-Path $Root 'dist'
New-Item -ItemType Directory -Force -Path $Dist | Out-Null
$Out = Join-Path $Dist "native-dark-selector-v$Ver-chrome.zip"
if (Test-Path $Out) { Remove-Item -Force $Out }
$Items = @('manifest.json','background.js','content.js','shared.js','popup.html','popup.js','popup.css','icons','styles') | ForEach-Object { Join-Path $Root $_ }
Compress-Archive -Path $Items -DestinationPath $Out -CompressionLevel Optimal
Get-Item $Out | Select-Object FullName, Length
