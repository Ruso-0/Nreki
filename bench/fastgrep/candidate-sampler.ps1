# Windows-only helper for candidate-windows.mjs. A new file per server, never per query.
param([switch]$PowerOnly, [int]$ServerPid, [string]$OutputFile, [string]$StopFile)
$ErrorActionPreference = 'Stop'

function Assert-LinePower {
    $batteries = @(Get-CimInstance -Namespace root/wmi -ClassName BatteryStatus)
    if (!$batteries.Count) { throw 'PowerOnline unknown' }
    foreach ($battery in $batteries) {
        if ($true -ne $battery.PowerOnline) { throw 'PowerOnline false or unknown' }
    }
}

Assert-LinePower
if ($PowerOnly) { [Console]::WriteLine('ONLINE'); exit 0 }

$server = [System.Diagnostics.Process]::GetProcessById($ServerPid)
$instance = $server.ProcessName + ':' + $ServerPid
$counter = [System.Diagnostics.PerformanceCounter]::new('Process V2', 'IO Other Operations/sec', $instance, $true)
$file = [System.IO.File]::Open($OutputFile, 'CreateNew', 'Write', 'Read')
try {
    $csv = [System.IO.StreamWriter]::new($file)
    $csv.AutoFlush = $true
    $csv.WriteLine('t,userMs,kernelMs,srvOtherOpsPs,otherOps,powerOnline')
    $clock = [System.Diagnostics.Stopwatch]::StartNew()
    $checkAt = 5000
    $previous = $null
    $power = '1'
    while (!$server.HasExited) {
        $server.Refresh()
        $current = $counter.NextSample()
        $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        $rate = ''
        if ($null -ne $previous) {
            $rate = [System.Diagnostics.CounterSample]::Calculate($previous, $current)
            $rate = $rate.ToString('R', [System.Globalization.CultureInfo]::InvariantCulture)
        }
        $user = [math]::Round($server.UserProcessorTime.TotalMilliseconds)
        $kernel = [math]::Round($server.PrivilegedProcessorTime.TotalMilliseconds)
        $csv.WriteLine("$now,$user,$kernel,$rate,$($current.RawValue),$power")
        if ($null -eq $previous) {
            # First rate requires two observations. Start the ready probe immediately.
            [Console]::WriteLine('READY')
            [Console]::Out.Flush()
        } elseif ([System.IO.File]::Exists($StopFile)) { break }
        $previous = $current
        Start-Sleep -Milliseconds 250
        $power = ''
        if ($clock.ElapsedMilliseconds -ge $checkAt) {
            Assert-LinePower
            $power = '1'
            $checkAt = $clock.ElapsedMilliseconds + 5000
        }
    }
} finally {
    if ($csv) { $csv.Dispose() }
    $file.Dispose()
    $counter.Dispose()
    $server.Dispose()
}
