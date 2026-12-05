param([switch]$Elevated,[string]$OwnerSid)
$ErrorActionPreference='Stop'
if(!$OwnerSid){$OwnerSid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value}
if($OwnerSid -notmatch '^S-1-5-21-(\d+-){3}\d+$'){throw 'Invalid desktop owner SID'}
$admin=(New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if(!$admin){
 if($Elevated){throw 'Administrator approval is required to install desktop persistence'}
 $elevationArguments='-NoLogo -NoProfile -ExecutionPolicy Bypass -File "'+$PSCommandPath+'" -Elevated -OwnerSid "'+$OwnerSid+'"'
 $p=Start-Process powershell.exe -Verb RunAs -ArgumentList $elevationArguments -Wait -PassThru
 if($p.ExitCode -ne 0){throw 'Desktop persistence setup did not complete'}
 exit 0
}
$root=Join-Path $env:ProgramFiles ('Gatyusha\DesktopRecovery\'+$OwnerSid)
New-Item -ItemType Directory -Force -Path $root|Out-Null
# The elevated task must never execute a script from the user's writable profile.
& icacls.exe $root /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-32-545:(OI)(CI)RX' | Out-Null
if($LASTEXITCODE -ne 0){throw 'Could not secure desktop recovery directory'}
$script=@'
param([string]$OwnerSid)
$ErrorActionPreference='Stop'
$identity=[Security.Principal.WindowsIdentity]::GetCurrent()
if($identity.User.Value -ne $OwnerSid){throw 'Desktop owner mismatch'}
Add-Type -TypeDefinition @"
using System;using System.Runtime.InteropServices;
public static class DesktopRecovery {
 [DllImport("wtsapi32.dll",CharSet=CharSet.Unicode,SetLastError=true)]public static extern bool WTSQuerySessionInformation(IntPtr server,int session,int kind,out IntPtr buffer,out uint bytes);
 [DllImport("wtsapi32.dll")]public static extern void WTSFreeMemory(IntPtr buffer);
 [DllImport("kernel32.dll")]public static extern uint WTSGetActiveConsoleSessionId();
 public static int State(int session){IntPtr p;uint n;if(!WTSQuerySessionInformation(IntPtr.Zero,session,8,out p,out n))return -1;try{return Marshal.ReadInt32(p);}finally{WTSFreeMemory(p);}}
 public static string User(int session){IntPtr p;uint n;if(!WTSQuerySessionInformation(IntPtr.Zero,session,5,out p,out n))return "";try{return Marshal.PtrToStringUni(p)??"";}finally{WTSFreeMemory(p);}}
}
"@
$session=(Get-Process -Id $PID).SessionId
# Never take over an active RDP connection or another user's console session.
if($session -le 0 -or [DesktopRecovery]::State($session) -ne 4){exit 0}
$console=[DesktopRecovery]::WTSGetActiveConsoleSessionId()
if($console -eq [uint32]::MaxValue){exit 0}
$user=[DesktopRecovery]::User([int]$console)
if($user -and $user -ne ($identity.Name -split '\\')[-1]){exit 0}
$output=(& "$env:WINDIR\System32\tscon.exe" $session /dest:console /v 2>&1|Out-String)
$code=$LASTEXITCODE
@{at=(Get-Date).ToUniversalTime().ToString('o');session=$session;console=$console;exit_code=$code;output=$output}|ConvertTo-Json|Set-Content (Join-Path $PSScriptRoot 'last-result.json') -Encoding UTF8
exit $code
'@
$file=Join-Path $root 'restore-console.ps1'
Set-Content -LiteralPath $file -Value $script -Encoding UTF8
& icacls.exe $root /setowner '*S-1-5-32-544' /T /C | Out-Null
if($LASTEXITCODE -ne 0){throw 'Could not protect desktop recovery ownership'}
$service=New-Object -ComObject Schedule.Service;$service.Connect()
$task=$service.NewTask(0)
$task.RegistrationInfo.Description='Keep the dedicated Gatyusha desktop available after this user disconnects RDP. Does not log on another account.'
$task.Principal.UserId=$OwnerSid;$task.Principal.LogonType=3;$task.Principal.RunLevel=1
$task.Settings.MultipleInstances=2;$task.Settings.ExecutionTimeLimit='PT1M';$task.Settings.DisallowStartIfOnBatteries=$false;$task.Settings.StopIfGoingOnBatteries=$false
$task.Settings.RestartInterval='PT1M';$task.Settings.RestartCount=3
$trigger=$task.Triggers.Create(11);$trigger.UserId=$OwnerSid;$trigger.StateChange=4;$trigger.Delay='PT3S'
$action=$task.Actions.Create(0);$action.Path=Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
$action.Arguments='-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "'+$file+'" -OwnerSid "'+$OwnerSid+'"'
$name='GatyushaDesktopPersistence-'+$OwnerSid
$registered=$service.GetFolder('\').RegisterTaskDefinition($name,$task,6,$OwnerSid,$null,3,$null)
@{installed=$true;owner_sid=$OwnerSid;task_name=$name;script_sha256=(Get-FileHash $file -Algorithm SHA256).Hash}|ConvertTo-Json|Set-Content (Join-Path $root 'installed.json') -Encoding UTF8
Write-Output 'Desktop persistence installed for the enrolled Windows account.'
