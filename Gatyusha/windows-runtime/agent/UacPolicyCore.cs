using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
namespace Gatyusha.Windows;

internal sealed record UacValue(bool Exists,int? Value,string? Kind);
internal sealed record UacBackup(UacValue Original,string CapturedAt,string OperationId);
internal interface IUacPolicyStore
{
 bool Administrator{get;}
 UacValue ReadValue();
 bool UacEnabled{get;}
 int SecureDesktop{get;}
 UacBackup? ReadBackup();
 void SaveBackup(UacBackup backup);
 void WriteValue(UacValue value);
}
internal sealed class UacPolicyCore(IUacPolicyStore store)
{
 static readonly JsonSerializerOptions json=new(){PropertyNamingPolicy=JsonNamingPolicy.CamelCase};
 internal JsonObject Snapshot(){
  var value=store.ReadValue();
  if(value.Exists&&(value.Kind!="DWord"||value.Value is <0 or >5||value.Value==null))throw new InvalidOperationException("UAC_POLICY_VALUE_UNSUPPORTED");
  var backup=store.ReadBackup();
  if(backup!=null&&(backup.Original==null||backup.Original.Exists&&(backup.Original.Kind!="DWord"||backup.Original.Value is <0 or >5||backup.Original.Value==null)||!backup.Original.Exists&&(backup.Original.Value!=null||backup.Original.Kind!=null)))throw new InvalidOperationException("UAC_BACKUP_INVALID");
  var result=new JsonObject{["state"]="available",["value"]=JsonSerializer.SerializeToNode(value,json),["uac_enabled"]=store.UacEnabled,["secure_desktop"]=store.SecureDesktop,["automatic_approval"]=store.UacEnabled&&value.Exists&&value.Value==0,["can_configure"]=store.Administrator,["backup"]=JsonSerializer.SerializeToNode(backup,json)};
  result["revision"]=Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(result.ToJsonString())));result["observed_at"]=DateTimeOffset.UtcNow.ToString("O");return result;
 }
 internal JsonObject Apply(string action,string revision,string operationId){
  if(!store.Administrator)throw new InvalidOperationException("ADMINISTRATOR_REQUIRED");
  if(action is not("enable" or "restore"))throw new InvalidOperationException("INVALID_UAC_ACTION");
  var before=Snapshot();
  if(before["revision"]!.ToString()!=revision)throw new InvalidOperationException("CONFIG_REVISION_CONFLICT");
  var current=store.ReadValue();var backup=store.ReadBackup();
  UacValue target;
  if(action=="enable"){
   if(!store.UacEnabled)throw new InvalidOperationException("UAC_DISABLED");
   if(backup==null){store.SaveBackup(new UacBackup(current,DateTimeOffset.UtcNow.ToString("O"),operationId));backup=store.ReadBackup()??throw new InvalidOperationException("UAC_BACKUP_NOT_SAVED");if(backup.Original!=current)throw new InvalidOperationException("CONFIG_REVISION_CONFLICT");}
   target=new UacValue(true,0,"DWord");
  }else target=backup?.Original??throw new InvalidOperationException("UAC_BACKUP_MISSING");
  store.WriteValue(target);
  var after=Snapshot();
  if(store.ReadValue()!=target||before["uac_enabled"]!.ToString()!=after["uac_enabled"]!.ToString()||before["secure_desktop"]!.ToString()!=after["secure_desktop"]!.ToString())throw new InvalidOperationException("POLICY_VERIFICATION_FAILED");
  return new JsonObject{["ok"]=true,["verified"]=true,["changed_key"]="ConsentPromptBehaviorAdmin",["changed"]=current!=target,["before"]=before,["after"]=after};
 }
}
