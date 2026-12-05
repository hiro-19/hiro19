using System.Net;
using System.Text.Json.Nodes;
using Gatyusha.Windows;
var dir=Path.Combine(Path.GetTempPath(),"gatyusha-lifetime-"+Guid.NewGuid());Directory.CreateDirectory(dir);var checks=0;
void Check(bool value,string name){if(!value)throw new Exception(name);checks++;}
JsonObject Binding(string token)=>new(){["url"]="http://example.invalid",["node_id"]="node-id",["token"]=token};
try{
 foreach(var status in new[]{HttpStatusCode.Unauthorized}){
  var file=Path.Combine(dir,((int)status)+".dat");var binding=Binding("old-credential");using var lifetime=new ConnectorLifetime(file,binding);var stopped=0;var calls=0;
  async Task Channel(CancellationToken ct){try{await Task.Delay(Timeout.Infinite,ct);}finally{Interlocked.Increment(ref stopped);}}
  async Task Revoke(CancellationToken ct){await Task.Delay(20,ct);Interlocked.Increment(ref calls);await lifetime.CheckResponse(status,new JsonObject{["error"]="NODE_UNAUTHORIZED"});}
  await lifetime.RunChannels(ct=>new[]{Channel(ct),Revoke(ct),Channel(ct)},CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(3));
  Check(lifetime.BindingRevoked&&lifetime.Token.IsCancellationRequested,"credential revocation terminates lifetime");Check(stopped==2,"all channels drain even when cancellation masks the credential exception");Check(calls==1,"revoked binding is never retried");Check(ConnectorLifetime.IsBlocked(file,binding),"same revoked binding cannot restart after a session event");
  var marker=await File.ReadAllTextAsync(file+".revoked");Check(!marker.Contains("old-credential"),"marker does not expose credentials");Check(!ConnectorLifetime.IsBlocked(file,Binding("new-credential")),"new enrollment automatically clears the startup block");
  try{await lifetime.CheckResponse(status,new JsonObject{["error"]="NODE_UNAUTHORIZED"});}catch(BindingRevokedException){}
  Check(marker==await File.ReadAllTextAsync(file+".revoked"),"concurrent repeated rejection does not rewrite the first marker");
 }
 var otherFile=Path.Combine(dir,"unrelated.dat");using(var lifetime=new ConnectorLifetime(otherFile,Binding("credential"))){
  foreach(var item in new[]{(HttpStatusCode.InternalServerError,"NODE_UNAUTHORIZED"),(HttpStatusCode.Unauthorized,"OTHER_ERROR"),(HttpStatusCode.Forbidden,"NODE_UNAUTHORIZED"),(HttpStatusCode.Forbidden,"STALE_NODE"),(HttpStatusCode.OK,"NODE_UNAUTHORIZED")}){await lifetime.CheckResponse(item.Item1,new JsonObject{["error"]=item.Item2});Check(!lifetime.BindingRevoked&&!lifetime.Token.IsCancellationRequested,"unrelated errors do not disable a binding");}
  var siblingStopped=false;
  async Task NetworkError(CancellationToken ct){await Task.Delay(20,ct);throw new IOException("temporary network outage");}
  async Task Sibling(CancellationToken ct){try{await Task.Delay(Timeout.Infinite,ct);}finally{siblingStopped=true;}}
  var failed=false;try{await lifetime.RunChannels(ct=>new[]{NetworkError(ct),Sibling(ct)},CancellationToken.None);}catch(IOException){failed=true;}
  Check(failed&&siblingStopped&&!lifetime.BindingRevoked,"network errors remain retryable and drain their old cycle");Check(!File.Exists(otherFile+".revoked"),"outage creates no permanent block");
 }
 var installed=Path.Combine(dir,"user-application.exe");var data=Path.Combine(dir,"user-data.txt");await File.WriteAllTextAsync(installed,"existing application");await File.WriteAllTextAsync(data,"existing user data");
 var savedConfig=Path.Combine(dir,"binding.dat");await File.WriteAllTextAsync(savedConfig,"encrypted existing configuration");using(var lifetime=new ConnectorLifetime(savedConfig,Binding("old"))){try{await lifetime.CheckResponse(HttpStatusCode.Unauthorized,new JsonObject{["error"]="NODE_UNAUTHORIZED"});}catch(BindingRevokedException){}}
 Check(await File.ReadAllTextAsync(installed)=="existing application"&&await File.ReadAllTextAsync(data)=="existing user data","application and user files survive unbinding");Check(await File.ReadAllTextAsync(savedConfig)=="encrypted existing configuration","existing connection file is preserved for deliberate reenrollment");
 await File.WriteAllTextAsync(savedConfig+".revoked","broken-json");Check(!ConnectorLifetime.IsBlocked(savedConfig,Binding("new")),"damaged advisory marker cannot prevent a newly enrolled binding reaching server auth");
 Console.WriteLine($"Connector lifetime checks passed: {checks}");
}finally{Directory.Delete(dir,true);}
