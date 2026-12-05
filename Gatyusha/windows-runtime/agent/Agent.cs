using System.Net.Http;
using System.Diagnostics;
using System.Net.Http.Headers;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text.Json;
using System.Text.Json.Nodes;
namespace Gatyusha.Windows;

internal sealed class Agent : IDisposable
{
    readonly HttpClient http = new() { Timeout = TimeSpan.FromMinutes(6) }; readonly JsonObject config; readonly State state;
    readonly Runtime runtime; readonly UacPolicyRuntime policies; readonly ConnectorLifetime lifetime; readonly SemaphoreSlim commandLock = new(1, 1); JsonArray environments = new(); string epoch = "0";
    internal LiveChannel? Live;
    internal string Status { get; private set; } = "等待连接";
    internal bool BindingRevoked=>lifetime.BindingRevoked;
    internal Agent(JsonObject config, State state,string configFile) { this.config = config; this.state = state; lifetime=new ConnectorLifetime(configFile,config); http.BaseAddress = new Uri(State.String(config, "url").TrimEnd('/') + "/"); http.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", State.String(config, "token")); runtime = new Runtime(state, this); policies=new UacPolicyRuntime(state,this); }
    internal async Task<JsonObject> Request(string path, JsonNode body, CancellationToken ct = default) { using var request = new HttpRequestMessage(HttpMethod.Post, path) { Content = new StringContent(body.ToJsonString(), System.Text.Encoding.UTF8, "application/json") }; using var requestTimeout=CancellationTokenSource.CreateLinkedTokenSource(ct);requestTimeout.CancelAfter(TimeSpan.FromSeconds(12));using var response = await http.SendAsync(request, requestTimeout.Token); var json = JsonNode.Parse(await response.Content.ReadAsStringAsync(ct))?.AsObject() ?? throw new InvalidOperationException("INVALID_SERVER_RESPONSE"); await lifetime.CheckResponse(response.StatusCode,json); if (!response.IsSuccessStatusCode) throw new InvalidOperationException(State.String(json, "error", "HTTP_" + (int)response.StatusCode) + ": " + State.String(json, "message")); return json; }
    internal static JsonObject Descriptor() { var d = Native.Desktop(); var admin = new WindowsPrincipal(WindowsIdentity.GetCurrent()).IsInRole(WindowsBuiltInRole.Administrator); JsonObject Cap(string state, string? reason = null) => new() { ["state"] = state, ["reason_code"] = reason }; return new JsonObject { ["connector_version"] = typeof(Agent).Assembly.GetName().Version?.ToString(), ["identity"] = Native.Fingerprint(), ["boot_id"] = Native.BootId(), ["boot_id_source"] = Native.BootIdentityInfo.Source, ["boot_id_warning"] = Native.BootIdentityInfo.Warning, ["name"] = Environment.MachineName, ["os"] = RuntimeInformation.OSDescription, ["architecture"] = RuntimeInformation.OSArchitecture.ToString(), ["desktop"] = JsonSerializer.SerializeToNode(Desktop.Descriptor()), ["uac_policy"]=UacPolicyRuntime.Describe(), ["capabilities"] = new JsonObject { ["live"] = Cap(File.Exists(LiveChannel.EncoderPath) ? "supported" : "unsupported", File.Exists(LiveChannel.EncoderPath) ? null : "ENCODER_MISSING"), ["desktop"] = Cap(d.interactive && !d.locked ? "supported" : "unsupported", d.locked ? "DESKTOP_LOCKED" : null), ["screenshot"] = Cap("unknown", "PROBE_ON_DEMAND"), ["ui_automation"] = Cap("unknown", "PROBE_ON_DEMAND"), ["input"] = Cap("unknown", "PROBE_ON_DEMAND"), ["administrator"] = Cap(admin ? "supported" : "unsupported"), ["installer_completion"] = Cap("supported"), ["uac_policy"]=Cap("supported"), ["automatic_unbind_exit"]=Cap("supported"), ["kernel_debugging"] = Cap("unsupported", "NOT_IMPLEMENTED"), ["https_decryption"] = Cap("unsupported", "REQUIRES_SEPARATE_ADAPTATION") } }; }
    internal async Task Run(CancellationToken stop)
    {
        using var full=CancellationTokenSource.CreateLinkedTokenSource(stop,lifetime.Token);var ct=full.Token;
        await state.Save();
        while(!ct.IsCancellationRequested){
            try{
                Status="连接中";
                var connected=await Request("/api/windows/node-channel/connect",new JsonObject{["instance_id"]=Guid.NewGuid().ToString(),["protocol_version"]=1,["identity"]=Native.Fingerprint(),["descriptor"]=Descriptor()},ct);
                epoch=State.String(connected,"epoch");await Beat(ct);Status="已连接 · 等待任务";
                await using var live=new LiveChannel(config,epoch);Live=live;
                await lifetime.RunChannels(token=>new[]{Heartbeats(token),Commands(token),Frames(token),live.Run(token)},ct);
            }
            catch(Exception) when(BindingRevoked){break;}
            catch(OperationCanceledException) when(ct.IsCancellationRequested){break;}
            catch(Exception e){Status="连接中断 · 保留现场 · "+e.Message;Console.Error.WriteLine(Status);}
            finally{Live=null;}
            if(ct.IsCancellationRequested)break;
            try{await Task.Delay(3000,ct);}catch(OperationCanceledException) when(ct.IsCancellationRequested){break;}
        }
        if(BindingRevoked)Status="设备已解绑 · 连接器已停止";
    }
    async Task Beat(CancellationToken ct) { var reply = await Request("/api/windows/node-channel/heartbeat", new JsonObject { ["epoch"] = epoch, ["descriptor"] = Descriptor() }, ct); environments = reply["environments"]?.DeepClone()?.AsArray() ?? new JsonArray(); }
    async Task Heartbeats(CancellationToken ct) { while (!ct.IsCancellationRequested) { await Task.Delay(2000, ct); await Beat(ct); } }
    async Task Commands(CancellationToken ct) { while (!ct.IsCancellationRequested) { var reply = await Request("/api/windows/node-channel/pull", new JsonObject { ["epoch"] = epoch }, ct); if (reply["operation"] is not JsonObject op) { await Task.Delay(250, ct); continue; } await commandLock.WaitAsync(ct); try { var deviceOperation=State.String(op,"scope")=="device"; JsonObject result; try { Status = "执行：" + State.String(op, "kind"); result = deviceOperation ? await policies.Execute(op,ct) : await runtime.Execute(op,ct); } catch (Exception e) { result = new JsonObject { ["ok"] = false, ["reason"] = e.Message.Split(':')[0], ["detail"] = e.Message }; foreach (var k in deviceOperation ? new[]{"device_id","node_epoch"} : new[] { "environment_id", "device_id", "fence", "control_revision", "runtime_generation" }) result[k] = op["payload"]?[k]?.DeepClone(); result["operation_id"] = State.String(op, "operation_id"); } await Request("/api/windows/node-channel/"+(deviceOperation?"device-operations/":"operations/") + State.String(op, "operation_id") + "/ack", new JsonObject { ["result"] = result }, ct); Status = "已连接 · 任务现场保留"; } finally { commandLock.Release(); } } }
    async Task Frames(CancellationToken ct) { while (!ct.IsCancellationRequested) { var current = environments.DeepClone().AsArray(); foreach (var e in current) { if (!State.Bool(e, "want_frame") || !new[] { "running", "paused", "recovering" }.Contains(State.String(e, "state"))) continue; try { var bytes = Desktop.Capture(); using var body = new ByteArrayContent(bytes); body.Headers.ContentType = new MediaTypeHeaderValue("image/jpeg"); using var message = new HttpRequestMessage(HttpMethod.Post, "/api/windows/node-channel/frames/" + State.String(e, "environment_id")) { Content = body }; message.Headers.Add("X-Node-Epoch", epoch); message.Headers.Add("X-Runtime-Generation", State.String(e, "runtime_generation")); using var response = await http.SendAsync(message, ct); response.EnsureSuccessStatusCode(); } catch (Exception ex) when (ex is not OperationCanceledException) { Status = "画面不可用：" + ex.Message; } } await Task.Delay(250, ct); } }
    internal async Task<JsonObject> Upload(string environmentId, string operationId, string kind, string mime, byte[] bytes, CancellationToken ct) { using var message = new HttpRequestMessage(HttpMethod.Post, "/api/windows/node-channel/operations/" + operationId + "/artifacts") { Content = new ByteArrayContent(bytes) }; message.Content.Headers.ContentType = new MediaTypeHeaderValue(mime); message.Headers.Add("X-Artifact-Kind", kind); using var response = await http.SendAsync(message, ct); var json = JsonNode.Parse(await response.Content.ReadAsStringAsync(ct))!.AsObject(); if (!response.IsSuccessStatusCode) throw new InvalidOperationException("ARTIFACT_UPLOAD_FAILED: " + json.ToJsonString()); return json["artifact"]!.DeepClone().AsObject(); }
    internal async Task<(string name, string sha256, byte[] bytes)> Package(string environmentId, string packageId, CancellationToken ct) { using var response = await http.GetAsync("/api/windows/node-channel/packages/" + packageId + "?environment_id=" + environmentId, ct); if (!response.IsSuccessStatusCode) throw new InvalidOperationException("PACKAGE_DOWNLOAD_FAILED"); var name = Uri.UnescapeDataString(response.Headers.GetValues("X-Package-Name").Single()); var sha = response.Headers.GetValues("X-Artifact-Sha256").Single(); var bytes = await response.Content.ReadAsByteArrayAsync(ct); return (name, sha, bytes); }
    internal async Task Takeover() { var e = environments.FirstOrDefault(e => State.String(e, "state") == "running"); if (e == null) { Status = "当前没有运行中的任务桌面"; return; } try { await Request("/api/windows/node-channel/interrupt", new JsonObject { ["environment_id"] = State.String(e, "environment_id"), ["epoch"] = epoch }); Status = "已申请人工接管，等待当前动作结束"; } catch (Exception ex) { Status = ex.Message; } }
    public void Dispose() { runtime.Dispose(); http.Dispose(); commandLock.Dispose(); lifetime.Dispose(); }
}
