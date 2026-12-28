# Pure release checks shared by the packager and offline tests.
function Assert-ReleaseSource([string]$HeadCommit,[string]$LocalTag,[string]$RemoteTag,[bool]$Dirty) {
  if ($Dirty -or $HeadCommit -cnotmatch '^[0-9a-f]{40}$' -or $HeadCommit -eq ('0'*40)) { throw 'Publishing requires a clean committed tree.' }
  if ($LocalTag -cne $HeadCommit -or $RemoteTag -cne $HeadCommit) { throw 'HEAD and both release tag commits must match.' }
}

function New-ReleaseNotes([string]$Commit,[string]$Minimum,[string]$Notes) {
  if ($Commit -cnotmatch '^[0-9a-f]{40}$' -or $Commit -eq ('0'*40) -or
      $Minimum -cnotmatch '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$') { throw 'Invalid release metadata.' }
  return "<!-- FallVault/1 $Commit $Minimum -->`n$Notes"
}

function Assert-ReleaseReceipt($Receipt,[string]$Tag,[string]$Commit,[string]$Hash) {
  if ($Receipt.tag -cne $Tag -or $Receipt.commit -cne $Commit -or $Receipt.sha256 -cne $Hash) {
    throw 'Build output differs from the recorded clean build. Build the tagged commit first.'
  }
}

function Assert-BrowserFiles([string]$Directory) {
  $manifest=Get-Content -Raw -LiteralPath "$Directory/manifest.json" | ConvertFrom-Json
  $source=Get-Content -Raw -LiteralPath "$PSScriptRoot/../browser-extension/public/manifest.json" | ConvertFrom-Json
  if ($source.key -cne $manifest.key -or $manifest.name -cne 'FallVault' -or $manifest.manifest_version -ne 3 -or
      $manifest.action.default_popup -cne 'index.html' -or $manifest.icons.'32' -cne '32x32.png' -or $manifest.icons.'128' -cne '128x128.png') {
    throw 'Unexpected extension manifest.'
  }
  $html=Get-Content -Raw -LiteralPath "$Directory/index.html"
  $css=$false
  $popup=$false
  $scripts=[Collections.Generic.Queue[string]]::new()
  $checked=[Collections.Generic.HashSet[string]]::new()
  foreach ($match in [regex]::Matches($html,'(?i)\b(?:href|src)\s*=\s*["'']([^"'']+)["'']')) {
    $file=$match.Groups[1].Value -replace '^\./',''
    if ($file -cnotmatch '^(?:assets/(?:index|popup)-[a-zA-Z0-9_-]+\.(?:js|css)|(?:32|128)x(?:32|128)\.png)$' -or
        !(Test-Path -LiteralPath "$Directory/$file" -PathType Leaf)) { throw "Missing or invalid resource: $file" }
    if ($file.EndsWith('.css')) {
      $styles=Get-Content -Raw -LiteralPath "$Directory/$file"
      if ([string]::IsNullOrWhiteSpace($styles)) { throw 'Empty CSS file.' }
      foreach ($ref in [regex]::Matches($styles,'(?i)url\(\s*[''"]?([^''"\s)]+)')) {
        $url=$ref.Groups[1].Value
        if ($url.StartsWith('data:') -or $url.StartsWith('#')) { continue }
        if ($url -cnotin @('../32x32.png','../128x128.png') -or !(Test-Path -LiteralPath "$Directory/assets/$url" -PathType Leaf)) {
          throw "Missing or invalid stylesheet asset: $url"
        }
      }
      $css=$true
    }
    if ($file.EndsWith('.js')) { $scripts.Enqueue($file) }
  }
  while ($scripts.Count) {
    $file=$scripts.Dequeue()
    if (!$checked.Add($file)) { continue }
    $js=Get-Content -Raw -LiteralPath "$Directory/$file"
    if ([string]::IsNullOrWhiteSpace($js)) { throw "Empty script: $file" }
    foreach ($dep in [regex]::Matches($js,'(?:\bimport\s*(?:\(\s*)?|\bfrom\s*)["'']([^"'']+\.js)["'']')) {
      $chunk=$dep.Groups[1].Value
      if ($chunk -cnotmatch '^\./(?:popup|index)-[a-zA-Z0-9_-]+\.js$' -or
          !(Test-Path -LiteralPath "$Directory/assets/$chunk" -PathType Leaf)) { throw "Missing or invalid chunk: $chunk" }
      $scripts.Enqueue('assets/'+$chunk.Substring(2))
      if ($chunk.StartsWith('./popup-')) { $popup=$true }
    }
  }
  if (!$css -or !$popup) { throw 'Missing stylesheet or popup entry.' }
}
