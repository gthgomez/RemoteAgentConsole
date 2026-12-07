# Builds an independent Fieldwork release without opening application state.
[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [string]$Repository,

    [Parameter(Mandatory)]
    [ValidatePattern('^[0-9a-f]{40}$')]
    [string]$Revision,

    [Parameter(Mandatory)]
    [string]$InstallRoot,

    [switch]$Offline
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Get-PlainAbsolutePath([string]$Path) {
    if ($Path -notmatch '^[a-zA-Z]:[\\/]' -or -not [IO.Path]::IsPathFullyQualified($Path)) {
        throw 'Release staging requires absolute paths.'
    }
    $full = [IO.Path]::GetFullPath($Path)
    $root = [IO.Path]::GetPathRoot($full)
    if ($full -eq $root) { throw 'A drive root cannot be used for release staging.' }
    $current = $root
    foreach ($part in ($full.Substring($root.Length) -split '[\\/]')) {
        if (!$part) { continue }
        if ($part.EndsWith('.') -or $part.EndsWith(' ') -or $part.Contains(':')) {
            throw 'Release staging rejected an ambiguous path component.'
        }
        $current = Join-Path $current $part
        if (
            (Test-Path -LiteralPath $current) -and
            ((Get-Item -LiteralPath $current -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)
        ) {
            throw 'Release staging rejected a symbolic link or junction in the destination or source root.'
        }
    }
    return $full.TrimEnd([char[]]'\/')
}

function Test-Within([string]$Path, [string]$Parent) {
    return [string]::Equals($Path, $Parent, [StringComparison]::OrdinalIgnoreCase) -or
        $Path.StartsWith($Parent + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)
}

function Invoke-Checked([string]$Executable, [string[]]$Arguments) {
    & $Executable @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "$(Split-Path -Leaf $Executable) exited with code $LASTEXITCODE."
    }
}

function Get-Sha256([string]$Path) {
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Assert-ArchivePath([string]$Path) {
    foreach ($part in $Path.Split('/')) {
        if (
            $part -notmatch '^[a-zA-Z0-9._-]+$' -or
            $part.EndsWith('.') -or
            $part -match '^(?:\.git|\.env(?:\..*)?|\.npmrc|\.netrc|\.pypirc|id_rsa|id_ed25519)$' -or
            $part -match '\.(?:pem|pfx|p12|key|kdbx)$' -or
            $part -match '^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\.|$)'
        ) {
            throw 'The Git tree contains a path unsuitable for a portable release.'
        }
    }
}

$source = Get-PlainAbsolutePath $Repository
$installation = Get-PlainAbsolutePath $InstallRoot
if ((Test-Within $source $installation) -or (Test-Within $installation $source)) {
    throw 'The source checkout and release installation must be independent directories.'
}

$git = (Get-Command git.exe -CommandType Application | Select-Object -First 1).Source
$tar = (Get-Command tar.exe -CommandType Application | Select-Object -First 1).Source
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$pnpm = (Get-Command pnpm -CommandType ExternalScript, Application | Select-Object -First 1).Source
$gitArgs = @('--no-replace-objects', '-C', $source)
$repoRoot = Invoke-Checked $git ($gitArgs + @('rev-parse', '--show-toplevel'))
if ($source -ne (Get-PlainAbsolutePath $repoRoot)) {
    throw 'Repository must point to the checkout root.'
}

$revisionHash = (Invoke-Checked $git ($gitArgs + @('rev-parse', '--verify', "$Revision^{commit}"))).Trim()
if ($revisionHash -cne $Revision) {
    throw 'Revision must be the exact lowercase Git commit ID.'
}

$tracked = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
$directories = [Collections.Generic.Dictionary[string, string]]::new([StringComparer]::OrdinalIgnoreCase)
foreach ($record in (Invoke-Checked $git ($gitArgs + @('ls-tree', '-r', '--full-tree', $Revision)))) {
    if ($record -notmatch '^100(?:644|755) blob [a-f0-9]{40}\t(.+)$') {
        throw 'The Git tree contains a link, submodule, or unsupported archive member.'
    }
    $name = $Matches[1]
    Assert-ArchivePath $name
    if ($name.Split('/')[0] -in @('node_modules', 'release.json', '.fieldwork-source.tar')) {
        throw 'The Git tree contains a reserved release path.'
    }
    if (!$tracked.Add($name)) { throw 'The Git tree contains a case collision.' }
    $parent = $name.Split('/')
    for ($count = 1; $count -lt $parent.Length; $count += 1) {
        $directory = $parent[0..($count - 1)] -join '/'
        if ($directories.ContainsKey($directory) -and $directories[$directory] -cne $directory) {
            throw 'The Git tree contains case-colliding directories.'
        }
        $directories[$directory] = $directory
    }
}
foreach ($name in $tracked) {
    if ($directories.ContainsKey($name) -or $name.Split('/') -contains 'node_modules') {
        throw 'The Git tree contains a file-directory collision or checked-in dependencies.'
    }
}

$releases = Get-PlainAbsolutePath (Join-Path $installation 'releases')
[void][IO.Directory]::CreateDirectory($releases)
$release = Get-PlainAbsolutePath (Join-Path $releases $Revision)
if (Test-Path -LiteralPath $release) {
    throw 'This revision already has a release directory. Preserve it for recovery and inspect its release.json.'
}
# New-Item without Force claims the previously absent version directory. Its
# final location keeps pnpm's absolute Windows junctions valid after publication.
[void](New-Item -ItemType Directory -Path $release)

$archiveName = '.fieldwork-source.tar'
$archive = Join-Path $release $archiveName
Invoke-Checked $git ($gitArgs + @('archive', '--format=tar', "--output=$archive", $Revision))
$archived = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
foreach ($entry in (Invoke-Checked $tar @('-tf', $archive))) {
    $name = $entry.TrimEnd('/')
    Assert-ArchivePath $name
    if (
        !$archived.Add($name) -or
        ($entry.EndsWith('/') -and !$directories.ContainsKey($name)) -or
        (!$entry.EndsWith('/') -and !$tracked.Contains($name))
    ) {
        throw 'The archive does not match the validated Git tree.'
    }
}
Invoke-Checked $tar @('-xf', $archive, '-C', $release)
$archiveHash = Get-Sha256 $archive

$hostRelative = 'apps/host/src/server.ts'
$webRelative = 'apps/web/dist/index.html'
foreach ($required in @($hostRelative, 'pnpm-lock.yaml', 'package.json')) {
    if (
        !$archived.Contains($required) -or
        !(Test-Path -LiteralPath (Join-Path $release $required) -PathType Leaf)
    ) {
        throw 'The archive is missing required Fieldwork source files.'
    }
}

# Keep hashes of Git-archived bytes so package installation and verification
# must leave the release source bound to the candidate commit.
$sourceHashes = [ordered]@{}
foreach ($name in ($tracked | Sort-Object -CaseSensitive)) {
    if ($archived.Contains($name)) { $sourceHashes[$name] = Get-Sha256 (Join-Path $release $name) }
}

$inheritedLaunch = @(Get-ChildItem Env: | Where-Object Name -Match '^(?:RAC_|(?:VITE_API_BASE_URL|NODE_OPTIONS|NODE_PATH|TSX_TSCONFIG_PATH)$)')
Push-Location -LiteralPath $release
try {
    foreach ($entry in $inheritedLaunch) {
        Remove-Item -LiteralPath ('Env:' + $entry.Name) -ErrorAction SilentlyContinue
    }
    $packageManager = (Get-Content -LiteralPath 'package.json' -Raw | ConvertFrom-Json).packageManager
    if ($packageManager -notmatch '^pnpm@([0-9]+\.[0-9]+\.[0-9]+)$') {
        throw 'The staged checkout must specify an exact pnpm version.'
    }
    $expectedVersion = $Matches[1]
    $actualVersion = (Invoke-Checked $pnpm @('--version') | Select-Object -Last 1).Trim()
    if ($actualVersion -cne $expectedVersion) {
        throw 'The staged checkout did not resolve its pinned pnpm version.'
    }
    $installArgs = @('--config.package-import-method=copy', 'install', '--frozen-lockfile')
    if ($Offline) { $installArgs += '--offline' }
    Invoke-Checked $pnpm $installArgs
    Invoke-Checked $pnpm @('verify')
    Invoke-Checked $pnpm @('build')

    Push-Location -LiteralPath (Join-Path $release 'apps/host')
    try {
        Invoke-Checked $node @(
            '--import', 'tsx', '--input-type=module', '-e',
            "import Database from 'better-sqlite3'; const database = new Database(':memory:'); database.close();"
        )
    } finally {
        Pop-Location
    }
    foreach ($entry in $sourceHashes.GetEnumerator()) {
        $path = Get-PlainAbsolutePath (Join-Path $release $entry.Key)
        if ((Get-Sha256 $path) -cne $entry.Value) {
            throw 'The staged Git source changed during validation.'
        }
    }
    if ((Get-Sha256 $archive) -cne $archiveHash) {
        throw 'The staged Git archive changed during validation.'
    }
    if (!(Test-Path -LiteralPath (Join-Path $release $webRelative) -PathType Leaf)) {
        throw 'The Fieldwork build did not produce its PWA index.'
    }
    $webDirectory = Get-PlainAbsolutePath (Join-Path $release 'apps/web/dist')
    $webFiles = @(
        Get-ChildItem -LiteralPath $webDirectory -Recurse -Force | ForEach-Object {
            if ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) {
                throw 'The PWA build contains a symbolic link or junction.'
            }
            if (!$_.PSIsContainer) {
                $path = [IO.Path]::GetRelativePath($release, $_.FullName).Replace('\', '/')
                [ordered]@{ path = $path; sha256 = (Get-Sha256 $_.FullName) }
            }
        } | Sort-Object -Property { $_.path }
    )
    $sealCode = 'import { pathToFileURL } from "node:url"; const { releaseArtifactTree } = await import(pathToFileURL(process.argv[2])); console.log(JSON.stringify(await releaseArtifactTree(process.argv[1])));'
    $sealComputer = Get-PlainAbsolutePath (Join-Path $PSScriptRoot 'fieldwork-supervisor.mjs')
    $artifactTree = (Invoke-Checked $node @('--no-warnings', '--input-type=module', '-e', $sealCode, $release, $sealComputer)) | ConvertFrom-Json
} finally {
    foreach ($entry in $inheritedLaunch) {
        [Environment]::SetEnvironmentVariable($entry.Name, $entry.Value, 'Process')
    }
    Pop-Location
}
$manifest = [ordered]@{
    schemaVersion = 1
    revision = $Revision
    validatedAt = [DateTimeOffset]::UtcNow.ToString('o')
    validation = [ordered]@{
        install = 'passed'
        verify = 'passed'
        build = 'passed'
        runtimeDependencies = 'passed'
    }
    artifactTree = $artifactTree
    archive = [ordered]@{ path = $archiveName; sha256 = $archiveHash }
    webFiles = $webFiles
    webIndex = [ordered]@{ path = $webRelative; sha256 = (Get-Sha256 (Join-Path $release $webRelative)) }
    hostEntry = [ordered]@{ path = $hostRelative; sha256 = $sourceHashes[$hostRelative] }
}
$pending = Join-Path $release "release.$([Guid]::NewGuid().ToString('N')).pending"
$bytes = [Text.Encoding]::UTF8.GetBytes(($manifest | ConvertTo-Json -Depth 5) + [Environment]::NewLine)
$file = [IO.File]::Open($pending, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
try {
    $file.Write($bytes)
    $file.Flush($true)
} finally {
    $file.Dispose()
}
# The supervisor can admit this revision only after this same-directory rename.
[IO.File]::Move($pending, (Join-Path $release 'release.json'))

[ordered]@{ revision = $Revision; releaseDirectory = $release; validation = $manifest.validation } |
    ConvertTo-Json -Depth 5
