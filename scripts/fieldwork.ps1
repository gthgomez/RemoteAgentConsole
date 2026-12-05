[CmdletBinding()]
param(
    [ValidateSet('Start', 'Stop', 'Status', 'Pair')]
    [string]$Action = 'Status',
    [string]$DataDirectory = (Join-Path $env:LOCALAPPDATA 'Fieldwork'),
    [ValidateRange(1024, 65535)]
    [int]$Port = 49318
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$DataDirectory = [IO.Path]::GetFullPath($DataDirectory)
$node = (Get-Command node.exe -CommandType Application).Source
$hostDirectory = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\apps\host'))
$readyFile = Join-Path $DataDirectory 'host.json'
$databasePath = Join-Path $DataDirectory 'host.sqlite'
$projectFile = Join-Path $DataDirectory 'projects.json'

function Get-FieldworkHost {
    if (-not (Test-Path -LiteralPath $readyFile -PathType Leaf)) { return $null }
    try {
        $instance = Get-Content -LiteralPath $readyFile -Raw | ConvertFrom-Json
        $listener = Get-NetTCPConnection -State Listen -LocalAddress '127.0.0.1' -LocalPort $instance.port -ErrorAction SilentlyContinue
        if ($instance.instance -match '^[a-f0-9-]{36}$' -and $listener.OwningProcess -eq $instance.pid) {
            return $instance
        }
    } catch {
        return $null
    }
    return $null
}

$running = Get-FieldworkHost
switch ($Action) {
    'Status' {
        if ($running) { "Fieldwork listening on http://127.0.0.1:$($running.port)" }
        else { 'Fieldwork is stopped.' }
    }
    'Stop' {
        if (-not $running) { 'Fieldwork is already stopped.'; break }
        $process = Get-Process -Id $running.pid -ErrorAction SilentlyContinue
        [IO.File]::WriteAllText((Join-Path $DataDirectory 'stop'), $running.instance)
        if ($process -and -not $process.WaitForExit(15000)) {
            throw 'Fieldwork did not stop within 15 seconds. Check host.err.log.'
        }
        'Fieldwork stopped.'
    }
    'Pair' {
        if (-not $running) { throw 'Start Fieldwork before requesting a pairing code.' }
        Push-Location -LiteralPath $hostDirectory
        $previousDatabase = $env:RAC_HOST_DATABASE_PATH
        try {
            $env:RAC_HOST_DATABASE_PATH = $databasePath
            & $node --import tsx src/server.ts --pair
            if ($LASTEXITCODE -ne 0) { throw "Fieldwork pairing failed with exit code $LASTEXITCODE." }
        } finally {
            $env:RAC_HOST_DATABASE_PATH = $previousDatabase
            Pop-Location
        }
    }
    'Start' {
        if ($running) { "Fieldwork is already running on port $($running.port)."; break }
        if (-not (Test-Path -LiteralPath (Join-Path $hostDirectory '..\web\dist\index.html') -PathType Leaf)) {
            throw 'Build Fieldwork with pnpm build first.'
        }
        if (Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue) {
            throw "Port $Port already has a listener."
        }
        New-Item -ItemType Directory -Path $DataDirectory -Force | Out-Null
        if (-not (Test-Path -LiteralPath $projectFile -PathType Leaf)) {
            $acceptance = (New-Item -ItemType Directory -Path (Join-Path $DataDirectory 'Acceptance') -Force).FullName
            $allowlist = @(@{ id = 'acceptance'; displayName = 'Fieldwork acceptance'; path = $acceptance })
            [IO.File]::WriteAllText($projectFile, (ConvertTo-Json -InputObject $allowlist))
        }
        $settings = @{
            RAC_PROJECTS_JSON = Get-Content -LiteralPath $projectFile -Raw
            RAC_HOST_DATABASE_PATH = $databasePath
            RAC_CONTROL_DIRECTORY = $DataDirectory
            RAC_HOST_PORT = "$Port"
            RAC_WEB_DIST_PATH = [IO.Path]::GetFullPath((Join-Path $hostDirectory '..\web\dist'))
        }
        $previous = @{}
        foreach ($key in $settings.Keys) {
            $previous[$key] = [Environment]::GetEnvironmentVariable($key, 'Process')
            [Environment]::SetEnvironmentVariable($key, $settings[$key], 'Process')
        }
        try {
            $process = Start-Process -FilePath $node -ArgumentList @('--import', 'tsx', 'src/server.ts') -WorkingDirectory $hostDirectory -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $DataDirectory 'host.out.log') -RedirectStandardError (Join-Path $DataDirectory 'host.err.log')
        } finally {
            foreach ($key in $settings.Keys) {
                [Environment]::SetEnvironmentVariable($key, $previous[$key], 'Process')
            }
        }
        $confirmed = $false
        try {
            $deadline = [DateTime]::UtcNow.AddSeconds(75)
            while (-not $process.HasExited -and [DateTime]::UtcNow -lt $deadline) {
                $instance = Get-FieldworkHost
                if ($instance -and $instance.pid -eq $process.Id -and $instance.port -eq $Port) {
                    $confirmed = $true
                    "Fieldwork started on http://127.0.0.1:$Port"
                    return
                }
                Start-Sleep -Milliseconds 500
            }
            throw "Fieldwork startup was not confirmed. Check the host logs in $DataDirectory."
        } finally {
            if (-not $confirmed -and -not $process.HasExited) {
                # A child stalled before claiming SQLite could still bind after the
                # launcher reports failure. Settle this exact owned process first.
                try {
                    $process.Kill()
                } catch {
                    if (-not $process.HasExited) { throw }
                }
                if (-not $process.WaitForExit(10000)) {
                    throw 'The unconfirmed Fieldwork process could not be stopped.'
                }
            }
            $process.Dispose()
        }
    }
}
