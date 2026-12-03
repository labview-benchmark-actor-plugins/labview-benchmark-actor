# bootstrap.ps1 -- runs INSIDE the Windows Sandbox as System. Prepares the station from the read-only kit maps:
#   -Lbabus <path>  copies the pinned lbabus to C:\lba-tools\lbabus\lbabus.exe and requires its SHA-256 to equal
#                   -LbabusSha256 (the candidate's release-components.json pin); prints LBABUS_SHA256=<hex>
#   -VsCodeZip <p>  unzips VS Code into C:\Program Files\Microsoft VS Code (no data\ folder, so the standard profile
#                   paths apply); prints VSCODE=<version>
# Always prints NODE=<version> from the node mapped at C:\Program Files\nodejs.
param([string]$Lbabus, [string]$LbabusSha256, [string]$VsCodeZip)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$node = 'C:\Program Files\nodejs\node.exe'
if (-not (Test-Path -LiteralPath $node)) { throw "no node at $node" }
Write-Output "NODE=$((Get-Item -LiteralPath $node).VersionInfo.ProductVersion)"
if ($Lbabus) {
  if ($LbabusSha256 -notmatch '^[0-9a-f]{64}$') { throw '-LbabusSha256 must be the 64-hex pin' }
  New-Item -ItemType Directory -Force -Path 'C:\lba-tools\lbabus' | Out-Null
  Copy-Item -LiteralPath $Lbabus -Destination 'C:\lba-tools\lbabus\lbabus.exe' -Force
  $h = (Get-FileHash -Algorithm SHA256 -LiteralPath 'C:\lba-tools\lbabus\lbabus.exe').Hash.ToLowerInvariant()
  Write-Output "LBABUS_SHA256=$h"
  if ($h -ne $LbabusSha256) { throw "lbabus hashes to $h, not the pinned $LbabusSha256" }
}
if ($VsCodeZip) {
  $dir = 'C:\Program Files\Microsoft VS Code'
  if (-not (Test-Path -LiteralPath "$dir\Code.exe")) {
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    # tar (bsdtar, in-box) reads zip archives and is much faster than Expand-Archive on Windows PowerShell 5.1.
    & "$env:SystemRoot\System32\tar.exe" -xf $VsCodeZip -C $dir
    if ($LASTEXITCODE -ne 0) { throw "tar could not unpack $VsCodeZip ($LASTEXITCODE)" }
  }
  if (Test-Path -LiteralPath "$dir\data") { throw "$dir\data exists: a portable VS Code would not use the standard profile paths" }
  Write-Output "VSCODE=$((Get-Item -LiteralPath "$dir\Code.exe").VersionInfo.ProductVersion)"
}
exit 0
