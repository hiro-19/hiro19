using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
namespace Gatyusha.Windows;

internal sealed class BindingRevokedException():Exception("设备绑定已撤销，连接器自动退出");

// Ordinary outages retry. Only a node-channel credential rejection retires
// this exact binding; a newly enrolled credential remains usable.
internal sealed class ConnectorLifetime(string configFile,JsonObject binding):IDisposable
{
 readonly CancellationTokenSource shutdown=new();
 int revoked;
 internal bool BindingRevoked=>Volatile.Read(ref revoked)!=0;
 internal CancellationToken Token=>shutdown.Token;
 static string Fingerprint(JsonObject config)=>Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(string.Join('\n',config["url"]?.ToString(),config["node_id"]?.ToString(),config["token"]?.ToString()))));
 internal static bool IsBlocked(string file,JsonObject config){
  var marker=file+".revoked";if(!File.Exists(marker))return false;
  try{return JsonNode.Parse(File.ReadAllText(marker))?["fingerprint"]?.ToString()==Fingerprint(config);}
  catch(Exception e) when(e is IOException or System.Text.Json.JsonException){return false;}
 }
 internal async Task RunChannels(Func<CancellationToken,Task[]> start,CancellationToken stop){
  using var cycle=CancellationTokenSource.CreateLinkedTokenSource(stop,Token);var channels=start(cycle.Token);
  try{await Task.WhenAny(channels);}
  finally{
   cycle.Cancel();
   try{await Task.WhenAll(channels);}
   catch(Exception) when(BindingRevoked){}
   catch(OperationCanceledException) when(cycle.IsCancellationRequested){}
  }
 }
 internal async Task CheckResponse(HttpStatusCode status,JsonObject body){
  // 403 also covers stale handoff/operation scopes; it does not revoke the
  // connector credential. The server's credential rejection is HTTP 401.
  if(status!=HttpStatusCode.Unauthorized||body["error"]?.ToString()!="NODE_UNAUTHORIZED")return;
  if(Interlocked.Exchange(ref revoked,1)==0){
   try{
    var marker=configFile+".revoked";var temp=marker+".tmp";
    await File.WriteAllTextAsync(temp,new JsonObject{["fingerprint"]=Fingerprint(binding),["revoked_at"]=DateTimeOffset.UtcNow.ToString("O")}.ToJsonString());
    File.Move(temp,marker,true);
   }catch(Exception e){Console.Error.WriteLine("保存解绑状态失败："+e.Message);}
   finally{shutdown.Cancel();}
  }
  throw new BindingRevokedException();
 }
 public void Dispose()=>shutdown.Dispose();
}
