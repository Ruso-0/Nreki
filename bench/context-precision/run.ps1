param([Parameter(Mandatory=$true)][ValidateSet('main','pilot')][string]$Stage)
$ErrorActionPreference='Stop'
$plan="D:\Nreki\.nreki\plan"
$lab="$plan\context-precision-v2"
$lock="$plan\MIDIENDO.lock"
if((Get-CimInstance Win32_Battery).BatteryStatus -ne 2 -or (Test-Path "$plan\..\fgv2\MIDIENDO.lock") -or (Test-Path $lock)){throw 'Check AC and lock'}
if((Test-Path "$lab\$Stage.out") -or (Test-Path "$lab\$Stage.ndjson")){throw 'Existing attempt'}
$stream=[IO.File]::Open($lock,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::Read)
$owner="Astra context-precision-v2 $Stage $PID $(Get-Date -Format o)"
try{
    $bytes=[Text.Encoding]::UTF8.GetBytes($owner)
    $stream.Write($bytes,0,$bytes.Length)
    $stream.Flush()
    $env:MEASURE=$owner
    Get-ChildItem Env:|Where-Object Name -Match '^(NREKI_|VOYAGE_|CLAUDE|ANTHROPIC_|OPENAI_|NODE_OPTIONS)'|ForEach-Object{Remove-Item -LiteralPath ('Env:'+$_.Name)}
    $env:NREKI_SEMANTIC='off'
    $env:NREKI_VOYAGE_RERANK='0'
    # These copies belong to the first lab. Do not invalidate their existing
    # signatures by opening them with the fresh pilot trust directory.
    $env:NREKI_TRUST_DIR=if($Stage -eq 'main'){"$plan\context-precision\trust"}else{"$lab\trust"}
    if(-not (Test-Path "$env:NREKI_TRUST_DIR\trust.key")){throw 'Existing local trust directory required'}
    $env:NREKI_USER_HOME="$lab\home"
    $env:NODE_OPTIONS="--require=$lab\vigilante.cjs"
    $p=Get-Process -Id $PID
    $p.ProcessorAffinity=0xFFF
    $p.PriorityClass='High'
    Write-Output $owner
    $job=Start-Process -FilePath node -ArgumentList '--max-old-space-size=7000','--no-warnings',"$PSScriptRoot\measure.mjs",'--uno',$Stage,'--phase','precision' -WindowStyle Hidden -PassThru -RedirectStandardOutput "$lab\$Stage.out" -RedirectStandardError "$lab\$Stage.err"
    $null=$job.Handle
    $job.ProcessorAffinity=0xFFF
    $job.PriorityClass='High'
    $job.WaitForExit()
    Write-Output "End $(Get-Date -Format o) RC=$($job.ExitCode)"
    Get-Content -LiteralPath "$lab\$Stage.out" -Tail 2
    $last=Get-Content -LiteralPath "$lab\vigilante.log" -Tail 1|ConvertFrom-Json
    if($job.ExitCode -ne 0 -or $last.carpeta -ne $Stage -or $last.gramatica -ne 0 -or (Get-CimInstance Win32_Battery).BatteryStatus -ne 2){throw 'Review logs'}
}finally{
    $stream.Dispose()
    if([IO.File]::ReadAllText($lock) -ceq $owner){Remove-Item -LiteralPath $lock}
}
