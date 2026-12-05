using Gatyusha.Windows;
var checks=0;
void Check(bool condition,string name){if(!condition)throw new Exception(name);checks++;}
string Revision(UacPolicyCore core)=>core.Snapshot()["revision"]!.ToString();
void Reject(Action action,string reason){try{action();throw new Exception("Expected "+reason);}catch(InvalidOperationException e){Check(e.Message==reason,reason);}}
foreach(var original in new[]{new UacValue(true,2,"DWord"),new UacValue(true,5,"DWord"),new UacValue(false,null,null),new UacValue(true,0,"DWord")}){
 var store=new MemoryPolicy{Value=original};var core=new UacPolicyCore(store);
 var revision=Revision(core);Check(Revision(core)==revision&&store.Writes==0&&store.Saves==0,"status is stable and read only");
 var result=core.Apply("enable",revision,"first");var backup=store.Backup;
 Check(store.Value.Value==0&&backup?.Original==original&&result["verified"]!.GetValue<bool>(),"enable saves exact original then verifies");
 core.Apply("enable",Revision(core),"repeat");Check(store.Saves==1&&store.Backup==backup,"repeat never replaces first backup");
 core.Apply("restore",Revision(core),"restore");Check(store.Value==original&&store.Backup==backup,"restore original DWORD or missing value exactly");
 Check(store.UacEnabled&&store.SecureDesktop==1,"other UAC settings untouched");
 core.Apply("restore",Revision(core),"repeat-restore");Check(store.Value==original,"repeat restore is safe");
}
var missing=new MemoryPolicy();var m=new UacPolicyCore(missing);Reject(()=>m.Apply("restore",Revision(m),"id"),"UAC_BACKUP_MISSING");Check(missing.Writes==0,"missing backup cannot guess defaults");
Reject(()=>m.Apply("enable",new string('0',64),"id"),"CONFIG_REVISION_CONFLICT");Check(missing.Writes==0&&missing.Saves==0,"stale revision does not write");
missing.Administrator=false;Reject(()=>m.Apply("enable",Revision(m),"id"),"ADMINISTRATOR_REQUIRED");missing.Administrator=true;
missing.UacEnabled=false;Reject(()=>m.Apply("enable",Revision(m),"id"),"UAC_DISABLED");missing.UacEnabled=true;
missing.DropBackup=true;Reject(()=>m.Apply("enable",Revision(m),"id"),"UAC_BACKUP_NOT_SAVED");Check(missing.Writes==0,"backup must be durable before policy write");missing.DropBackup=false;
missing.IgnoreWrite=true;Reject(()=>m.Apply("enable",Revision(m),"id"),"POLICY_VERIFICATION_FAILED");Check(missing.Backup?.Original.Value==5,"failed write retains recovery backup");missing.IgnoreWrite=false;
missing.Backup=new(new(true,99,"DWord"),"time","bad");Reject(()=>m.Snapshot(),"UAC_BACKUP_INVALID");
missing.Backup=null;missing.Value=new(true,5,"String");Reject(()=>m.Snapshot(),"UAC_POLICY_VALUE_UNSUPPORTED");
var protectedPolicy=new MemoryPolicy{MutateOtherPolicy=true};var p=new UacPolicyCore(protectedPolicy);Reject(()=>p.Apply("enable",Revision(p),"id"),"POLICY_VERIFICATION_FAILED");
Console.WriteLine($"UAC policy checks passed: {checks}; fake registry only, no Windows changes");

sealed class MemoryPolicy:IUacPolicyStore{
 public bool Administrator{get;set;}=true;
 public UacValue Value=new(true,5,"DWord");public UacBackup? Backup;public int Writes,Saves;
 public bool DropBackup,IgnoreWrite,MutateOtherPolicy;
 public bool UacEnabled{get;set;}=true;public int SecureDesktop{get;set;}=1;
 public UacValue ReadValue()=>Value;public UacBackup? ReadBackup()=>Backup;
 public void SaveBackup(UacBackup backup){Saves++;if(!DropBackup)Backup??=backup;}
 public void WriteValue(UacValue value){Writes++;if(!IgnoreWrite)Value=value;if(MutateOtherPolicy)SecureDesktop=0;}
}
