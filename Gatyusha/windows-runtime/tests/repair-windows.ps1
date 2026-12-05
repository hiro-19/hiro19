param([switch]$Elevated)
$ErrorActionPreference='Stop'
$share='\\tsclient\Gatyusha'
$root=Join-Path $env:LOCALAPPDATA 'Gatyusha\WindowsConnector'
$result=[ordered]@{ok=$false;checks=@();phase='setup'}
$fake=$null;$app=$null;$encoder=$null
function Check([bool]$Value,[string]$Name){if(!$Value){throw $Name};$script:result.checks+=$Name}
function Progress([string]$Name){$script:result.phase=$Name;$Name|Set-Content -LiteralPath (Join-Path $share 'repair-feature-progress.txt')}
function Read-RepairResult([DateTime]$Since){
 $file=Get-ChildItem -LiteralPath (Join-Path $root 'maintenance') -Directory -Filter 'repair-*'|Where-Object {$_.CreationTimeUtc -ge $Since.AddSeconds(-1)}|Sort-Object CreationTimeUtc -Descending|Select-Object -First 1
 if(!$file){throw 'Repair report directory missing'}
 $path=Join-Path $file.FullName 'result.json'
 $script:result.reports+=@{directory=$file.FullName;data=(Get-Content -LiteralPath $path -Raw|ConvertFrom-Json)}
 return Get-Content -LiteralPath $path -Raw|ConvertFrom-Json
}
function Run-CheckedConnector([string]$Arguments,[string]$LogPrefix){
 $start=New-Object Diagnostics.ProcessStartInfo
 $start.FileName=$exe;$start.Arguments=$Arguments;$start.UseShellExecute=$false
 $start.RedirectStandardOutput=$true;$start.RedirectStandardError=$true
 $p=[Diagnostics.Process]::Start($start)
 try{
  $stdout=$p.StandardOutput.ReadToEndAsync();$stderr=$p.StandardError.ReadToEndAsync()
  if(!$p.WaitForExit(120000)){throw 'Timed out waiting for connector confirmation'}
  $stdout.Result|Set-Content -LiteralPath (Join-Path $probeDir ($LogPrefix+'.stdout.log'))
  $stderr.Result|Set-Content -LiteralPath (Join-Path $probeDir ($LogPrefix+'.stderr.log'))
  return $p.ExitCode
 }finally{$p.Dispose()}
}
try{
 $admin=(New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
 if(!$admin){
  if($Elevated){throw 'Administrator authorization failed'}
  $local=Join-Path $root 'repair-feature-test.ps1';Copy-Item -LiteralPath $PSCommandPath -Destination $local -Force
  Start-Process powershell.exe -Verb RunAs -ArgumentList ('-NoProfile -ExecutionPolicy Bypass -File "'+$local+'" -Elevated')
  exit
 }
 $result.reports=@()
 $newDir=Join-Path ([Environment]::GetFolderPath('Desktop')) 'gatyusha-windows-connector-1.4.3'
 $archive=Join-Path $root 'connector-repair-1.4.3.zip'
 Copy-Item -LiteralPath (Join-Path $share 'connector-repair-1.4.3.zip') -Destination $archive -Force
 Expand-Archive -LiteralPath $archive -DestinationPath $newDir -Force
 $exe=Join-Path $newDir 'Gatyusha.Windows.exe'
 Check ((Get-Item -LiteralPath $exe).VersionInfo.FileVersion -eq '1.4.3.0') 'new executable has the expected version'
 $config=Join-Path $root 'connection.dat';$configHash=(Get-FileHash -LiteralPath $config).Hash
 $policy='HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System'
 $uacBefore=(Get-ItemProperty -LiteralPath $policy -Name ConsentPromptBehaviorAdmin).ConsentPromptBehaviorAdmin
 $scheduler=New-Object -ComObject Schedule.Service;$scheduler.Connect()
 $taskName='GatyushaWindowsConnector-41c1f732b2ad6f3c'
 $taskBefore=$scheduler.GetFolder('\').GetTask($taskName).Xml
 $persistName='GatyushaDesktopPersistence-'+[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
 $persistence=$scheduler.GetFolder('\').GetTask($persistName).Xml
 $probeDir=Join-Path $root ('maintenance\test-probes-'+[guid]::NewGuid().ToString('N'))
 New-Item -ItemType Directory -Path $probeDir|Out-Null
 $sentinel=Join-Path $probeDir 'user-file.txt';'user data survives connector repair'|Set-Content -LiteralPath $sentinel
 $sentinelHash=(Get-FileHash -LiteralPath $sentinel).Hash
 $fakePath=Join-Path $probeDir 'Gatyusha.Windows.exe';Copy-Item -LiteralPath (Join-Path $env:WINDIR 'System32\ping.exe') -Destination $fakePath
 $fake=Start-Process -FilePath $fakePath -ArgumentList '-t 127.0.0.1' -WindowStyle Hidden -PassThru
 $app=Start-Process -FilePath (Join-Path $env:WINDIR 'System32\ping.exe') -ArgumentList '-t 127.0.0.1' -WindowStyle Hidden -PassThru
 $encoder=Start-Process -FilePath (Join-Path $newDir 'ffmpeg.exe') -ArgumentList '-nostdin -v error -re -f lavfi -i color=c=black:s=16x16:r=1 -f null -' -WindowStyle Hidden -PassThru
 Start-Sleep -Seconds 1
 # Load the production identity checks and prove they reject a reused PID and a
 # different account before letting the embedded command touch a real instance.
 . (Join-Path $share 'repair-core-test.ps1')
 $OwnerSid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
 $RepairPid=0
 $inventory=Get-RepairInventory
 if(@($inventory.connectors).Count -eq 0){
  $legacy=Join-Path ([Environment]::GetFolderPath('Desktop')) 'gatyusha-windows-connector\Gatyusha.Windows.exe'
  Check ((Get-Item -LiteralPath $legacy).VersionInfo.FileVersion -eq '1.4.2.0') 'known legacy connector is available for the upgrade scenario'
  $baseline=Start-Process -FilePath $legacy -ArgumentList 'run' -WindowStyle Hidden -PassThru
  Start-Sleep -Seconds 5;$baseline.Dispose();$inventory=Get-RepairInventory
 }
 Check (@($inventory.connectors).Count -eq 1) 'inventory includes only the real current-account connector'
 Check (@($inventory.encoders).Count -eq 0) 'independent ffmpeg is excluded'
 $old=$inventory.connectors[0]
 $bad=$old.PSObject.Copy();$bad.created_ticks-=10
 $rejected=$false;try{Stop-RepairProcess $bad}catch{$rejected=$true}
 Check $rejected 'changed process creation time is rejected'
 Check (!(Get-Process -Id $old.pid).HasExited) 'identity rejection leaves original process alive'
 $originalSid=$OwnerSid;$OwnerSid='S-1-5-18'
 Check (@((Get-RepairInventory).connectors).Count -eq 0) 'another account is excluded from inventory'
 $OwnerSid=$originalSid
 $taskBefore=$scheduler.GetFolder('\').GetTask($taskName).Xml
 Progress 'check-only'
 $since=[DateTime]::UtcNow
 $code=Run-CheckedConnector 'repair --check' 'check'
 Check ($code -eq 0) 'embedded check-only command succeeds'
 $report=Read-RepairResult $since
 Check ($report.ok -and $report.check_only) 'check-only returns inventory'
 Check ($taskBefore -ceq $scheduler.GetFolder('\').GetTask($taskName).Xml) 'check-only preserves the scheduled task'
 Check (!(Get-Process -Id $old.pid).HasExited) 'check-only preserves the running connector'
 Progress 'confirm-cleanup-no-start'
 $since=[DateTime]::UtcNow
 $code=Run-CheckedConnector 'repair --no-start' 'clear'
 Check ($code -eq 0) 'embedded cleanup-only command succeeds'
 $report=Read-RepairResult $since
 Check ($report.ok -and $report.no_start -and !$report.started_pid) 'cleanup-only does not start a connector'
 Check (!(Get-Process -Id $old.pid -ErrorAction SilentlyContinue)) 'old connector was stopped'
 $task=$scheduler.GetFolder('\').GetTask($taskName)
 Check (!$task.Enabled -and $task.Definition.Actions.Item(1).Path -eq $exe) 'old recovery path is replaced and remains disabled until normal start'
 Check ($fake -and !$fake.HasExited) 'same-name non-connector process survives'
 Check (!$app.HasExited -and !$encoder.HasExited) 'application and unrelated encoder survive'
 Progress 'start-current-version'
 $descriptor=(& $exe doctor|ConvertFrom-Json)
 $unusedMutex=New-Object Threading.Mutex($false,('Global\GatyushaWindowsConnector-'+$descriptor.identity))
 $running=Start-Process -FilePath $exe -ArgumentList 'run' -PassThru -WindowStyle Hidden
 Start-Sleep -Seconds 6
 $running.Refresh();Check (!$running.HasExited) 'normal start works after cleanup'
 $unusedMutex.Dispose()
 Check ($scheduler.GetFolder('\').GetTask($taskName).Enabled) 'an existing unowned mutex does not block startup'
 Check ($scheduler.GetFolder('\').GetTask($taskName).Enabled) 'normal start reenables current-version recovery'
 Progress 'confirm-existing-instance-prompt'
 $since=[DateTime]::UtcNow
 $code=Run-CheckedConnector 'run' 'conflict'
 Check ($code -eq 0) 'existing-instance prompt switches to the current executable'
 $report=Read-RepairResult $since
 Check ($report.ok -and $report.started_pid) 'prompt repair starts a fresh instance'
 Check ($report.stop_requests[0].result -eq 'graceful') 'current connector exits gracefully through its repair channel'
 Check (!$fake.HasExited -and !$app.HasExited -and !$encoder.HasExited) 'unrelated processes survive both cleanup routes'
 Check ($configHash -eq (Get-FileHash -LiteralPath $config).Hash) 'enrollment bytes are preserved'
 Check ($sentinelHash -eq (Get-FileHash -LiteralPath $sentinel).Hash) 'user data is preserved'
 Check ($uacBefore -eq (Get-ItemProperty -LiteralPath $policy -Name ConsentPromptBehaviorAdmin).ConsentPromptBehaviorAdmin) 'UAC policy is preserved'
 Check ($persistence -ceq $scheduler.GetFolder('\').GetTask($persistName).Xml) 'desktop persistence task is preserved'
 $result.executable=$exe;$result.version=(Get-Item -LiteralPath $exe).VersionInfo.FileVersion
 $result.ok=$true;Progress 'complete'
}catch{$result.error=$_.Exception.Message;Progress 'failed'}finally{
 foreach($p in @($fake,$app,$encoder)){if($p){try{if(!$p.HasExited){$p.Kill();[void]$p.WaitForExit(3000)}}catch{}finally{$p.Dispose()}}}
 if($Elevated -or $result.error){$result|ConvertTo-Json -Depth 14|Set-Content -LiteralPath (Join-Path $share 'repair-feature-result.json') -Encoding UTF8}
}
