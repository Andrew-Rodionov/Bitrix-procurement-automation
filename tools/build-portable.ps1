$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path $PSScriptRoot -Parent
$phpSource = Join-Path $projectRoot '.runtime/php'
$appSource = Join-Path $projectRoot 'openai-demo'
$outputDir = Join-Path $projectRoot 'tmp'
$archive = Join-Path $outputDir 'bitrx-portable.zip'
$buildId = [Guid]::NewGuid().ToString('N')
$stage = Join-Path $outputDir ("portable-build-" + $buildId)
$tempArchive = Join-Path $outputDir ("portable-build-" + $buildId + '.zip')

if (-not [Environment]::Is64BitProcess) { throw 'Run this script in 64-bit PowerShell.' }
foreach ($name in @('php.exe', 'php.ini', 'cacert.pem', 'api-ca.pem')) {
    if (-not (Test-Path -LiteralPath (Join-Path $phpSource $name) -PathType Leaf)) {
        throw "Missing PHP runtime file: $name. Prepare .runtime/php first."
    }
}
New-Item -ItemType Directory -Path $outputDir -Force | Out-Null
New-Item -ItemType Directory -Path $stage | Out-Null
try {
    $appDest = Join-Path $stage 'openai-demo'
    $phpDest = Join-Path $stage '.runtime/php'
    New-Item -ItemType Directory -Path $appDest, $phpDest, (Join-Path $phpDest 'ext') -Force | Out-Null

    foreach ($name in @('lib', 'public', 'src', 'router.php', 'start.ps1', 'stop.ps1', 'suppliers.txt', 'worker.php', 'install-api-root.ps1')) {
        Copy-Item -LiteralPath (Join-Path $appSource $name) -Destination $appDest -Recurse
    }
    Get-ChildItem -LiteralPath $phpSource -File | Where-Object {
        $_.Extension -in @('.dll', '.pem', '.crt', '.txt') -or $_.Name -in @('php.exe', 'php.ini')
    } | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination $phpDest }

    $iniPath = Join-Path $phpDest 'php.ini'
    $ini = [IO.File]::ReadAllText($iniPath)
    $ini = $ini -replace '(?m)^\s*extension_dir\s*=.*$', 'extension_dir=".runtime/php/ext"'
    $ini = $ini -replace '(?m)^\s*curl\.cainfo\s*=.*$', 'curl.cainfo=".runtime/php/cacert.pem"'
    $ini = $ini -replace '(?m)^\s*openssl\.cafile\s*=.*$', 'openssl.cafile=".runtime/php/cacert.pem"'
    foreach ($match in [regex]::Matches($ini, '(?m)^\s*(?:zend_)?extension\s*=\s*"?([\w.-]+)"?\s*(?:;[^\r\n]*)?$')) {
        $name = $match.Groups[1].Value
        if (-not $name.EndsWith('.dll')) { $name = "php_$name.dll" }
        Copy-Item -LiteralPath (Join-Path $phpSource "ext/$name") -Destination (Join-Path $phpDest 'ext')
    }
    [IO.File]::WriteAllText($iniPath, $ini, [Text.UTF8Encoding]::new($false))

    foreach ($name in @('vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll', 'msvcp140_1.dll', 'msvcp140_2.dll', 'msvcp140_atomic_wait.dll', 'msvcp140_codecvt_ids.dll')) {
        $source = Join-Path $phpSource $name
        if (-not (Test-Path -LiteralPath $source)) { $source = Join-Path ([Environment]::SystemDirectory) $name }
        Copy-Item -LiteralPath $source -Destination $phpDest -Force
    }

    @(
        '@echo off'
        'cd /d "%~dp0"'
        'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0openai-demo\start.ps1"'
        'if errorlevel 1 pause'
    ) | Set-Content -LiteralPath (Join-Path $stage 'start.cmd') -Encoding Ascii
    @(
        'Windows 10/11 x64. Extract the entire archive into a writable folder.'
        'Copy your .env next to start.cmd. Use API_CA_BUNDLE=.runtime/php/api-ca.pem.'
        'Double-click start.cmd, sign into your mailbox and select a sent subject to restore supplier replies.'
        'No local procurement history, credentials or API key are included.'
    ) | Set-Content -LiteralPath (Join-Path $stage 'README.txt') -Encoding Ascii

    Push-Location -LiteralPath $stage
    try {
        & (Join-Path $phpDest 'php.exe') -c $iniPath -r 'exit(PHP_VERSION_ID >= 80200 && extension_loaded(''curl'') && extension_loaded(''openssl'') && extension_loaded(''mbstring'') && extension_loaded(''iconv'') && extension_loaded(''zip'') ? 0 : 1);'
        if ($LASTEXITCODE -ne 0) { throw 'Packaged PHP failed the runtime check.' }
    } finally { Pop-Location }

    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::CreateFromDirectory($stage, $tempArchive)
    $zip = [IO.Compression.ZipFile]::OpenRead($tempArchive)
    try {
        $entries = @($zip.Entries | ForEach-Object { $_.FullName.Replace('\', '/') })
        foreach ($required in @('start.cmd', '.runtime/php/php.exe', 'openai-demo/public/index.php')) {
            if ($required -notin $entries) { throw "Missing archive entry: $required" }
        }
        if ($entries | Where-Object { $_ -match '(?i)(^|/)\.env(?:$|\.)|^\.runtime/(?!php/)' }) {
            throw 'Unexpected configuration or runtime data in archive.'
        }
    } finally { $zip.Dispose() }
    Move-Item -LiteralPath $tempArchive -Destination $archive -Force
    Write-Host "Portable archive: $archive"
} finally {
    $resolvedOutput = (Resolve-Path -LiteralPath $outputDir).Path
    $resolvedStage = (Resolve-Path -LiteralPath $stage).Path
    if ($resolvedStage.StartsWith($resolvedOutput + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
        Remove-Item -LiteralPath $resolvedStage -Recurse -Force
    }
    if (Test-Path -LiteralPath $tempArchive) { Remove-Item -LiteralPath $tempArchive -Force }
}
