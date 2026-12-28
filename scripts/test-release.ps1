#requires -Version 7.0
$ErrorActionPreference='Stop'
. "$PSScriptRoot/release-check.ps1"

function Assert-Refused([scriptblock]$Check) {
  try { & $Check } catch { return }
  throw 'Expected invalid release to be refused.'
}

$head='a'*40
$other='b'*40
$tag='browser-v0.1.1'
$receipt=@{commit=$head;tag=$tag;sha256=('c'*64)}
Assert-ReleaseSource $head $head $head $false
Assert-ReleaseReceipt $receipt $tag $head $receipt.sha256
Assert-Refused { Assert-ReleaseSource $head $other $head $false }
Assert-Refused { Assert-ReleaseSource $head $head $other $false }
Assert-Refused { Assert-ReleaseSource $head $head $head $true }
Assert-Refused { Assert-ReleaseReceipt $receipt $tag $head ('d'*64) }
Assert-Refused { Assert-ReleaseReceipt $receipt $tag $other $receipt.sha256 }
Assert-Refused { Assert-ReleaseReceipt $receipt 'desktop-v1.1.10' $head $receipt.sha256 }
Assert-Refused { New-ReleaseNotes 'local' '1.1.10' 'test' }
Assert-Refused { New-ReleaseNotes ('0'*40) '1.1.10' 'test' }
Assert-Refused { New-ReleaseNotes $head '1.01.10' 'test' }
if ((New-ReleaseNotes $head '1.1.10' 'Notes') -cne "<!-- FallVault/1 $head 1.1.10 -->`nNotes") { throw 'Invalid release notes header.' }
Assert-BrowserFiles "$PSScriptRoot/../browser-extension/dist"
Write-Output 'PASS release checks: local/remote tags, clean tree, commit, component, build hashes and popup imports'
