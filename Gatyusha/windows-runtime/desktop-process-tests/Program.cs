using System.Diagnostics;
using System.Text;
using System.Text.Json.Nodes;
using Gatyusha.Windows;

if (args.FirstOrDefault() == "--fixture-child")
{
    string? snapshot = null;
    while (Console.ReadLine() is string line)
    {
        var request = JsonNode.Parse(line)!.AsObject(); var payload = request["payload"]!;
        var root = request["environment"]!["root"]!.ToString(); var kind = request["kind"]!.ToString();
        JsonObject result;
        if (payload["hang"]?.GetValue<bool>() == true)
        {
            File.AppendAllText(Path.Combine(root, "effects.txt"), "issued-once\n");
            Thread.Sleep(Timeout.Infinite); throw new Exception("unreachable");
        }
        if (kind == "observe") { snapshot = Guid.NewGuid().ToString(); result = new() { ["ok"] = true, ["snapshot"] = new JsonObject { ["local_id"] = snapshot } }; }
        else result = new() { ["ok"] = payload["snapshot_id"]?.ToString() == snapshot, ["reason"] = payload["snapshot_id"]?.ToString() == snapshot ? null : "STALE_SNAPSHOT" };
        Console.WriteLine(new JsonObject { ["id"] = request["id"]?.DeepClone(), ["result"] = result }.ToJsonString());
    }
    return;
}

var dir = Path.Combine(Path.GetTempPath(), "desktop-process-" + Guid.NewGuid()); Directory.CreateDirectory(dir);
var env = new JsonObject { ["root"] = dir, ["processes"] = new JsonArray(), ["installer_pending"] = false };
var checks = 0;
void Check(bool condition, string message) { if (!condition) throw new Exception(message); checks++; }
try
{
    var started = new List<TestWorker>();
    using (var client = new DesktopWorkerProcess(() => { var w = new TestWorker(); started.Add(w); return w; }, TimeSpan.FromMilliseconds(1500)))
    {
        var observed = await client.Execute("observe", env, new(), false, CancellationToken.None); var old = observed["snapshot"]!["local_id"]!.ToString();
        Check(observed["ok"]!.GetValue<bool>(), "initial observation succeeds through actual IPC");
        var clock = Stopwatch.StartNew(); var timeout = await client.Execute("action", env, new() { ["hang"] = true }, false, CancellationToken.None);
        Check(clock.Elapsed < TimeSpan.FromSeconds(4), "an uncooperative child cannot hold the operation indefinitely");
        Check(timeout["reason"]!.ToString() == "UNKNOWN_OUTCOME" && timeout["helper_stopped"]!.GetValue<bool>(), "cancelled input stays uncertain after helper termination");
        Check(started[0].Stopped, "child exited before returning its uncertain receipt");
        Check(File.ReadAllLines(Path.Combine(dir, "effects.txt")).Length == 1, "the uncertain action is never replayed");
        var stale = await client.Execute("action", env, new() { ["snapshot_id"] = old }, false, CancellationToken.None);
        Check(stale["reason"]!.ToString() == "STALE_SNAPSHOT", "new helper cannot reuse an old UIA snapshot");
        var fresh = await client.Execute("observe", env, new(), false, CancellationToken.None);
        Check(started.Count == 2 && fresh["ok"]!.GetValue<bool>(), "next observation recovers on a fresh child");
        var action = await client.Execute("action", env, new() { ["snapshot_id"] = fresh["snapshot"]!["local_id"]!.ToString() }, false, CancellationToken.None);
        Check(action["ok"]!.GetValue<bool>(), "a fresh snapshot works after recovery");
        using var cancel = new CancellationTokenSource(100);
        var cancelled = await client.Execute("observe", env, new() { ["hang"] = true }, false, cancel.Token);
        Check(cancelled["reason"]!.ToString() == "READ_TIMEOUT" && cancelled["helper_stopped"]!.GetValue<bool>(), "read cancellation kills the helper and is not success");
        await client.Drain(); Check(started.All(w => w.Stopped), "control drain leaves no old child to issue later input");
    }
    var unconfirmed = new TestWorker { RefuseStops = 3 }; var creates = 0;
    using (var client = new DesktopWorkerProcess(() => { creates++; return unconfirmed; }, TimeSpan.FromMilliseconds(300)))
    {
        var uncertain = await client.Execute("action", env, new() { ["hang"] = true }, false, CancellationToken.None);
        Check(!uncertain["helper_stopped"]!.GetValue<bool>(), "failed stop proof is retained");
        var denied = await client.Execute("observe", env, new(), false, CancellationToken.None);
        Check(creates == 1 && denied["reason"]!.ToString() == "DESKTOP_HELPER_STOP_UNCONFIRMED", "unconfirmed old execution cannot admit a new command or worker");
        var blocked = false; try { await client.Drain(); } catch (InvalidOperationException) { blocked = true; }
        Check(blocked, "control cannot confirm while helper termination is unproven");
        await client.Drain(); Check(unconfirmed.Stopped, "later stop confirmation releases the retained worker");
    }
    Console.WriteLine("Desktop process boundary checks passed: " + checks);
}
finally { Directory.Delete(dir, true); }

sealed class TestWorker : IDesktopWorker
{
    readonly Process process;
    internal bool Stopped;
    internal int RefuseStops;
    public StreamWriter Input => process.StandardInput;
    public StreamReader Output => process.StandardOutput;
    public bool HasExited => process.HasExited;
    internal TestWorker()
    {
        var start = new ProcessStartInfo(Environment.ProcessPath!) { UseShellExecute = false, RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true, StandardInputEncoding = new UTF8Encoding(false) };
        start.ArgumentList.Add("--fixture-child"); process = Process.Start(start)!;
    }
    public async Task<bool> Stop()
    {
        if (RefuseStops-- > 0) return false;
        if (!process.HasExited) process.Kill(true);
        await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(2)); Stopped = true; return true;
    }
    public void Dispose() { if (!process.HasExited) process.Kill(true); process.Dispose(); }
}
