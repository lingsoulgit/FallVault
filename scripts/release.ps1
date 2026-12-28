#requires -Version 7.0
[CmdletBinding(DefaultParameterSetName='Package')]
param(
  [Parameter(Mandatory,ParameterSetName='Init')][switch]$InitializeKey,
  [Parameter(Mandatory,ParameterSetName='Package')][ValidateSet('desktop','browser')][string]$Component,
  [Parameter(ParameterSetName='Package')][switch]$Build,
  [Parameter(ParameterSetName='Package')][switch]$Publish,
  [Parameter(ParameterSetName='Package')][string]$NotesFile
)
$ErrorActionPreference='Stop'
$root=Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root
$repo='lingsoulgit/FallVault'
. "$PSScriptRoot/release-check.ps1"
function Invoke-SourceGit([string[]]$Arguments) {
  $rtk=Get-Command rtk.exe -ErrorAction SilentlyContinue
  if ($rtk) { $result=& $rtk.Source proxy git @Arguments }
  else { $result=& git @Arguments }
  if ($LASTEXITCODE -ne 0) { throw 'Cannot verify the Git source.' }
  return $result
}
function Get-SourceCommit {
  if (Invoke-SourceGit @('status','--porcelain','--untracked-files=normal')) { return 'local' }
  return Invoke-SourceGit @('rev-parse','HEAD')
}
$before=Get-SourceCommit
if ($Publish -and $before -eq 'local') { throw 'Commit all changes before publishing.' }
$name='FallVault.ReleaseSigning.v1'
$public=Join-Path $root 'src-tauri/update-key.txt'
if (!$IsWindows) { throw 'Windows CNG is required.' }
if (![Security.Cryptography.CngKey]::Exists($name)) {
  if (!$InitializeKey -or (Test-Path -LiteralPath $public)) { throw 'Signing key unavailable. Use the original Windows signing account.' }
  $key=[Security.Cryptography.CngKey]::Create([Security.Cryptography.CngAlgorithm]::ECDsaP256,$name)
} else {
  $key=[Security.Cryptography.CngKey]::Open($name)
}
$signer=[Security.Cryptography.ECDsaCng]::new($key)
$point=[Convert]::ToBase64String([byte[]](@(4)+$key.Export([Security.Cryptography.CngKeyBlobFormat]::EccPublicBlob)[8..71]))
if ($InitializeKey -and !(Test-Path -LiteralPath $public)) { Set-Content -LiteralPath $public -Value $point -Encoding ascii }
if ((Get-Content -Raw -LiteralPath $public).Trim() -cne $point) { throw 'Incorrect release signing key.' }
if ($InitializeKey) { Write-Output "Public key ready: $public"; return }

