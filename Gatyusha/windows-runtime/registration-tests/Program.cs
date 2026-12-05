using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Microsoft.Win32;
using Gatyusha.Windows;
var root=Path.Combine(Path.GetTempPath(),"GatyushaRegistration-"+Guid.NewGuid());Directory.CreateDirectory(root);var registryName="GatyushaRegistration-"+Guid.NewGuid();var registryPath=@"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\"+registryName;var checks=new JsonArray();
void Check(bool ok,string name){if(!ok)throw new Exception(name);checks.Add(name);}
try{
 var source=Path.Combine(root,"installer.exe");var app=Path.Combine(root,"application.exe");File.WriteAllText(source,"fixture installer");File.WriteAllText(app,"fixture application");var baseline=Installations.Snapshot();
 using(var key=Registry.CurrentUser.CreateSubKey(registryPath)){key.SetValue("DisplayName",registryName);key.SetValue("InstallLocation",root);key.SetValue("DisplayIcon",app);}
 JsonObject Env()=>new(){["root"]=root,["registry_before"]=baseline.DeepClone(),["installer_source"]=new JsonObject{["path"]=source,["sha256"]=Convert.ToHexStringLower(SHA256.HashData(File.ReadAllBytes(source))),["actor"]="worker",["operation_id"]=Guid.NewGuid().ToString()},["processes"]=new JsonArray(),["installations"]=new JsonArray(),["installer_pending"]=true};
 foreach(var uninstall in new[]{"",Path.Combine(root,"missing.exe"),"unsupported-uninstall-command"}){
  using(var key=Registry.CurrentUser.OpenSubKey(registryPath,true))key!.SetValue("UninstallString",uninstall);
  var env=Env();var candidates=Installations.Candidates(env);var selected=candidates.Where(n=>State.String(n,"registry_name")==registryName).Select(n=>n!.DeepClone()).ToArray();Check(selected.Length>0,"fresh real registry candidates visible");
  var result=await InstallerCompletion.Complete(env,new JsonObject{["entry"]=app,["keys"]=new JsonArray(selected.Select(n=>n["key"]!.DeepClone()).ToArray())},CancellationToken.None);
  Check(State.Bool(result,"installed")&&result["resources"]!.AsArray().All(n=>State.String(n,"uninstall_policy")=="manual"&&State.Bool(n,"confirmed_by_worker")),"real registration works with optional uninstaller: "+uninstall);
 }
 if(args.Length==1){
  var ledger=JsonNode.Parse(File.ReadAllText(args[0]))!.AsObject();var env=ledger["environments"]!["314350d6-3465-4969-b22f-793b6adb4083"]!.DeepClone().AsObject();
  var candidates=Installations.Candidates(env);var own=candidates.Where(n=>State.String(n,"name").Contains("360")&&State.String(n,"name").Contains("压缩")).ToArray();Check(own.Length>0,"task68 installed registry candidate visible");
  var entry=Installations.Executable(State.String(own[0],"display_icon"));Check(File.Exists(entry),"unquoted display icon with spaces resolves to the actual executable");var result=await InstallerCompletion.Complete(env,new JsonObject{["keys"]=new JsonArray(own.Select(n=>n!["key"]!.DeepClone()).ToArray()),["entry"]=entry},CancellationToken.None);
  Check(State.Bool(result,"installed")&&State.String(result,"entry_sha256")==Convert.ToHexStringLower(SHA256.HashData(File.ReadAllBytes(entry))),"task68 real signed application completes in a memory-only copy without uninstalling or reinstalling");
 }
 Console.WriteLine(new JsonObject{["ok"]=true,["checks"]=checks});
}catch(Exception e){Console.WriteLine(new JsonObject{["ok"]=false,["error"]=e.ToString(),["checks"]=checks});Environment.ExitCode=1;}
finally{Registry.CurrentUser.DeleteSubKeyTree(registryPath,false);Directory.Delete(root,true);}
namespace Gatyusha.Windows{
 internal static class State{internal static string String(JsonNode? n,string k,string fallback="")=>n?[k]?.ToString()??fallback;internal static bool Bool(JsonNode? n,string k)=>n?[k]?.GetValue<bool>()==true;}
 internal static class OwnedJob{internal static bool HasProcesses(string root)=>false;}
 internal static class Runtime{
  internal static async Task<JsonObject> Inspect(string file,CancellationToken ct){
   var script="$s=Get-AuthenticodeSignature -LiteralPath '"+file.Replace("'","''")+"';[pscustomobject]@{signature=$s.Status.ToString();publisher=$s.SignerCertificate.Subject;thumbprint=$s.SignerCertificate.Thumbprint}|ConvertTo-Json -Compress";
   var start=new ProcessStartInfo("powershell.exe"){UseShellExecute=false,CreateNoWindow=true,RedirectStandardOutput=true,RedirectStandardError=true};foreach(var a in new[]{"-NoProfile","-NonInteractive","-EncodedCommand",Convert.ToBase64String(Encoding.Unicode.GetBytes(script))})start.ArgumentList.Add(a);
   using var process=Process.Start(start)!;var output=process.StandardOutput.ReadToEndAsync(ct);var error=process.StandardError.ReadToEndAsync(ct);await process.WaitForExitAsync(ct);if(process.ExitCode!=0)throw new Exception(await error);return JsonNode.Parse(await output)!.AsObject();
  }
 }
}
