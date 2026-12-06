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
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$hostDirectory = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\apps\host'))
$readyFile = Join-Path $DataDirectory 'host.json'
$projectFile = Join-Path $DataDirectory 'projects.json'
if ($Action -ne 'Status' -and -not $PSBoundParameters.ContainsKey('DataDirectory') -and
    (Test-Path -LiteralPath (Join-Path $DataDirectory 'fieldwork-installation.json') -PathType Leaf)) {
    throw 'Pass the managed Fieldwork data directory explicitly for Start, Stop or Pair.'
}

function Get-FieldworkHost {
    if (-not (Test-Path -LiteralPath $readyFile -PathType Leaf)) { return $null }
    try {
        $instance = Get-Content -LiteralPath $readyFile -Raw | ConvertFrom-Json
        $listener = Get-NetTCPConnection -State Listen -LocalAddress '127.0.0.1' -LocalPort $instance.port -ErrorAction SilentlyContinue
        if ($instance.port -eq $Port -and $instance.instance -match '^[a-f0-9-]{36}$' -and $listener.OwningProcess -eq $instance.pid) {
            return $instance
        }
    } catch {
        return $null
    }
    return $null
}

function Set-FieldworkEnvironment {
    param([string]$Name, $Value)
    if ($null -eq $Value) {
        Remove-Item -LiteralPath "Env:$Name" -ErrorAction SilentlyContinue
    } else {
        [Environment]::SetEnvironmentVariable($Name, $Value, 'Process')
    }
}

function Invoke-FieldworkHostCommand {
    param([string[]]$HostArguments)
    $settings = @{
        RAC_CONTROL_DIRECTORY = $DataDirectory
        RAC_HOST_DATABASE_PATH = $null
        RAC_HOST_PORT = "$Port"
    }
    $previous = @{}
    foreach ($key in $settings.Keys) {
        $previous[$key] = [Environment]::GetEnvironmentVariable($key, 'Process')
        Set-FieldworkEnvironment -Name $key -Value $settings[$key]
    }
    Push-Location -LiteralPath $hostDirectory
    try {
        & $node --import tsx src/server.ts --fieldwork-launch @HostArguments
        if ($LASTEXITCODE -ne 0) { throw "Fieldwork control validation failed with exit code $LASTEXITCODE." }
    } finally {
        Pop-Location
        foreach ($key in $settings.Keys) {
            Set-FieldworkEnvironment -Name $key -Value $previous[$key]
        }
    }
}

$running = Get-FieldworkHost
switch ($Action) {
    'Status' {
        if ($running) { "Fieldwork listening on http://127.0.0.1:$($running.port)" }
        elseif (Get-NetTCPConnection -State Listen -LocalAddress '127.0.0.1' -LocalPort $Port -ErrorAction SilentlyContinue) {
            throw "A listener is active on port $Port, but its Fieldwork readiness could not be verified."
        }
        else { 'Fieldwork is stopped.' }
    }
    'Stop' {
        if (-not $running) {
            if (Get-NetTCPConnection -State Listen -LocalAddress '127.0.0.1' -LocalPort $Port -ErrorAction SilentlyContinue) {
                throw "Refusing to stop the unverified listener on port $Port."
            }
            'Fieldwork is already stopped.'
            break
        }
        Invoke-FieldworkHostCommand -HostArguments @('--validate-launch', '--validate-running', '--validate-stop')
        $confirmedOwner = Get-FieldworkHost
        if (-not $confirmedOwner -or $confirmedOwner.instance -ne $running.instance -or $confirmedOwner.pid -ne $running.pid) {
            throw 'Fieldwork changed while validating the stop request.'
        }
        $process = Get-Process -Id $running.pid -ErrorAction SilentlyContinue
        [IO.File]::WriteAllText((Join-Path $DataDirectory 'stop'), $running.instance)
        if ($process -and -not $process.WaitForExit(15000)) {
            throw 'Fieldwork did not stop within 15 seconds. Check host.err.log.'
        }
        'Fieldwork stopped.'
    }
    'Pair' {
        if (-not $running) { throw 'Start Fieldwork before requesting a pairing code.' }
        Invoke-FieldworkHostCommand -HostArguments @('--pair')
    }
    'Start' {
        if ($running) {
            Invoke-FieldworkHostCommand -HostArguments @('--validate-launch', '--validate-running')
            "Fieldwork is already running on port $($running.port)."
            break
        }
        if (-not (Test-Path -LiteralPath (Join-Path $hostDirectory '..\web\dist\index.html') -PathType Leaf)) {
            throw 'Build Fieldwork with pnpm build first.'
        }
        if (Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue) {
            throw "Port $Port already has a listener."
        }
        $settings = @{
            RAC_PROJECTS_JSON = $null
            RAC_HOST_DATABASE_PATH = $null
            RAC_CONTROL_DIRECTORY = $DataDirectory
            RAC_HOST_PORT = "$Port"
        }
        $previous = @{}
        foreach ($key in $settings.Keys) {
            $previous[$key] = [Environment]::GetEnvironmentVariable($key, 'Process')
            Set-FieldworkEnvironment -Name $key -Value $settings[$key]
        }
        try {
            Invoke-FieldworkHostCommand -HostArguments @('--validate-launch')
            New-Item -ItemType Directory -Path $DataDirectory -Force | Out-Null
            if (-not (Test-Path -LiteralPath $projectFile -PathType Leaf)) {
                $acceptance = (New-Item -ItemType Directory -Path (Join-Path $DataDirectory 'Acceptance') -Force).FullName
                $allowlist = @(@{ id = 'acceptance'; displayName = 'Fieldwork acceptance'; path = $acceptance })
                [IO.File]::WriteAllText($projectFile, (ConvertTo-Json -InputObject $allowlist))
            }
            $env:RAC_PROJECTS_JSON = Get-Content -LiteralPath $projectFile -Raw
            $process = Start-Process -FilePath $node -ArgumentList @('--import', 'tsx', 'src/server.ts', '--fieldwork-launch') -WorkingDirectory $hostDirectory -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $DataDirectory 'host.out.log') -RedirectStandardError (Join-Path $DataDirectory 'host.err.log')
        } finally {
            foreach ($key in $settings.Keys) {
                Set-FieldworkEnvironment -Name $key -Value $previous[$key]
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
