using System.Diagnostics;
using System.Security.Cryptography;
using System.Text.Json.Nodes;
using Gatyusha.Windows;

var root=Path.Combine(Path.GetTempPath(),"installer-completion-"+Guid.NewGuid());Directory.CreateDirectory(root);var count=0;
void Check(bool condition,string message){if(!condition)throw new Exception(message);count++;}
async Task Fails(string code,Func<Task> action){try{await action();throw new Exception("Expected "+code);}catch(InvalidOperationException ex){Check(ex.Message.StartsWith(code),"expected "+code+", got "+ex.Message);}}
try{
 var workspace=Path.Combine(root,"task");Directory.CreateDirectory(workspace);var source=Path.Combine(workspace,"installer.exe");var entry=Path.Combine(workspace,"application.exe");var uninstall=Path.Combine(workspace,"uninstall.exe");File.WriteAllText(source,"authorized installer bytes");File.WriteAllText(entry,"actual installed app bytes");File.WriteAllText(uninstall,"actual uninstall bytes");
 JsonObject Env(string actor="worker")=>new(){["root"]=workspace,["installer_source"]=new JsonObject{["path"]=source,["sha256"]=Convert.ToHexStringLower(SHA256.HashData(File.ReadAllBytes(source))),["actor"]=actor,["operation_id"]=Guid.NewGuid().ToString()},["processes"]=new JsonArray(),["installations"]=new JsonArray(),["test_candidates"]=new JsonArray(new JsonObject{["key"]="new-registry-entry",["location"]=workspace,["display_icon"]=entry,["uninstall"]=uninstall}),["installer_pending"]=true};
 JsonObject Params()=>new(){["keys"]=new JsonArray("new-registry-entry"),["entry"]=entry};
 var env=Env();var result=await InstallerCompletion.Complete(env,Params(),CancellationToken.None);Check(State.Bool(result,"installed"),"actual files and fresh registry evidence complete a workspace installation");Check(result["entry_sha256"]!.ToString()==Convert.ToHexStringLower(SHA256.HashData(File.ReadAllBytes(entry))),"hash comes from the installed file");Check(State.Bool(result["resources"]![0],"confirmed_by_worker")&&!State.Bool(result["resources"]![0],"confirmed_by_user"),"completion keeps worker attribution");
 env=Env();env["test_candidates"]![0]!["uninstall"]="";result=await InstallerCompletion.Complete(env,Params(),CancellationToken.None);Check(State.Bool(result,"installed"),"worker installation succeeds without an uninstall command");
 env=Env();env["test_candidates"]![0]!["uninstall"]=Path.Combine(root,"missing-uninstaller.exe");result=await InstallerCompletion.Complete(env,Params(),CancellationToken.None);Check(State.Bool(result,"installed"),"missing optional uninstaller does not invalidate a verified app");
 await Fails("WORKER_INSTALL_REQUIRED",()=>InstallerCompletion.Complete(Env("human"),Params(),CancellationToken.None));
 env=Env();File.AppendAllText(source,"changed");await Fails("INSTALLER_SOURCE_CHANGED",()=>InstallerCompletion.Complete(env,Params(),CancellationToken.None));File.WriteAllText(source,"authorized installer bytes");
 env=Env();var current=Process.GetCurrentProcess();env["processes"]!.AsArray().Add(new JsonObject{["path"]=source,["pid"]=current.Id,["started"]=current.StartTime.ToUniversalTime().Ticks.ToString()});await Fails("INSTALLER_STILL_RUNNING",()=>InstallerCompletion.Complete(env,Params(),CancellationToken.None));
 env=Env();await Fails("INSTALLATION_CHANGED",()=>InstallerCompletion.Complete(env,new JsonObject{["keys"]=new JsonArray("previously-installed-app"),["entry"]=entry},CancellationToken.None));
 env=Env();File.Delete(entry);await Fails("APPLICATION_ENTRY_MISSING",()=>InstallerCompletion.Complete(env,Params(),CancellationToken.None));File.WriteAllText(entry,"actual installed app bytes");
 var outside=Path.Combine(root,"unrelated.exe");File.WriteAllText(outside,"unrelated app");env=Env();var input=Params();input["entry"]=outside;await Fails("INSTALLATION_PROVENANCE_UNVERIFIED",()=>InstallerCompletion.Complete(env,input,CancellationToken.None));
 var link=Path.Combine(workspace,"linked.exe");File.CreateSymbolicLink(link,outside);env=Env();input=Params();input["entry"]=link;await Fails("INSTALLATION_PROVENANCE_UNVERIFIED",()=>InstallerCompletion.Complete(env,input,CancellationToken.None));File.Delete(link);
 Runtime.Signatures[source]="CN=approved company";Runtime.Signatures[outside]="CN=other company";Runtime.Signatures[uninstall]="CN=approved company";env=Env();input=Params();input["entry"]=outside;await Fails("INSTALLATION_PROVENANCE_UNVERIFIED",()=>InstallerCompletion.Complete(env,input,CancellationToken.None));
 var existingProduct=Guid.NewGuid().ToString("B");env=Env();env["registry_before"]=new JsonArray(new JsonObject{["key"]="original-view",["registry_name"]=existingProduct});env["test_candidates"]![0]!["msi"]=true;env["test_candidates"]![0]!["registry_name"]=existingProduct;await Fails("INSTALLATION_PREEXISTING_PRODUCT",()=>InstallerCompletion.Complete(env,Params(),CancellationToken.None));
 Check(!InstallationPaths.Within(outside,workspace),"another application cannot be treated as workspace-owned");
 Console.WriteLine("Installer completion policy checks passed: "+count);
}finally{Directory.Delete(root,true);}

namespace Gatyusha.Windows{
 internal static class State{internal static bool Bool(JsonNode? n,string k)=>n?[k]?.GetValue<bool>()==true;}
 // Only Windows registry and Authenticode providers are replaced in this test.
 // The production completion code performs its real file and ownership checks.
 internal static class Runtime{internal static Dictionary<string,string> Signatures=new();internal static Task<JsonObject> Inspect(string file,CancellationToken ct)=>Task.FromResult(Signatures.TryGetValue(file,out var publisher)?new JsonObject{["signature"]="Valid",["publisher"]=publisher}:new JsonObject{["signature"]="NotSigned"});}
 internal static class Installations{
  internal static JsonArray Candidates(JsonObject e)=>e["test_candidates"]!.DeepClone().AsArray();
  internal static JsonArray PublicCandidates(JsonObject e)=>Candidates(e);
  internal static string Executable(string s)=>s.Trim().Trim('"');
  internal static Task Confirm(JsonObject e,JsonArray keys,JsonArray ignored,bool human=true){foreach(var key in keys)e["installations"]!.AsArray().Add(new JsonObject{["key"]=key!.DeepClone(),["created_by_task"]=true,[human?"confirmed_by_user":"confirmed_by_worker"]=true});e["installer_pending"]=false;return Task.CompletedTask;}
 }
}
