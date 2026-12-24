# Install sample-tool on Windows.
$ErrorActionPreference = 'Stop'

if ($env:OS -ne 'Windows_NT') { throw 'this installer is for Windows' }

$here = Split-Path -Parent $PSScriptRoot
$target = Join-Path $env:LOCALAPPDATA 'sample-tool'
New-Item -ItemType Directory -Force -Path $target | Out-Null
Copy-Item -Recurse -Force (Join-Path $here 'src'), (Join-Path $here 'package.json') $target
Write-Output "installed to $target"
