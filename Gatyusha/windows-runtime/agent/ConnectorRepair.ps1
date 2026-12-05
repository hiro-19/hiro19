param(
 [string]$ConnectorExe,[string]$StateFile,[string]$OwnerSid,[int]$RepairPid,
 [string]$ReportDirectory,[string]$LockName,[string]$RecoveryTaskName,
 [switch]$CheckOnly,[switch]$NoStart
)
$ErrorActionPreference='Stop'

function Test-ConnectorFile([string]$Path) {
 if([IO.Path]::GetFileName($Path) -ine 'Gatyusha.Windows.exe'){return $false}
 if(!(Test-Path -LiteralPath $Path -PathType Leaf)){return $false}
 return (Get-Item -LiteralPath $Path).VersionInfo.ProductName -ceq 'Gatyusha.Windows'
}
function Get-RepairProcess($Row) {
 $owner=Invoke-CimMethod -InputObject $Row -MethodName GetOwnerSid
 if($owner.ReturnValue -ne 0){throw ('Cannot inspect process owner: '+$Row.ProcessId)}
 [pscustomobject]@{pid=[int]$Row.ProcessId;parent_pid=[int]$Row.ParentProcessId;owner_sid=$owner.Sid;path=$Row.ExecutablePath;created_ticks=$Row.CreationDate.ToUniversalTime().Ticks}
}
function Get-RepairInventory {
 $connectors=@();$encoders=@()
 foreach($row in @(Get-CimInstance Win32_Process -Filter "Name='Gatyusha.Windows.exe'")){
  if($row.ProcessId -eq $RepairPid){continue}
  $item=Get-RepairProcess $row
  if($item.owner_sid -ne $OwnerSid){continue}
  if(!$item.path){throw ('Cannot inspect connector path: '+$item.pid+'. Run repair as administrator.')}
  if(Test-ConnectorFile $item.path){$connectors+=$item}
 }
 foreach($row in @(Get-CimInstance Win32_Process -Filter "Name='ffmpeg.exe'")){
  $parent=@($connectors|Where-Object {$_.pid -eq $row.ParentProcessId})
  if($parent.Count -ne 1){continue}
  $item=Get-RepairProcess $row
  if($item.owner_sid -eq $OwnerSid -and $item.path -ieq (Join-Path (Split-Path $parent[0].path) 'ffmpeg.exe') -and $item.created_ticks -ge $parent[0].created_ticks){$encoders+=$item}
 }
 @{connectors=$connectors;encoders=$encoders}
}
function Stop-RepairProcess($Expected) {
 # Hold a process handle while checking identity and stopping it. The PID cannot
 # be reused while this handle refers to the old Windows process object.
 try{$process=[Diagnostics.Process]::GetProcessById($Expected.pid)}catch [ArgumentException]{return}
 try{
  $handle=$process.Handle
  if($process.HasExited){return}
  $started=$process.StartTime.ToUniversalTime().Ticks
  if(($started-($started%10)) -ne $Expected.created_ticks -or $process.MainModule.FileName -ine $Expected.path){throw ('Process identity changed: '+$Expected.pid)}
  $row=Get-CimInstance Win32_Process -Filter ('ProcessId='+$Expected.pid)
  if(!$row){return}
  $current=Get-RepairProcess $row
  if($current.owner_sid -ne $OwnerSid -or $current.created_ticks -ne $Expected.created_ticks -or $current.path -ine $Expected.path){throw ('Process identity changed: '+$Expected.pid)}
  $process.Kill()
  if(!$process.WaitForExit(10000)){throw ('Process did not exit: '+$Expected.pid)}
 }finally{$process.Dispose()}
}
function Request-RepairStop($Expected) {
 $pipe=$null;$reader=$null;$writer=$null
 try{
  $pipe=New-Object IO.Pipes.NamedPipeClientStream('.',('GatyushaWindowsSession-'+$LockName.Substring('Global\GatyushaWindowsRepair-'.Length)),[IO.Pipes.PipeDirection]::InOut,[IO.Pipes.PipeOptions]::Asynchronous)
  $pipe.Connect(500)
  $writer=New-Object IO.StreamWriter($pipe);$writer.AutoFlush=$true
  $writer.WriteLine((@{pid=$RepairPid;action='repair';target_pid=$Expected.pid}|ConvertTo-Json -Compress))
  $reader=New-Object IO.StreamReader($pipe)
  $read=$reader.ReadLineAsync()
  if($read.Wait(1000) -and $read.Result -eq 'stopping'){
   try{$process=[Diagnostics.Process]::GetProcessById($Expected.pid);try{if($process.WaitForExit(5000)){return 'graceful'}}finally{$process.Dispose()}}catch [ArgumentException]{return 'graceful'}
  }
 }catch{}finally{if($writer){$writer.Dispose()};if($reader){$reader.Dispose()};if($pipe){$pipe.Dispose()}}
 return 'legacy-or-unresponsive'
}
function Get-RepairTask($Scheduler) {
 try{$task=$Scheduler.GetFolder('\').GetTask($RecoveryTaskName)}catch{
  if($_.Exception.HResult -eq -2147024894 -or $_.Exception.InnerException.HResult -eq -2147024894){return $null}
  throw
 }
 $principal=$task.Definition.Principal.UserId
 if($principal -notlike 'S-1-*'){$principal=(New-Object Security.Principal.NTAccount($principal)).Translate([Security.Principal.SecurityIdentifier]).Value}
 if($principal -ne $OwnerSid){throw 'Recovery task belongs to another account'}
 if($task.Definition.Actions.Count -ne 1){throw 'Unexpected recovery task actions'}
 $path=$task.Definition.Actions.Item(1).Path
 if([IO.Path]::GetFileName($path) -ine 'Gatyusha.Windows.exe' -or ((Test-Path -LiteralPath $path) -and !(Test-ConnectorFile $path))){throw 'Recovery task does not target a connector'}
 return $task
}
function Invoke-ConnectorRepair {
 $report=[ordered]@{ok=$false;at=[DateTime]::UtcNow.ToString('O');phase='preflight';check_only=[bool]$CheckOnly;no_start=[bool]$NoStart;owner_sid=$OwnerSid}
 $gate=$null;$owned=$false;$task=$null;$taskWasEnabled=$false;$taskDisabled=$false;$stoppingStarted=$false
 try{
  if([Security.Principal.WindowsIdentity]::GetCurrent().User.Value -ne $OwnerSid){throw 'Administrator authorization changed the Windows account. Use the original enrolled account.'}
  if(!(Test-ConnectorFile $ConnectorExe)){throw 'Current executable is not a Windows connector'}
  if(!$CheckOnly -and !(New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)){throw 'Administrator authorization is required to clear old instances'}
  $gate=New-Object Threading.Mutex($false,$LockName)
  try{$owned=$gate.WaitOne(0)}catch [Threading.AbandonedMutexException]{$owned=$true}
  if(!$owned){throw 'Another connector repair is already running'}
  $inventory=Get-RepairInventory
  $report.connectors=$inventory.connectors;$report.encoders=$inventory.encoders
  $report.config_hash_before=if(Test-Path -LiteralPath $StateFile){(Get-FileHash -LiteralPath $StateFile -Algorithm SHA256).Hash}else{$null}
  $scheduler=New-Object -ComObject Schedule.Service;$scheduler.Connect()
  $task=Get-RepairTask $scheduler
  $runKey='HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
  $startup=(Get-ItemProperty -LiteralPath $runKey -ErrorAction SilentlyContinue).GatyushaWindowsConnector
  # Only this documented Run value is eligible; never replace an unrelated command.
  if($startup){
   if($startup -notmatch '^"([^"\r\n]+)"\s+run(?:\s|$)'){throw 'Unrecognized connector login startup command'}
   $startupPath=$matches[1]
   if([IO.Path]::GetFileName($startupPath) -ine 'Gatyusha.Windows.exe' -or ((Test-Path -LiteralPath $startupPath) -and !(Test-ConnectorFile $startupPath))){throw 'Login startup does not target a connector'}
  }
  $report.startup_before=$startup
  $report.recovery_before=if($task){@{path=$task.Definition.Actions.Item(1).Path;enabled=$task.Enabled;name=$RecoveryTaskName}}else{$null}
  if(!$CheckOnly){
   if($task){
    $task.Xml|Set-Content -LiteralPath (Join-Path $ReportDirectory 'recovery-before.xml') -Encoding Unicode
    $taskWasEnabled=$task.Enabled;$task.Enabled=$false;$taskDisabled=$true
   }
   @{startup=$startup}|ConvertTo-Json|Set-Content -LiteralPath (Join-Path $ReportDirectory 'startup-before.json') -Encoding UTF8
   $report.phase='startup-backed-up'
   $report.stop_requests=@(foreach($item in $inventory.connectors){@{pid=$item.pid;result=(Request-RepairStop $item)}})
   $stoppingStarted=$true
   foreach($item in @($inventory.connectors)+@($inventory.encoders)){Stop-RepairProcess $item}
   $remaining=Get-RepairInventory
   if(@($remaining.connectors).Count -ne 0){throw 'Another connector started during repair; retry after it exits'}
   $report.phase='old-instances-stopped'
   if($startup){Set-ItemProperty -LiteralPath $runKey -Name GatyushaWindowsConnector -Value ('"'+$ConnectorExe+'" run --state "'+$StateFile+'"')}
   if($task){
    $definition=$task.Definition;$action=$definition.Actions.Item(1)
    $action.Path=$ConnectorExe;$action.WorkingDirectory=Split-Path $ConnectorExe
    $action.Arguments='run --follow-session --state "'+$StateFile+'"'
    $definition.Settings.Enabled=$false
    [void]$scheduler.GetFolder('\').RegisterTaskDefinition($RecoveryTaskName,$definition,6,$null,$null,3,$null)
   }
   $report.phase='startup-updated'
   $report.config_hash_after=if(Test-Path -LiteralPath $StateFile){(Get-FileHash -LiteralPath $StateFile -Algorithm SHA256).Hash}else{$null}
   if($report.config_hash_after -ne $report.config_hash_before){throw 'Enrollment changed during repair; refusing to start'}
   # Release the repair gate before starting run. Scheduled recovery stays disabled
   # until the new connector has taken its ordinary single-instance mutex.
   $gate.ReleaseMutex();$owned=$false
   if(!$NoStart -and (Test-Path -LiteralPath $StateFile)){
    $p=Start-Process -FilePath $ConnectorExe -ArgumentList ('run --state "'+$StateFile+'"') -WorkingDirectory (Split-Path $ConnectorExe) -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $ReportDirectory 'connector.stdout.log') -RedirectStandardError (Join-Path $ReportDirectory 'connector.stderr.log')
    try{
     if($p.WaitForExit(5000)){throw ('Current connector exited: '+$p.ExitCode+'. Check connector.stderr.log and reenroll if the device was removed.')}
     $report.started_pid=$p.Id
    }finally{$p.Dispose()}
   }
   $report.phase='complete'
  }
  $report.ok=$true
 }catch{
  $report.error=$_.Exception.Message
  # If stopping never began, undo only our temporary disable, not the task itself.
  if($taskDisabled -and !$stoppingStarted){try{$task.Enabled=$taskWasEnabled}catch{}}
 }finally{
  if($owned){$gate.ReleaseMutex()};if($gate){$gate.Dispose()}
  $report|ConvertTo-Json -Depth 8|Set-Content -LiteralPath (Join-Path $ReportDirectory 'result.json') -Encoding UTF8
 }
 if(!$report.ok){exit 1}
}
if($MyInvocation.InvocationName -ne '.') { Invoke-ConnectorRepair }
