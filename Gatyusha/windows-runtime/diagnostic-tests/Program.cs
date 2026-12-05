using System.Diagnostics;
using System.Text.Json.Nodes;
using Gatyusha.Windows;

var root=Path.Combine(Path.GetTempPath(),"GatyushaDiagnosticTests","environments",Guid.NewGuid().ToString());
Directory.CreateDirectory(root);
var results=new JsonArray();
void Check(bool condition,string name){if(!condition)throw new Exception(name);results.Add(name);}
try {
 var normal=await DiagnosticProcess.Run("Write-Output 'DIAGNOSTIC_OK'; Write-Output ([char]0x4e2d)",root,CancellationToken.None);
 Check(normal["ok"]!.GetValue<bool>()&&normal["stdout"]!.GetValue<string>().Contains("DIAGNOSTIC_OK")&&normal["stdout"]!.GetValue<string>().Contains("中"),"real PowerShell output and Unicode");
 var failed=await DiagnosticProcess.Run("Write-Output 'FAILED_OUTPUT'; exit 3",root,CancellationToken.None);
 Check(!failed["ok"]!.GetValue<bool>()&&failed["exit_code"]!.GetValue<int>()==3&&failed["execution_stopped"]!.GetValue<bool>(),"nonzero exit and stopped proof");
 using var application=Process.Start(new ProcessStartInfo("powershell.exe"){UseShellExecute=false,CreateNoWindow=true,ArgumentList={"-NoProfile","-NonInteractive","-Command","Start-Sleep -Seconds 120"}})!;
 OwnedJob.Assign(application,root);
 try {
  using var cancel=new CancellationTokenSource(1500);var watch=Stopwatch.StartNew();
  var stopped=await DiagnosticProcess.Run("Write-Output 'BEFORE_CANCEL'; Start-Sleep -Seconds 90",root,cancel.Token);
  Check(!stopped["ok"]!.GetValue<bool>()&&stopped["timed_out_or_cancelled"]!.GetValue<bool>()&&stopped["execution_stopped"]!.GetValue<bool>()&&stopped["reason"]!.GetValue<string>()=="UNKNOWN_OUTCOME"&&watch.ElapsedMilliseconds<9000,"cancellation confirms diagnostic tree stopped within bound and preserves unknown outcome");
  Check(!application.HasExited,"cancelling diagnostic preserves sibling task application");
 } finally {if(!application.HasExited){application.Kill(true);await application.WaitForExitAsync();}}
 var background=await DiagnosticProcess.Run("Start-Process powershell.exe -WindowStyle Hidden -ArgumentList '-NoProfile','-NonInteractive','-Command','Start-Sleep -Seconds 90'",root,CancellationToken.None);
 Check(!background["ok"]!.GetValue<bool>()&&background["background_processes_stopped"]!.GetValue<bool>()&&background["execution_stopped"]!.GetValue<bool>(),"orphaned background child is stopped before receipt");
 var tail=await DiagnosticProcess.Run("[Console]::Write(('x' * 200000)); [Console]::Write('TAIL_END')",root,CancellationToken.None);
 Check(tail["ok"]!.GetValue<bool>()&&tail["stdout"]!.GetValue<string>().Length<=64000&&tail["stdout"]!.GetValue<string>().EndsWith("TAIL_END"),"bounded output retains final text");
 Console.WriteLine(new JsonObject{["ok"]=true,["checks"]=results});
} catch(Exception error){Console.WriteLine(new JsonObject{["ok"]=false,["error"]=error.ToString(),["checks"]=results});Environment.ExitCode=1;}
finally {Directory.Delete(root,true);}
