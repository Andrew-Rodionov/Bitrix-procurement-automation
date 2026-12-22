param([switch]$NoBrowser)
$ErrorActionPreference='Stop'
$taskRoot=Split-Path $PSScriptRoot -Parent
Set-Location -LiteralPath $taskRoot
[IO.Directory]::CreateDirectory((Join-Path $taskRoot '.runtime')) | Out-Null
$taskPhp=Join-Path $taskRoot '.runtime/php/php.exe'
$taskPhpOptions=@()
if(Test-Path -LiteralPath $taskPhp){
    $taskPhpDir=Split-Path $taskPhp -Parent
    $taskPhpOptions=@('-d',('extension_dir='+$taskPhpDir+'/ext'),'-d',('curl.cainfo='+$taskPhpDir+'/cacert.pem'),'-d',('openssl.cafile='+$taskPhpDir+'/cacert.pem'))
}else{$taskPhp=(Get-Command php -ErrorAction Stop).Source}
if(!(Test-Path -LiteralPath (Join-Path $taskRoot '.env'))){
    throw 'Missing .env. Copy your .env into the application folder before starting.'
}
& $taskPhp @taskPhpOptions -r 'exit(PHP_VERSION_ID >= 80200 && extension_loaded(''curl'') && extension_loaded(''openssl'') && extension_loaded(''mbstring'') && extension_loaded(''iconv'') ? 0 : 1);'
if($LASTEXITCODE -ne 0){throw 'PHP 8.2+ with curl, openssl, mbstring and iconv is required.'}
$taskUrl='http://127.0.0.1:8088/'
$taskListener=Get-NetTCPConnection -LocalPort 8088 -State Listen -ErrorAction SilentlyContinue
if($taskListener){throw 'Port 8088 is already in use. Close the other server and try again.'}
Write-Host "Starting $taskUrl"

$taskWorkerOptions=@()
foreach($taskOption in $taskPhpOptions){$taskWorkerOptions+=('"'+$taskOption+'"')}
$taskWorker=$null
$taskWorkerState=& $taskPhp @taskPhpOptions (Join-Path $PSScriptRoot 'worker.php') --status
if($taskWorkerState -ne 'running'){
    $taskWorker=Start-Process -FilePath $taskPhp -ArgumentList ($taskWorkerOptions+@(('"'+(Join-Path $PSScriptRoot 'worker.php')+'"'),'--loop')) -WindowStyle Hidden -RedirectStandardOutput (Join-Path $taskRoot '.runtime/worker.out.log') -RedirectStandardError (Join-Path $taskRoot '.runtime/worker.err.log') -PassThru
    $taskWorker.Id | Set-Content (Join-Path $taskRoot '.runtime/worker.pid')
}
$taskServer=$null
try{
    $taskServer=Start-Process -FilePath $taskPhp -ArgumentList ($taskWorkerOptions+@('-S','127.0.0.1:8088','-t',('"'+(Join-Path $PSScriptRoot 'public')+'"'),('"'+(Join-Path $PSScriptRoot 'router.php')+'"'))) -WindowStyle Hidden -RedirectStandardOutput (Join-Path $taskRoot '.runtime/server.out.log') -RedirectStandardError (Join-Path $taskRoot '.runtime/server.err.log') -PassThru
    $taskReady=$false
    for($taskAttempt=0;$taskAttempt -lt 40;$taskAttempt++){
        if($taskServer.HasExited){break}
        try{$taskResponse=Invoke-WebRequest -Uri $taskUrl -UseBasicParsing -TimeoutSec 2; $taskReady=$taskResponse.StatusCode -eq 200}catch{}
        if($taskReady){break}
        Start-Sleep -Milliseconds 250
    }
    if(!$taskReady){throw 'PHP server did not start. See .runtime/server.err.log.'}
    if(!$NoBrowser){Start-Process $taskUrl}
    Write-Host 'The application is running. Keep this window open.'
    $taskServer.WaitForExit()
}finally{
    if($taskServer -and !$taskServer.HasExited){Stop-Process -Id $taskServer.Id -ErrorAction SilentlyContinue}
    if($taskWorker -and !$taskWorker.HasExited){Stop-Process -Id $taskWorker.Id -ErrorAction SilentlyContinue}
}
