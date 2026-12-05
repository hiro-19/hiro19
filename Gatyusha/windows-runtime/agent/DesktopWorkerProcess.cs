using System.Diagnostics;
using System.Text;
using System.Text.Json.Nodes;

namespace Gatyusha.Windows;

internal interface IDesktopWorker : IDisposable
{
    StreamWriter Input { get; }
    StreamReader Output { get; }
    bool HasExited { get; }
    Task<bool> Stop();
}

// UIA providers are external COM servers. CancellationToken cannot interrupt
// a blocked provider call. Keep the client and its snapshots in a killable
// process, separate from the persistent task application Job.
internal sealed class DesktopWorkerProcess : IDisposable
{
    readonly Func<IDesktopWorker> start;
    readonly TimeSpan budget;
    readonly SemaphoreSlim serial = new(1, 1);
    IDesktopWorker? worker;
    bool disposed, needsStop;
    internal DesktopWorkerProcess(Func<IDesktopWorker>? factory = null, TimeSpan? timeout = null)
    { start = factory ?? (() => new NativeDesktopWorker()); budget = timeout ?? TimeSpan.FromSeconds(15); }

    internal async Task<JsonObject> Execute(string kind, JsonObject environment, JsonObject payload, bool human, CancellationToken ct)
    {
        if (kind is not ("observe" or "action")) throw new InvalidOperationException("UNSUPPORTED_DESKTOP_COMMAND");
        await serial.WaitAsync(ct);
        try
        {
            ObjectDisposedException.ThrowIf(disposed, this);
            if (worker?.HasExited == true) { worker.Dispose(); worker = null; needsStop = false; }
            if (needsStop && !await StopWorker())
                return new JsonObject { ["ok"] = false, ["reason"] = "DESKTOP_HELPER_STOP_UNCONFIRMED", ["helper_stopped"] = false };
            worker ??= start();
            var active = worker;
            using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
            deadline.CancelAfter(budget);
            var id = Guid.NewGuid().ToString();
            // The worker has no platform credentials or ledger access. Only
            // ownership identities and the current desktop command cross IPC.
            var env = new JsonObject {
                ["root"] = environment["root"]?.DeepClone(),
                ["processes"] = environment["processes"]?.DeepClone() ?? new JsonArray(),
                ["installer_pending"] = environment["installer_pending"]?.DeepClone()
            };
            var request = new JsonObject { ["id"] = id, ["kind"] = kind, ["environment"] = env, ["payload"] = payload.DeepClone(), ["human"] = human };
            async Task<JsonObject> Exchange()
            {
                deadline.Token.ThrowIfCancellationRequested();
                await active.Input.WriteLineAsync(request.ToJsonString().AsMemory(), deadline.Token);
                await active.Input.FlushAsync(deadline.Token);
                var reply = JsonNode.Parse(await ReadLine(active.Output, deadline.Token))!.AsObject();
                if (reply["id"]?.ToString() != id || reply["result"] is not JsonObject result)
                    throw new IOException("DESKTOP_WORKER_INVALID_REPLY");
                return result.DeepClone().AsObject();
            }
            var exchange = Exchange();
            try
            {
                // Enforce the budget even if a pipe implementation ignores its
                // cancellation token; closing the stopped child releases the IO.
                return await exchange.WaitAsync(deadline.Token);
            }
            catch (Exception error)
            {
                needsStop = true;
                var stopped = await StopWorker();
                _ = exchange.ContinueWith(t => { _ = t.Exception; }, TaskContinuationOptions.OnlyOnFaulted);
                return new JsonObject {
                    ["ok"] = false,
                    ["reason"] = kind == "action" ? "UNKNOWN_OUTCOME" : error is OperationCanceledException ? "READ_TIMEOUT" : "DESKTOP_READ_FAILED",
                    ["helper_stopped"] = stopped,
                    ["timed_out_or_cancelled"] = error is OperationCanceledException,
                    ["detail"] = stopped
                        ? "桌面辅助进程已确认停止，旧快照已失效，请重新观察。动作结果仍需核对，禁止自动重放。"
                        : "尚未确认桌面辅助进程停止，禁止继续输入或确认控制权交还。"
                };
            }
        }
        finally { serial.Release(); }
    }

    static async Task<string> ReadLine(StreamReader reader, CancellationToken ct)
    {
        var text = new StringBuilder(); var buffer = new char[1];
        while (text.Length <= 2 * 1024 * 1024)
        {
            var n = await reader.ReadAsync(buffer.AsMemory(), ct);
            if (n == 0) throw new EndOfStreamException("DESKTOP_WORKER_EXITED");
            if (buffer[0] == '\n') return text.ToString();
            text.Append(buffer[0]);
        }
        throw new IOException("DESKTOP_WORKER_REPLY_TOO_LARGE");
    }

    async Task<bool> StopWorker()
    {
        if (worker == null) return true;
        bool stopped;
        try { stopped = await worker.Stop(); } catch { stopped = false; }
        // Retain an unconfirmed process/Job so a later control request must
        // retry stopping it rather than silently issuing a second worker.
        if (stopped) { worker.Dispose(); worker = null; needsStop = false; }
        return stopped;
    }
    internal async Task Drain()
    {
        await serial.WaitAsync();
        try { if (!await StopWorker()) throw new InvalidOperationException("DESKTOP_HELPER_STOP_UNCONFIRMED"); }
        finally { serial.Release(); }
    }
    public void Dispose()
    {
        serial.Wait();
        try { disposed = true; StopWorker().GetAwaiter().GetResult(); worker?.Dispose(); worker = null; }
        finally { serial.Release(); }
    }
}

internal sealed class NativeDesktopWorker : IDesktopWorker
{
    readonly Process process;
    readonly DiagnosticJob job;
    readonly Task errors;
    public StreamWriter Input => process.StandardInput;
    public StreamReader Output => process.StandardOutput;
    public bool HasExited => process.HasExited;
    internal NativeDesktopWorker()
    {
        job = new DiagnosticJob();
        var info = new ProcessStartInfo(Environment.ProcessPath!) {
            UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
            StandardInputEncoding = new UTF8Encoding(false), StandardOutputEncoding = new UTF8Encoding(false), StandardErrorEncoding = new UTF8Encoding(false)
        };
        info.ArgumentList.Add("--desktop-worker");
        try
        {
            process = Process.Start(info) ?? throw new IOException("DESKTOP_WORKER_START_FAILED");
            // It waits for its first IPC line before touching the desktop.
            try { job.Assign(process); }
            catch { try { process.Kill(true); } catch { } process.Dispose(); throw; }
            errors = DrainErrors(process.StandardError);
        }
        catch { job.Dispose(); throw; }
    }
    static async Task DrainErrors(StreamReader reader)
    {
        var buffer = new char[4096];
        try { while (await reader.ReadAsync(buffer) > 0) { } }
        catch (Exception e) when (e is IOException or ObjectDisposedException) { }
    }
    public async Task<bool> Stop()
    {
        var empty = await job.Stop();
        if (!empty) return false;
        try { await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(1)); return process.HasExited; }
        catch (TimeoutException) { return false; }
    }
    public void Dispose() { job.Dispose(); process.Dispose(); }
}
