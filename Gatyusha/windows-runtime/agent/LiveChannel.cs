using System.Buffers.Binary;
using System.Diagnostics;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json.Nodes;

namespace Gatyusha.Windows;

internal sealed class LiveChannel : IAsyncDisposable
{
    readonly JsonObject config;
    readonly string epoch;
    readonly SemaphoreSlim sender = new(1, 1);
    readonly SemaphoreSlim sessions = new(1, 1);
    ClientWebSocket? socket;
    LiveSession? session;
    internal static string EncoderPath => Path.Combine(AppContext.BaseDirectory, "ffmpeg.exe");
    internal LiveChannel(JsonObject config, string epoch) { this.config = config; this.epoch = epoch; }
    internal async Task Send(JsonObject value, CancellationToken ct) => await SendBytes(Encoding.UTF8.GetBytes(value.ToJsonString()), WebSocketMessageType.Text, ct);
    internal async Task SendBytes(byte[] bytes, WebSocketMessageType type, CancellationToken ct)
    {
        await sender.WaitAsync(ct);
        try { if (socket?.State != WebSocketState.Open) throw new IOException("LIVE_CHANNEL_CLOSED"); await socket.SendAsync(bytes, type, true, ct); }
        finally { sender.Release(); }
    }
    internal async Task Run(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            try
            {
                using var ws = new ClientWebSocket(); socket = ws;
                ws.Options.Proxy = null; ws.Options.KeepAliveInterval = TimeSpan.FromSeconds(10);
                var uri = new UriBuilder(State.String(config, "url")) { Path = "/api/windows/live/node" }; uri.Scheme = uri.Scheme == "https" ? "wss" : "ws";
                await ws.ConnectAsync(uri.Uri, ct);
                await Send(new JsonObject { ["type"] = "auth", ["token"] = State.String(config, "token"), ["epoch"] = epoch }, ct);
                using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct);
                var watchdog = Task.Run(async () =>
                {
                    while (!linked.IsCancellationRequested) { var current = session; if (current != null && !current.Valid(false)) await Stop(); await Task.Delay(100, linked.Token); }
                }, linked.Token);
                try
                {
                    var buffer = new byte[8192];
                    while (ws.State == WebSocketState.Open && !ct.IsCancellationRequested)
                    {
                        var count = 0; WebSocketReceiveResult received;
                        do
                        {
                            received = await ws.ReceiveAsync(new ArraySegment<byte>(buffer, count, buffer.Length - count), ct);
                            if (received.MessageType == WebSocketMessageType.Close) return;
                            count += received.Count;
                            if (count >= buffer.Length || received.MessageType != WebSocketMessageType.Text) throw new IOException("INVALID_LIVE_MESSAGE");
                        } while (!received.EndOfMessage);
                        var message = JsonNode.Parse(buffer.AsSpan(0, count))!.AsObject();
                        var type = State.String(message, "type");
                        if (type == "start")
                        {
                            await Stop();
                            await sessions.WaitAsync(ct);
                            try { session = new LiveSession(this, State.String(message, "stream_id"), message["grant"]!.DeepClone().AsObject(), epoch, linked.Token); session.Start(); }
                            finally { sessions.Release(); }
                        }
                        else if (session != null && session.Id == State.String(message, "stream_id"))
                        {
                            if (type == "renew") session.Renew(message["grant"]!.AsObject());
                            else if (type == "stop") await Stop();
                            else if (type == "release") session.Release();
                            else if (type == "input")
                            {
                                session.QueueInput(message);
                            }
                        }
                    }
                }
                finally { linked.Cancel(); await Stop(); try { await watchdog; } catch (OperationCanceledException) { } }
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { break; }
            catch (Exception ex) { Console.Error.WriteLine("实时桌面通道：" + ex.Message); }
            finally { socket = null; await Stop(); }
            await Task.Delay(1500, ct);
        }
    }
    internal async Task Stop()
    {
        await sessions.WaitAsync();
        try { var current = session; session = null; if (current != null) await current.DisposeAsync(); }
        finally { sessions.Release(); }
    }
    internal async Task StopForOperation(string kind,string environmentId)
    {
        if (kind is "environment.start" or "environment.control" or "environment.resume" or "environment.stop")
        {
            var current=session;
            if(kind=="environment.stop"&&current!=null&&current.EnvironmentId!=environmentId)return;
            if(current!=null) { using var deadline=new CancellationTokenSource(1000); try { await Send(new JsonObject {["type"]="error",["stream_id"]=current.Id,["message"]="桌面控制权已更新，正在重新连接"},deadline.Token); } catch { } }
            await Stop();
        }
    }
    public async ValueTask DisposeAsync() { await Stop(); socket?.Abort(); }
}

