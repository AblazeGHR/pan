# Portable copy of the incident candidate launcher for owned CI fixtures.
# Every runtime location must be supplied by the test; no practical defaults.
param(
    [Parameter(Mandatory=$true)][string]$Python,
    [Parameter(Mandatory=$true)][string]$Script,
    [Parameter(Mandatory=$true)][string]$Ledger,
    [Parameter(Mandatory=$true)][string]$Bridge,
    [Parameter(Mandatory=$true)][string]$Api,
    [Parameter(Mandatory=$true)][string]$OwnerLock,
    [int]$IntervalSeconds = 30
)
$ErrorActionPreference = 'Stop'
if ($IntervalSeconds -lt 1) { throw 'Invalid scan interval' }
try {
    $owner = [System.IO.File]::Open($OwnerLock, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
} catch {
    Write-Error 'Another candidate watcher holds the owner lock.'
    exit 1
}
try {
    while ($true) {
        & $Python -B -u $Script --api $Api --ledger $Ledger --bridge-data $Bridge --execute
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        Start-Sleep -Seconds $IntervalSeconds
    }
} finally { $owner.Dispose() }
