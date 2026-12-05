using Microsoft.Win32;
using System.Security.Principal;
using System.Text.Json;
using System.Text.Json.Nodes;
namespace Gatyusha.Windows;

internal sealed class WindowsUacPolicyStore:IUacPolicyStore
{
 const string Policy=@"SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System";
 const string Backup=@"SOFTWARE\Gatyusha\UacPolicyBackup";
 static RegistryKey Machine()=>RegistryKey.OpenBaseKey(RegistryHive.LocalMachine,RegistryView.Registry64);
 public bool Administrator{get;}
 internal WindowsUacPolicyStore(){using var identity=WindowsIdentity.GetCurrent();Administrator=new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator);}
 public UacValue ReadValue(){using var machine=Machine();using var key=machine.OpenSubKey(Policy);var value=key?.GetValue("ConsentPromptBehaviorAdmin");return value==null?new(false,null,null):new(true,value is int number?number:null,key!.GetValueKind("ConsentPromptBehaviorAdmin").ToString());}
 int Read(string name,int fallback){using var machine=Machine();using var key=machine.OpenSubKey(Policy);return key?.GetValue(name) is int value?value:fallback;}
 public bool UacEnabled=>Read("EnableLUA",1)!=0;
 public int SecureDesktop=>Read("PromptOnSecureDesktop",1);
 public UacBackup? ReadBackup(){using var machine=Machine();using var key=machine.OpenSubKey(Backup);var value=key?.GetValue("Original") as string;if(value==null)return null;try{return JsonSerializer.Deserialize<UacBackup>(value)??throw new Exception();}catch{throw new InvalidOperationException("UAC_BACKUP_INVALID");}}
 public void SaveBackup(UacBackup backup){using var machine=Machine();using var key=machine.CreateSubKey(Backup,true);if(key.GetValue("Original")!=null)return;key.SetValue("Original",JsonSerializer.Serialize(backup),RegistryValueKind.String);key.Flush();}
 public void WriteValue(UacValue value){using var machine=Machine();using var key=machine.OpenSubKey(Policy,true)??throw new InvalidOperationException("UAC_POLICY_UNAVAILABLE");if(value.Exists)key.SetValue("ConsentPromptBehaviorAdmin",value.Value!.Value,RegistryValueKind.DWord);else key.DeleteValue("ConsentPromptBehaviorAdmin",false);key.Flush();}
}
internal sealed class UacPolicyRuntime(State state,Agent client)
{
 internal static JsonObject Describe(){try{return new UacPolicyCore(new WindowsUacPolicyStore()).Snapshot();}catch(Exception e){return new JsonObject{["state"]="unavailable",["can_configure"]=false,["error"]=e.Message};}}
 static JsonObject Bind(JsonObject result,JsonObject payload){foreach(var key in new[]{"operation_id","device_id","node_epoch"})result[key]=payload[key]!.DeepClone();return result;}
 internal async Task<JsonObject> Execute(JsonObject command,CancellationToken ct){
  var id=State.String(command,"operation_id");var payload=command["payload"]!.AsObject();var kind=State.String(command,"kind");
  if(!Guid.TryParse(id,out _)||!Guid.TryParse(State.String(payload,"device_id"),out _)||kind!="uac."+State.String(payload,"action"))throw new InvalidOperationException("INVALID_UAC_ENVELOPE");
  state.Value["device_operations"]??=new JsonObject();var operations=state.Value["device_operations"]!.AsObject();
  if(operations[id] is JsonObject cached){if(State.String(cached,"params_hash")!=State.String(command,"params_hash"))throw new InvalidOperationException("IDEMPOTENCY_CONFLICT");return Bind(cached["result"]?.DeepClone()?.AsObject()??new JsonObject{["ok"]=false,["reason"]="UNKNOWN_OUTCOME"},payload);}
  if(State.Bool(command,"query_only"))return Bind(new JsonObject{["ok"]=false,["reason"]="UNKNOWN_OUTCOME"},payload);
  var authorized=await client.Request("/api/windows/node-channel/device-operations/"+id+"/authorize",new JsonObject(),ct);
  if(State.String(authorized,"kind")!=kind||State.String(authorized,"params_hash")!=State.String(command,"params_hash")||!JsonNode.DeepEquals(authorized["payload"],payload))throw new InvalidOperationException("ENVELOPE_CHANGED");
  if(DateTimeOffset.UtcNow>=DateTimeOffset.Parse(State.String(command,"deadline_at")))throw new InvalidOperationException("OPERATION_EXPIRED");
  var record=new JsonObject{["state"]="running",["params_hash"]=command["params_hash"]!.DeepClone()};operations[id]=record;await state.Save();
  JsonObject result;using var mutex=new Mutex(false,@"Global\GatyushaUacPolicy");var held=false;
  try{
   try{held=mutex.WaitOne(TimeSpan.FromSeconds(5));}catch(AbandonedMutexException){held=true;}
   if(!held)throw new InvalidOperationException("UAC_POLICY_BUSY");
   if(DateTimeOffset.UtcNow>=DateTimeOffset.Parse(State.String(command,"deadline_at")))throw new InvalidOperationException("OPERATION_EXPIRED");
   ct.ThrowIfCancellationRequested();result=new UacPolicyCore(new WindowsUacPolicyStore()).Apply(State.String(payload,"action"),State.String(payload,"expected_revision"),id);
  }catch(Exception e){result=new JsonObject{["ok"]=false,["verified"]=false,["reason"]=e is IOException?"UNKNOWN_OUTCOME":e.Message.Split(':')[0],["detail"]=e.Message,["after"]=Describe()};}
  finally{if(held)mutex.ReleaseMutex();}
  result=Bind(result,payload);OperationResults.Complete(record,result);await state.Save();return result;
 }
}