internal sealed class LiveSession : IAsyncDisposable
{
    readonly LiveChannel channel;
    readonly JsonObject grant;
    readonly string epoch;
    readonly CancellationTokenSource cancellation;
    readonly object inputLock = new();
    readonly object queueLock = new();
    Task inputTail = Task.CompletedTask;
    int queuedInputs;
    readonly HashSet<ushort> keys = new();
    readonly HashSet<int> buttons = new();
    readonly System.Drawing.Rectangle screen;
    long until, lastSequence;
    Process? encoder;
    CaptureJob? captureJob;
    Task? video;
    internal string Id { get; }
    internal string EnvironmentId => State.String(grant,"environment_id");
    internal LiveSession(LiveChannel channel, string id, JsonObject grant, string epoch, CancellationToken ct)
    {
        if (!Guid.TryParse(id, out _)) throw new InvalidOperationException("INVALID_STREAM");
        this.channel = channel; Id = id; this.grant = grant; this.epoch = epoch;
        cancellation = CancellationTokenSource.CreateLinkedTokenSource(ct); screen = SystemInformation.VirtualScreen;
        Renew(grant);
    }
    internal void Start() => video = Task.Run(Capture, cancellation.Token);
    internal bool Valid(bool control)
    {
        var d = Native.Desktop();
        return !cancellation.IsCancellationRequested && Environment.TickCount64 < Interlocked.Read(ref until) && !d.locked && d.interactive &&
            d.id == State.String(grant, "desktop_id") && Native.BootId() == State.String(grant, "boot_id") && SystemInformation.VirtualScreen == screen &&
            State.String(grant, "node_epoch") == epoch && (!control || State.Bool(grant, "can_control"));
    }
    internal void Renew(JsonObject next)
    {
        foreach (var key in new[] { "device_id", "node_id", "node_epoch", "runtime_generation", "desktop_id", "boot_id", "environment_id", "fence", "control_revision", "control_owner" })
            if (next[key]?.ToJsonString() != grant[key]?.ToJsonString()) { cancellation.Cancel(); Release(); return; }
        if (State.Bool(next, "can_control") != State.Bool(grant, "can_control")) { cancellation.Cancel(); Release(); return; }
        var duration = Math.Clamp(next["lease_remaining_ms"]?.GetValue<int>() ?? 0, 0, 1500);
        Interlocked.Exchange(ref until, Environment.TickCount64 + duration);
    }
    internal void QueueInput(JsonObject message)
    {
        var received=Environment.TickCount64;
        lock(queueLock)
        {
            if(++queuedInputs>100) { queuedInputs--;cancellation.Cancel();return; }
            inputTail=inputTail.ContinueWith(async _=>
            {
                try
                {
                    if(cancellation.IsCancellationRequested)return;
                    if(Environment.TickCount64-received>250)throw new InvalidOperationException("输入积压，请重试");
                    Input(message);
                    await channel.Send(new JsonObject {["type"]="input_ack",["stream_id"]=Id,["sequence"]=message["sequence"]!.DeepClone()},cancellation.Token);
                }
                catch(OperationCanceledException) when(cancellation.IsCancellationRequested) { }
                catch(Exception ex)
                {
                    Release();
                    try { await channel.Send(new JsonObject {["type"]="input_error",["stream_id"]=Id,["message"]=ex.Message},cancellation.Token); } catch { }
                }
                finally { lock(queueLock)queuedInputs--; }
            },CancellationToken.None,TaskContinuationOptions.None,TaskScheduler.Default).Unwrap();
        }
    }
    internal void Release()
    {
        lock (inputLock)
        {
            foreach (var key in keys) try { Native.Key(key, true); } catch { }
            keys.Clear();
            foreach (var button in buttons) try { Native.Mouse(button == 0 ? 4u : button == 1 ? 16u : 64u); } catch { }
            buttons.Clear();
        }
    }
    internal void Input(JsonObject message)
    {
        lock (inputLock)
        {
            if (!Valid(true) || State.String(message, "revision") != State.String(grant, "control_revision")) throw new InvalidOperationException("人工控制权已失效");
            var sequence = message["sequence"]!.GetValue<long>(); if (sequence <= lastSequence) throw new InvalidOperationException("输入序号已失效"); lastSequence = sequence;
            var e = message["event"]!.AsObject(); var type = State.String(e, "type");
            if (type is "pointer" or "wheel")
            {
                var x = e["x"]!.GetValue<double>(); var y = e["y"]!.GetValue<double>();
                if (!double.IsFinite(x) || !double.IsFinite(y) || x < 0 || y < 0 || x > 1 || y > 1) throw new InvalidOperationException("鼠标位置无效");
                Native.SetCursorPos(screen.Left + (int)(x * (screen.Width - 1)), screen.Top + (int)(y * (screen.Height - 1)));
                if (type == "pointer")
                {
                    var action = State.String(e, "action"); var button = e["button"]!.GetValue<int>(); if (button is < 0 or > 2) throw new InvalidOperationException("鼠标按键无效");
                    if (action == "down") { Native.Mouse(button == 0 ? 2u : button == 1 ? 8u : 32u); buttons.Add(button); }
                    else if (action == "up") { Native.Mouse(button == 0 ? 4u : button == 1 ? 16u : 64u); buttons.Remove(button); }
                    else if (action != "move") throw new InvalidOperationException("鼠标动作无效");
                }
                else { var delta = e["delta"]!.GetValue<int>(); if (Math.Abs(delta) > 1200) throw new InvalidOperationException("滚轮输入无效"); Native.Mouse(0x800, unchecked((uint)delta)); }
            }
            else if (type == "key")
            {
                var key = e["keycode"]!.GetValue<int>(); var action = State.String(e, "action"); if (key is < 1 or > 254 || (action != "down" && action != "up")) throw new InvalidOperationException("键盘输入无效");
                Native.Key((ushort)key, action == "up"); if (action == "up") keys.Remove((ushort)key); else keys.Add((ushort)key);
            }
            else if (type == "text")
            {
                var text = State.String(e, "text"); if (Encoding.UTF8.GetByteCount(text) > 4096) throw new InvalidOperationException("文字过长");
                // The browser paste event represents text, not a remote clipboard shortcut.
                foreach (var modifier in new ushort[] { 16, 17, 18, 91, 92 }) if (keys.Remove(modifier)) Native.Key(modifier, true);
                Native.Text(text,()=>Valid(true));
            }
            else throw new InvalidOperationException("不支持的输入动作");
        }
    }
    async Task Packet(byte[] data, bool configuration, bool keyframe, long pts, CancellationToken ct)
    {
        var packet = new byte[48 + data.Length]; Encoding.ASCII.GetBytes(Id, packet);
        var flags = (ulong)pts | (configuration ? 1UL << 63 : 0) | (keyframe ? 1UL << 62 : 0);
        BinaryPrimitives.WriteUInt64BigEndian(packet.AsSpan(36), flags); BinaryPrimitives.WriteUInt32BigEndian(packet.AsSpan(44), (uint)data.Length); data.CopyTo(packet, 48);
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct); timeout.CancelAfter(1000);
        await channel.SendBytes(packet, WebSocketMessageType.Binary, timeout.Token);
    }
    async Task Capture()
    {
        var ct = cancellation.Token;
        try
        {
            if (!Valid(false)) throw new InvalidOperationException("Windows桌面已锁定或控制会话失效");
            if (!File.Exists(LiveChannel.EncoderPath)) throw new InvalidOperationException("实时视频组件缺失，请更新连接器");
            var factor = Math.Min(1.0, Math.Min(1920.0 / screen.Width, 1080.0 / screen.Height));
            var width = Math.Max(16, (int)(screen.Width * factor) / 2 * 2); var height = Math.Max(16, (int)(screen.Height * factor) / 2 * 2);
            var start = new ProcessStartInfo(LiveChannel.EncoderPath) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true };
            foreach (var arg in new[] { "-hide_banner", "-loglevel", "error", "-nostdin", "-f", "gdigrab", "-framerate", "30", "-draw_mouse", "1", "-i", "desktop", "-an", "-vf", $"scale={width}:{height}", "-c:v", "libx264", "-threads", "2", "-preset", "ultrafast", "-tune", "zerolatency", "-profile:v", "baseline", "-pix_fmt", "yuv420p", "-g", "30", "-keyint_min", "30", "-sc_threshold", "0", "-bf", "0", "-crf", "24", "-maxrate", "6M", "-bufsize", "1M", "-x264-params", "repeat-headers=1:aud=1", "-flush_packets", "1", "-f", "h264", "pipe:1" }) start.ArgumentList.Add(arg);
            encoder = Process.Start(start) ?? throw new InvalidOperationException("无法启动桌面编码");
            captureJob = new CaptureJob(encoder);
            var stderr = Runtime.ReadLiveError(encoder.StandardError, ct);
            await channel.Send(new JsonObject { ["type"] = "meta", ["stream_id"] = Id, ["meta"] = new JsonObject { ["codec"] = "h264", ["width"] = width, ["height"] = height, ["fps"] = 30 } }, ct);
            var parser = new AnnexB(); var buffer = new byte[65536]; var clock = Stopwatch.StartNew(); var configured = false;
            while (!ct.IsCancellationRequested)
            {
                var count = await encoder.StandardOutput.BaseStream.ReadAsync(buffer, ct); if (count == 0) break;
                foreach (var frame in parser.Push(buffer.AsSpan(0, count)))
                {
                    if (!Valid(false)) throw new InvalidOperationException("桌面会话已失效");
                    var nals = AnnexB.Nals(frame).ToArray();
                    if (!configured)
                    {
                        var config = nals.Where(n => AnnexB.Type(n) is 7 or 8).SelectMany(n => n).ToArray();
                        if (!nals.Any(n => AnnexB.Type(n) == 7) || !nals.Any(n => AnnexB.Type(n) == 8)) continue;
                        await Packet(config, true, false, 0, ct); configured = true;
                    }
                    await Packet(frame, false, nals.Any(n => AnnexB.Type(n) == 5), clock.ElapsedTicks * 1000000 / Stopwatch.Frequency, ct);
                }
            }
            if (!ct.IsCancellationRequested) throw new InvalidOperationException("视频编码停止：" + await stderr);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { }
        catch (Exception ex) { try { await channel.Send(new JsonObject { ["type"] = "error", ["stream_id"] = Id, ["message"] = ex.Message }, CancellationToken.None); } catch { } }
        finally { cancellation.Cancel(); Release(); if (encoder != null) { try { if (!encoder.HasExited) encoder.Kill(true); } catch { } } }
    }
    public async ValueTask DisposeAsync()
    {
        cancellation.Cancel(); Release();
        if (encoder != null) { try { if (!encoder.HasExited) encoder.Kill(true); } catch { } }
        if (video != null) { try { await video; } catch (OperationCanceledException) { } }
        Task pending; lock(queueLock)pending=inputTail; await pending;
        captureJob?.Dispose(); encoder?.Dispose(); cancellation.Dispose();
    }
}
