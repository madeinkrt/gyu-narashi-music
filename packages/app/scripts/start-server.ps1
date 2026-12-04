# Start the static server for the built app. Refuses if the port is in use.
# Records PID, creation time and command line of the started process.
# Usage: powershell -ExecutionPolicy Bypass -File start-server.ps1 -Dist <dist> -Port 18625 -Log <access.log> -PidFile <server.pid.json>
param([Parameter(Mandatory)][string]$Dist, [Parameter(Mandatory)][int]$Port, [Parameter(Mandatory)][string]$Log, [Parameter(Mandatory)][string]$PidFile)
$ErrorActionPreference = 'Stop'
$busy = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue
if ($busy) { Write-Output "port $Port is in use by PID $($busy[0].OwningProcess); not starting"; exit 3 }
$node = (Get-Command node).Source
$serve = Join-Path $PSScriptRoot 'serve.ts'
$p = Start-Process -FilePath $node -ArgumentList @("`"$serve`"", "`"$Dist`"", "$Port", "`"$Log`"") -PassThru -WindowStyle Hidden
Start-Sleep -Milliseconds 800
$w = Get-CimInstance Win32_Process -Filter "ProcessId=$($p.Id)"
if (-not $w) { Write-Output "server exited immediately"; exit 4 }
$rec = [ordered]@{ pid = $p.Id; creationDate = $w.CreationDate.ToString('o'); executablePath = $w.ExecutablePath; commandLine = $w.CommandLine; port = $Port; dist = $Dist; log = $Log }
$rec | ConvertTo-Json | Out-File -Encoding utf8 $PidFile
$rec | ConvertTo-Json