function Invoke-ReleaseTool([string]$Tool, [string[]]$Arguments) {
  $rtk=Get-Command rtk.exe -ErrorAction SilentlyContinue
  if ($rtk -and $Tool -in @('npm','cargo')) { & $rtk.Source $Tool @Arguments }
  else { & $Tool @Arguments }
  if ($LASTEXITCODE -ne 0) { throw "$Tool failed ($LASTEXITCODE)" }
}
$desktop=$Component -eq 'desktop'
if ($desktop) {
  $version=(Get-Content -Raw src-tauri/tauri.conf.json | ConvertFrom-Json).version
  if (!((Get-Content src-tauri/Cargo.toml) -contains "version = ""$version""")) { throw 'Desktop version mismatch.' }
  if ($version -ne (Get-Content -Raw package.json | ConvertFrom-Json).version) { throw 'Desktop package version mismatch.' }
  if ($Build) {
    Invoke-ReleaseTool npm @('run','build')
    Invoke-ReleaseTool cargo @('build','--manifest-path','src-tauri/Cargo.toml','--release','--locked')
  }
  $exe=Get-Item -LiteralPath 'src-tauri/target/release/fallvault.exe'
  if ($exe.VersionInfo.ProductVersion -notin @($version,"$version.0")) { throw "Unexpected executable version: $($exe.VersionInfo.ProductVersion)" }
  $asset='FallVault-windows-x64.zip'
  $files=@{'fallvault.exe'=$exe.FullName; 'resources/default-bg.png'=(Resolve-Path -LiteralPath 'src-tauri/resources/default-bg.png').Path}
} else {
  if ($Build) { Invoke-ReleaseTool npm @('--prefix','browser-extension','run','build') }
  $dir=(Resolve-Path -LiteralPath 'browser-extension/dist').Path
  $version=(Get-Content -Raw -LiteralPath "$dir/manifest.json" | ConvertFrom-Json).version
  if ($version -ne (Get-Content -Raw browser-extension/public/manifest.json|ConvertFrom-Json).version -or
      $version -ne (Get-Content -Raw browser-extension/package.json|ConvertFrom-Json).version) { throw 'Extension version mismatch.' }
  $asset='FallVault-Browser.zip'
  $files=@{}
  Assert-BrowserFiles $dir
  foreach($item in Get-ChildItem -LiteralPath $dir -Recurse -File) {
    $entry=[IO.Path]::GetRelativePath($dir,$item.FullName).Replace('\','/')
    if ($entry -cnotmatch '^(manifest\.json|index\.html|32x32\.png|128x128\.png|assets/(?:index-|popup-)[a-zA-Z0-9_-]+\.(js|css))$') { throw "Unexpected file: $entry" }
    $files[$entry]=$item.FullName
  }
  foreach($required in @('index.html','manifest.json','32x32.png','128x128.png')) {
    if (!$files.ContainsKey($required)) { throw "Missing file: $required" }
  }
}
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw 'Expected a stable major.minor.patch version.' }
$Component=$Component.ToLowerInvariant()
$tag="$Component-v$version"
$lock=if ($desktop) {'package-lock.json'} else {'browser-extension/package-lock.json'}
$locked=Get-Content -Raw -LiteralPath $lock | ConvertFrom-Json -AsHashtable
if ($version -ne $locked.version -or $version -ne $locked.packages[''].version) { throw 'Lockfile version mismatch.' }
$minimum=(Get-Content -Raw shared/release.json | ConvertFrom-Json).$Component.minimumPeer
if ($minimum -notmatch '^\d+\.\d+\.\d+$') { throw 'Missing compatibility policy.' }
if ($before -cne (Get-SourceCommit)) { throw 'Source changed during the build.' }
if ($Publish) {
  if (!$NotesFile -or !(Test-Path -LiteralPath $NotesFile -PathType Leaf)) { throw 'Supply -NotesFile for a public release.' }
  $localTag=Invoke-SourceGit @('rev-parse',"refs/tags/$tag^{commit}")
  $remoteTag=& gh api "repos/$repo/commits/$tag" --jq .sha
  if ($LASTEXITCODE -ne 0) { throw 'Cannot verify the remote tag commit.' }
  Assert-ReleaseSource $before $localTag $remoteTag $false
}
$out=Join-Path $root "dist-releases/$tag"
[IO.Directory]::CreateDirectory($out) | Out-Null
$path=Join-Path $out $asset
$receiptPath=Join-Path $out 'build.json'
$hashes=[ordered]@{}
foreach ($entry in ($files.Keys|Sort-Object)) {
  $file=Get-Item -LiteralPath $files[$entry]
  if (!$file.Length -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "Invalid file: $entry" }
  $hashes[$entry]=(Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
}
$summary=[Text.Encoding]::UTF8.GetBytes(($hashes|ConvertTo-Json -Compress))
$fingerprint=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($summary))
if ($Build -and $before -ne 'local') {
  @{tag=$tag;commit=$before;sha256=$fingerprint} | ConvertTo-Json | Set-Content -LiteralPath $receiptPath -Encoding utf8NoBOM
}
$commit='local'
if ($before -ne 'local' -and (Test-Path -LiteralPath $receiptPath)) {
  $receipt=Get-Content -Raw -LiteralPath $receiptPath | ConvertFrom-Json
  Assert-ReleaseReceipt $receipt $tag $before $fingerprint
  $commit=$before
}
if ($Publish -and $commit -eq 'local') { throw 'Missing receipt for this clean build. Use -Build first.' }
$metadata=[ordered]@{component=$Component;version=$version;minimumPeer=$minimum;commit=$commit;files=$hashes}
$manifest=[Text.Encoding]::UTF8.GetBytes(($metadata|ConvertTo-Json -Depth 4 -Compress))
$stream=[IO.File]::Create($path)
try {
  $archive=[IO.Compression.ZipArchive]::new($stream,[IO.Compression.ZipArchiveMode]::Create)
  try {
    $metaStream=$archive.CreateEntry('release.json').Open()
    try { $metaStream.Write($manifest,0,$manifest.Length) } finally { $metaStream.Dispose() }
    foreach($entry in ($files.Keys|Sort-Object)) {
      [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive,$files[$entry],$entry) | Out-Null
    }
  } finally { $archive.Dispose() }
} finally { $stream.Dispose() }
# Check the actual ZIP bytes against the build receipt before signing.
$check=[IO.Compression.ZipFile]::OpenRead($path)
try {
  foreach ($entry in $hashes.Keys) {
    $stream=$check.GetEntry($entry).Open()
    try {
      if ((Get-FileHash -Algorithm SHA256 -InputStream $stream).Hash -ne $hashes[$entry]) { throw "Changed during packaging: $entry" }
    } finally { $stream.Dispose() }
  }
} finally { $check.Dispose() }
$hash=(Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant()
$message=[Text.Encoding]::UTF8.GetBytes(("FallVault/1",$tag,$asset,$hash -join [char]10))
$signature=$signer.SignData($message,[Security.Cryptography.HashAlgorithmName]::SHA256)
[IO.File]::WriteAllBytes("$path.sig",$signature)
Write-Output "$tag  $path  SHA256 $hash"
if ($Publish) {
  $remoteTag=& gh api "repos/$repo/commits/$tag" --jq .sha
  if ($LASTEXITCODE -ne 0) { throw 'Cannot verify the remote tag commit.' }
  Assert-ReleaseSource (Get-SourceCommit) $commit $remoteTag $false
  $publishedNotes=Join-Path $out 'release-notes.md'
  $body=New-ReleaseNotes $commit $minimum (Get-Content -LiteralPath $NotesFile -Raw -Encoding utf8)
  Set-Content -LiteralPath $publishedNotes -Value $body -NoNewline -Encoding utf8NoBOM
  $releaseArgs=@('release','create',$tag,$path,"$path.sig",'--repo',$repo,'--verify-tag','--title',"FallVault $tag",'--notes-file',$publishedNotes)
  if (!$desktop) { $releaseArgs+='--latest=false' }
  Invoke-ReleaseTool gh $releaseArgs
}
