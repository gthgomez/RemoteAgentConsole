[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$InstallRoot,
    [Parameter(Mandatory)][string]$Source,
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$ExpectedSha256,
    [Parameter(Mandatory)][string]$MaintenanceOrigin,
    [Parameter(Mandatory)][ValidateRange(1024,65535)][int]$MaintenancePort,
    [string]$TaskName = 'Fieldwork Managed Supervisor',
    [switch]$Preflight
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath $InstallRoot).Path
$verified = (Resolve-Path -LiteralPath $Source).Path
$control = Join-Path $root 'supervisor'
$installed = Join-Path $control 'fieldwork-supervisor.mjs'
$startup = Join-Path $root 'Start-FieldworkManaged.ps1'
$journal = Join-Path $control 'journal.json'
$ready = Join-Path $control 'owner-maintenance-ready.json'
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source

function Confirm-OrdinaryPath([string]$Path) {
    $item = Get-Item -LiteralPath $Path -Force
    while ($item) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw 'Supervisor enrollment requires ordinary Windows filesystem paths.'
        }
        $item = if ($item -is [IO.DirectoryInfo]) { $item.Parent } else { $item.Directory }
    }
}
function Confirm-IdleJournal {
    $state = Get-Content -LiteralPath $journal -Raw | ConvertFrom-Json
    if ($state.pending -or ($state.PSObject.Properties['adoption'] -and
        $state.adoption.phase -ne 'completed')) {
        throw 'Let the active update or legacy adoption finish before replacing the supervisor.'
    }
}
foreach ($path in $verified,$installed,$startup,$journal) { Confirm-OrdinaryPath $path }
if ($verified -eq $installed) { throw 'Choose a staged supervisor source.' }
if ((Get-FileHash -Algorithm SHA256 -LiteralPath $verified).Hash -ine $ExpectedSha256) {
    throw 'The supervisor source differs from the reviewed hash.'
}

$task = Get-ScheduledTask -TaskName $TaskName
$actions = @($task.Actions)
if ($actions.Count -ne 1 -or $actions[0].WorkingDirectory -ne $root -or
    $actions[0].Arguments -notlike "*`"$startup`"*") {
    throw 'The scheduled task is not bound to the selected Fieldwork installation.'
}
Confirm-IdleJournal
if ($Preflight) {
    [pscustomobject]@{ Status = 'ready to enroll'; Supervisor = $ExpectedSha256; MaintenancePort = $MaintenancePort }
    return
}
if ([Console]::IsInputRedirected -or [Console]::IsOutputRedirected) {
    throw 'Install and enroll the supervisor from an interactive Windows owner terminal.'
}

$next = Join-Path $control ('.supervisor-' + [guid]::NewGuid() + '.tmp')
$prior = Join-Path $control ('fieldwork-supervisor-prior-' + [guid]::NewGuid() + '.mjs')
[IO.File]::Copy($verified, $next, $false)
if ((Get-FileHash -Algorithm SHA256 -LiteralPath $next).Hash -ine $ExpectedSha256) {
    throw 'The prepared supervisor differs from the reviewed hash.'
}
try {
    if ((Get-ScheduledTask -TaskName $TaskName).State -eq 'Running') {
        Stop-ScheduledTask -TaskName $TaskName
    }
    $deadline = [DateTimeOffset]::UtcNow.AddSeconds(15)
    while ((Get-ScheduledTask -TaskName $TaskName).State -eq 'Running') {
        if ([DateTimeOffset]::UtcNow -ge $deadline) { throw 'The supervisor is still running.' }
        Start-Sleep -Milliseconds 250
    }
    Confirm-IdleJournal
    [IO.File]::Replace($next, $installed, $prior)
    try {
        & $node $installed maintenance-enroll $root $MaintenanceOrigin $MaintenancePort
        if ($LASTEXITCODE -ne 0) { throw "Maintenance enrollment exited $LASTEXITCODE." }
    } catch {
        [IO.File]::Replace($prior, $installed, $null)
        throw
    }
} finally {
    if (Test-Path -LiteralPath $next) { Remove-Item -LiteralPath $next }
    $startedAfter = [DateTimeOffset]::UtcNow
    if ((Get-ScheduledTask -TaskName $TaskName).State -ne 'Running') {
        Start-ScheduledTask -TaskName $TaskName
    }
}

$deadline = [DateTimeOffset]::UtcNow.AddSeconds(30)
do {
    $witness = if (Test-Path -LiteralPath $ready) {
        Get-Content -LiteralPath $ready -Raw | ConvertFrom-Json
    }
    if ($witness -and $witness.supervisorDigest -ieq $ExpectedSha256 -and
        $witness.port -eq $MaintenancePort -and
        ([DateTimeOffset]$witness.startedAt).ToUniversalTime() -ge $startedAfter -and
        (Get-ScheduledTask -TaskName $TaskName).State -eq 'Running') {
        $listener = Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort $MaintenancePort -State Listen -ErrorAction SilentlyContinue
        if ($listener -and $listener.OwningProcess -eq $witness.pid) {
            [pscustomobject]@{ MaintenancePort = $MaintenancePort; Supervisor = $ExpectedSha256; Status = 'listening' }
            return
        }
    }
    Start-Sleep -Milliseconds 500
} while ([DateTimeOffset]::UtcNow -lt $deadline)
throw "The scheduled supervisor did not prove its maintenance listener. Retained supervisor backup: $prior"
