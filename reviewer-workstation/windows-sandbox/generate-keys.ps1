<#
.SYNOPSIS
  Generates the exact-version reviewer keys (visual and quorum) in an offline Windows Sandbox (ADR-0096 decision 3).
.DESCRIPTION
  Creates -KeyDir with an owner-only ACL (the signed-in user and SYSTEM), maps it read-write at C:\keys for this run
  only, and runs the candidate's enroll-reviewer.mjs twice inside the Sandbox:
    reviewer-visual.pem (purposes visual) and reviewer-quorum.pem (purposes quorum), both valid from and through
    -Version.
  The public allowlist entries come back through the results folder (enroll-visual.json, enroll-quorum.json) and are
  joined into allowlist-fragment.json, the entry to add to tools/release-governance/reviewer-allowlist.json. The host
  then requires -KeyDir to hold exactly the two keys, with different public keys, and the results to hold no private
  key. -KeyDir must be new or empty and outside every repository; nothing here overwrites a key.
.EXAMPLE
  .\generate-keys.ps1 -Version 2.0.0 -CandidateRepo D:\lba-release\2.0.0\cand -Kit D:\lba-sandbox\kit `
    -KeyDir $HOME\ecosystem-work\reviewer\secret\2.0.0 -Out D:\lba-release\2.0.0\results\keys
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$Version,
  [Parameter(Mandatory)][string]$CandidateRepo,
  [Parameter(Mandatory)][string]$KeyDir,
  [Parameter(Mandatory)][string]$Out,
  [string]$Kit, [string]$NodeDir,
  [string]$Reviewer = 'reviewer@vi-tech.nl',
  [switch]$Network,
  [Alias('WhatIf')][switch]$DryRun
)
$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'LbaSandbox.psm1') -Force
Start-LbaPlan -DryRun:$DryRun
Invoke-LbaMain {
  Assert-LbaNoNetwork ([bool]$Network)
  Assert-LbaArgument ($Version -match '^\d+\.\d+\.\d+$') "-Version must be X.Y.Z, got $Version"
  Assert-LbaArgument ($Reviewer -match '^[^\s''"]+@[^\s''"]+$') "-Reviewer is not a reviewer id: $Reviewer"
  Assert-LbaArgument (Test-Path -LiteralPath (Join-Path $CandidateRepo 'reviewer-workstation\enroll-reviewer.mjs')) "-CandidateRepo $CandidateRepo is not a candidate checkout"
  Assert-LbaKeyDirOutsideRepos -KeyDir $KeyDir -Others @($CandidateRepo, (Join-Path $PSScriptRoot '..\..'), $Out)
  if (Test-Path -LiteralPath $KeyDir) {
    Assert-LbaArgument (@(Get-ChildItem -LiteralPath $KeyDir -Force).Count -eq 0) "-KeyDir $KeyDir is not empty; keys are never overwritten (use a new folder)"
  }
  $kitInfo = Resolve-LbaKit -Kit $Kit -CandidateRepo $CandidateRepo -NodeDir $NodeDir
  $station = Get-LbaStationMaps -CandidateRepo $CandidateRepo -KitInfo $kitInfo
  Add-LbaStep 'key-folder' $KeyDir "create; owner-only ACL ($env:USERNAME and SYSTEM); read-write at C:\keys for this run only"
  if (-not (Test-LbaDryRun)) {
    New-Item -ItemType Directory -Force -Path $KeyDir | Out-Null
    $me = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    & icacls.exe $KeyDir /inheritance:r /grant:r "${me}:(OI)(CI)F" '*S-1-5-18:(OI)(CI)F' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "LBA_HOST: icacls could not restrict $KeyDir" }
  }
  $vars = @{ version = $Version; reviewer = $Reviewer }

  Invoke-LbaStation -Title "generate-keys $Version" -Out $Out -Maps $station.Maps -KeyDir $KeyDir -KeyMode Write -Body {
    foreach ($purpose in @('visual', 'quorum')) {
      $vars.purpose = $purpose
      [void](Invoke-LbaSandbox -Name "enroll $purpose" -Describe "candidate enroll-reviewer.mjs --key-out C:\keys\reviewer-$purpose.pem --valid-from $Version --valid-through $Version --purposes $purpose > enroll-$purpose.json" -Vars $vars -Script @'
if (Test-Path -LiteralPath ('C:\keys\reviewer-' + $V.purpose + '.pem')) { throw 'the key already exists' }
Invoke-LbaNativeTo -File node -Arguments @('C:\src\reviewer-workstation\enroll-reviewer.mjs', '--reviewer', $V.reviewer, '--key-out', ('C:\keys\reviewer-' + $V.purpose + '.pem'),
  '--valid-from', $V.version, '--valid-through', $V.version, '--purposes', $V.purpose) -Out ('C:\results\enroll-' + $V.purpose + '.json')
'@)
    }
  }

  Add-LbaStep 'host-check' $KeyDir 'exactly reviewer-visual.pem and reviewer-quorum.pem, two different public keys; allowlist-fragment.json'
  if (-not (Test-LbaDryRun)) {
    $names = @(Get-ChildItem -LiteralPath $KeyDir -Force | ForEach-Object { $_.Name } | Sort-Object)
    if (($names -join ',') -ne 'reviewer-quorum.pem,reviewer-visual.pem') { throw "LBA_GATE: $KeyDir holds '$($names -join ', ')', not exactly the two reviewer keys" }
    $entries = @()
    foreach ($purpose in @('visual', 'quorum')) {
      $doc = Get-Content -Raw -LiteralPath (Join-Path $Out "enroll-$purpose.json") | ConvertFrom-Json
      $e = $doc.$Reviewer
      if ($null -eq $e -or $e.validFrom -ne $Version -or $e.validThrough -ne $Version -or (@($e.purposes) -join ',') -ne $purpose -or $e.publicKeyPem -notmatch 'BEGIN PUBLIC KEY') {
        throw "LBA_GATE: enroll-$purpose.json is not a $purpose entry for $Reviewer valid for $Version"
      }
      $entries += $e
    }
    if ($entries[0].publicKeyPem -eq $entries[1].publicKeyPem) { throw 'LBA_GATE: the visual and quorum keys are the same key' }
    $fragment = [ordered]@{ $Reviewer = $entries }
    [IO.File]::WriteAllText((Join-Path $Out 'allowlist-fragment.json'), (ConvertTo-Json -InputObject $fragment -Depth 6) + "`n", (New-Object Text.UTF8Encoding($false)))
    Write-Output "generate-keys: two $Version keys in $KeyDir; public entries in $Out\allowlist-fragment.json"
  }
  Write-LbaPlan -Title "generate-keys $Version"
}
