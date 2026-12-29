#Requires -Version 5.1
<#
.SYNOPSIS
    Builds the downloadable extension ZIP that is attached to a GitHub release.

.DESCRIPTION
    Stages exactly the files the extension needs into a folder named `CaptchX`,
    zips that folder into release/CaptchX-<version>.zip, and cleans up.
    Unzipping the result gives one folder that can be passed straight to
    "Load unpacked".

.EXAMPLE
    .\pack.ps1 -Version 1.0.0
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidatePattern('^\d+\.\d+\.\d+$')]
    [string] $Version
)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot

# Everything the extension loads at runtime. Anything not listed here stays out
# of the ZIP, so the package cannot drift from what was actually tested.
$runtime = @(
    'manifest.json'
    'background.js'
    'content.js'
    'offscreen.html'
    'offscreen.js'
    'options.html'
    'options.js'
    'options.css'
    'test.html'
    'selftest.js'
    'test.css'
    'lib/core.js'
    'lib/settings.js'
    'lib/model.js'
    'icons/icon16.png'
    'icons/icon32.png'
    'icons/icon48.png'
    'icons/icon128.png'
    'model/captcha.onnx.gz'
    'vendor/ort/ort.wasm.min.js'
    'vendor/ort/ort-wasm-simd-threaded.mjs'
    'vendor/ort/ort-wasm-simd-threaded.wasm.gz'
)
$docs = @('README.md', 'THIRD-PARTY-NOTICES.md')

$manifestVersion = (Get-Content (Join-Path $root 'manifest.json') -Raw | ConvertFrom-Json).version
if ($manifestVersion -ne $Version) {
    throw "manifest.json is $manifestVersion but -Version was $Version. Bump the manifest first."
}

foreach ($f in $runtime + $docs) {
    if (-not (Test-Path (Join-Path $root $f))) { throw "missing required file: $f" }
}

$stage = Join-Path ([IO.Path]::GetTempPath()) ('captchx-pack-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))
$pkg = Join-Path $stage 'CaptchX'   # the folder name the user ends up with

try {
    foreach ($f in $runtime + $docs) {
        $dest = Join-Path $pkg $f
        New-Item -ItemType Directory -Force -Path (Split-Path $dest) | Out-Null
        Copy-Item (Join-Path $root $f) $dest
    }

    $outDir = Join-Path $root 'release'
    New-Item -ItemType Directory -Force -Path $outDir | Out-Null
    $zip = Join-Path $outDir "CaptchX-$Version.zip"
    if (Test-Path $zip) { Remove-Item $zip -Force }

    # Compress-Archive in Windows PowerShell 5.1 writes "\" into the entry names,
    # which other systems unpack as one flat folder of oddly named files. Adding
    # the entries by hand keeps the "/" the ZIP format asks for.
    Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
    $archive = [IO.Compression.ZipFile]::Open($zip, [IO.Compression.ZipArchiveMode]::Create)
    try {
        foreach ($f in $runtime + $docs) {
            [void] [IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
                $archive, (Join-Path $pkg $f), "CaptchX/$f",
                [IO.Compression.CompressionLevel]::Optimal)
        }
    }
    finally {
        $archive.Dispose()
    }

    $size = (Get-Item $zip).Length
    $count = (Get-ChildItem $pkg -Recurse -File).Count
    Write-Host ('built {0}  ({1:N2} MB, {2} files)' -f $zip, ($size / 1MB), $count)
    Write-Host ('attach it:  gh release create v{0} "{1}"' -f $Version, $zip)
}
finally {
    Remove-Item $stage -Recurse -Force -ErrorAction SilentlyContinue
}
