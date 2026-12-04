# Stop the static server only when PID, creation time and command line all match the record.
# Never stops any other process.
param([Parameter(Mandatory)][string]$PidFile)
$ErrorActionPreference = 'Stop'
$rec = Get-Content $PidFile -Raw | ConvertFrom-Json
$w = Get-CimInstance Win32_Process -Filter "ProcessId=$($rec.pid)"
if (-not $w) { Write-Output "PID $($rec.pid) not running; nothing to stop"; exit 0 }
$sameStart = ([datetime]$rec.creationDate).ToUniversalTime().ToString('yyyyMMddHHmmss') -eq $w.CreationDate.ToUniversalTime().ToString('yyyyMMddHHmmss')
if (-not $sameStart -or $w.CommandLine -ne $rec.commandLine) { Write-Output "PID $($rec.pid) does not match the record (start or command line differs); NOT stopping"; exit 5 }
Stop-Process -Id $rec.pid
Write-Output "stopped PID $($rec.pid) ($($w.CommandLine))"
