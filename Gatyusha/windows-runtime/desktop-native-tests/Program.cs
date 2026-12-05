// The controlled provider follows Microsoft's server-side UIA provider contract:
// https://learn.microsoft.com/dotnet/framework/ui-automation/server-side-ui-automation-provider-implementation
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text.Json.Nodes;
using System.Windows.Automation;
using System.Windows.Automation.Provider;
using Gatyusha.Windows;

internal static class Program
{
    [MTAThread]
    static int Main(string[] args)
    {
        Native.SetProcessDpiAwarenessContext(-4);
        if (args.FirstOrDefault() == "--desktop-worker") return DesktopWorkerHost.Run();
        if (args.FirstOrDefault() == "--provider")
        {
            var thread = new Thread(() => { ApplicationConfiguration.Initialize(); Application.Run(new FaultWindow(args[1])); });
            thread.SetApartmentState(ApartmentState.STA); thread.Start(); thread.Join(); return 0;
        }
        if (args.FirstOrDefault() is "--legacy-observe" or "--legacy-action")
        {
            var env = JsonNode.Parse(File.ReadAllText(Path.Combine(args[1], "environment.json")))!.AsObject();
            var desktop = new Desktop(); using var cancel = new CancellationTokenSource();
            if (args[0] == "--legacy-observe") { cancel.CancelAfter(1000); desktop.Observe(env, cancel.Token); }
            else
            {
                var snap = desktop.Observe(env, CancellationToken.None);
                File.WriteAllText(Path.Combine(args[1], "legacy-ready"), "ready");
                while (!File.Exists(Path.Combine(args[1], "legacy-go"))) Thread.Sleep(20);
                cancel.CancelAfter(1000);
                desktop.Action(env, Action(snap, "click"), false, cancel.Token).GetAwaiter().GetResult();
            }
            return 0;
        }
        try { Run(args.FirstOrDefault()).GetAwaiter().GetResult(); return 0; }
        catch (Exception e) { Console.Error.WriteLine(e); return 1; }
    }
    static JsonObject Action(JsonObject snap, string action) => new() { ["action"] = action, ["snapshot_id"] = snap["local_id"]!.ToString(), ["ref"] = snap["nodes"]![0]!["ref"]!.ToString() };
    static async Task Wait(string file, int timeout = 10000)
    {
        var watch = Stopwatch.StartNew(); while (!File.Exists(file)) { if (watch.ElapsedMilliseconds > timeout) throw new Exception("fixture did not reach " + Path.GetFileName(file)); await Task.Delay(25); }
    }
    static Process Start(params string[] args)
    {
        var info = new ProcessStartInfo(Environment.ProcessPath!) { UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true };
        foreach (var arg in args) info.ArgumentList.Add(arg); return Process.Start(info)!;
    }
    static async Task Stop(Process process) { if (!process.HasExited) process.Kill(true); await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5)); }
    static async Task Run(string? output)
    {
        var root = Path.Combine(Path.GetTempPath(), "gatyusha-uia-fault-" + Guid.NewGuid()); Directory.CreateDirectory(root);
        using var provider = Start("--provider", root); var checks = new List<string>(); var timings = new JsonObject();
        void Check(bool ok, string text) { if (!ok) throw new Exception(text); checks.Add(text); }
        string entered = Path.Combine(root, "entered"), block = Path.Combine(root, "block");
        void Arm(string kind) { File.Delete(entered); File.WriteAllText(block, kind); }
        async Task Release() { File.Delete(block); await Task.Delay(300); }
        try
        {
            await Wait(Path.Combine(root, "ready")); provider.Refresh();
            var hwnd = (nint)long.Parse(File.ReadAllText(Path.Combine(root, "ready")));
            Focus(hwnd); await Task.Delay(200);
            var env = new JsonObject { ["root"] = root, ["processes"] = new JsonArray(new JsonObject { ["pid"] = provider.Id, ["started"] = provider.StartTime.ToUniversalTime().Ticks.ToString() }) };
            File.WriteAllText(Path.Combine(root, "environment.json"), env.ToJsonString());
            // The direct probe calls the same unchanged Desktop implementation
            // used by 1.4.5, without the new process boundary.
            Arm("read"); using (var old = Start("--legacy-observe", root))
            {
                try { await Wait(entered); } catch { throw new Exception("read probe did not enter provider; foreground=" + Native.GetForegroundWindow() + ", expected=" + hwnd + ", exited=" + old.HasExited + (old.HasExited ? ", stderr=" + await old.StandardError.ReadToEndAsync() + ", stdout=" + await old.StandardOutput.ReadToEndAsync() : "") + ", provider=" + (File.Exists(Path.Combine(root,"provider-log")) ? File.ReadAllText(Path.Combine(root,"provider-log")) : "none")); } await Task.Delay(1500);
                Check(!old.HasExited, "legacy UIA read remains blocked after its cancellation token expires"); await Stop(old);
            }
            await Release(); Focus(hwnd);
            using (var old = Start("--legacy-action", root))
            {
                await Wait(Path.Combine(root, "legacy-ready")); Arm("action"); File.WriteAllText(Path.Combine(root, "legacy-go"), "go");
                await Wait(entered); await Task.Delay(1500);
                Check(!old.HasExited, "legacy UIA Invoke remains blocked after its cancellation token expires"); await Stop(old);
            }
            await Release(); Focus(hwnd);
            using var client = new DesktopWorkerProcess(timeout: TimeSpan.FromSeconds(2));
            Arm("read"); var timer = Stopwatch.StartNew(); var read = await client.Execute("observe", env, new(), false, CancellationToken.None);
            timings["read_ms"] = timer.ElapsedMilliseconds;
            Check(File.Exists(entered), "real UIA provider received the blocked read");
            Check(read["reason"]?.ToString() == "READ_TIMEOUT" && State.Bool(read, "helper_stopped"), "blocked read returns timeout after confirmed helper termination");
            Check(timer.Elapsed < TimeSpan.FromSeconds(8), "blocked read is bounded");
            await Release(); Focus(hwnd);
            var observed = await client.Execute("observe", env, new(), false, CancellationToken.None); Check(State.Bool(observed, "ok"), "observation recovers on a fresh helper");
            var snap = observed["snapshot"]!.AsObject(); var action = Action(snap, "click");
            var before = File.ReadAllLines(Path.Combine(root, "clicks")).Length;
            Arm("action"); timer.Restart(); var clicked = await client.Execute("action", env, action, false, CancellationToken.None); timings["action_ms"] = timer.ElapsedMilliseconds;
            Check(File.Exists(entered), "real UIA provider received the blocked Invoke");
            Check(clicked["reason"]?.ToString() == "UNKNOWN_OUTCOME" && State.Bool(clicked, "helper_stopped"), "timed-out Invoke stays uncertain after helper termination");
            Check(timer.Elapsed < TimeSpan.FromSeconds(8), "blocked Invoke is bounded");
            Check(File.ReadAllLines(Path.Combine(root, "clicks")).Length == before + 1, "uncertain Invoke is issued only once");
            await Release(); Focus(hwnd);
            var stale = await client.Execute("action", env, action, false, CancellationToken.None); Check(stale["reason"]?.ToString() == "STALE_SNAPSHOT", "terminated helper snapshots cannot be reused");
            observed = await client.Execute("observe", env, new(), false, CancellationToken.None); snap = observed["snapshot"]!.AsObject();
            var text = Action(snap, "text"); text["text"] = "阻塞恢复后中文输入";
            var typed = await client.Execute("action", env, text, false, CancellationToken.None);
            Check(State.Bool(typed, "ok") && File.ReadAllText(Path.Combine(root, "value")) == "阻塞恢复后中文输入", "real UIA Value input succeeds after recovery");
            observed = await client.Execute("observe", env, new(), false, CancellationToken.None);
            var normal = await client.Execute("action", env, Action(observed["snapshot"]!.AsObject(), "click"), false, CancellationToken.None);
            Check(State.Bool(normal, "ok") && File.ReadAllLines(Path.Combine(root, "clicks")).Length == before + 2, "fresh UIA Invoke succeeds without replaying the timed-out click");
            await client.Drain(); Check(!provider.HasExited, "helper termination preserves the target application");
            var result = new JsonObject { ["ok"] = true, ["checks"] = new JsonArray(checks.Select(s => JsonValue.Create(s)).ToArray()), ["timings"] = timings, ["root"] = root };
            if (!string.IsNullOrEmpty(output)) File.WriteAllText(output, result.ToJsonString()); Console.WriteLine(result.ToJsonString());
        }
        catch (Exception e) { if (!string.IsNullOrEmpty(output)) File.WriteAllText(output, new JsonObject { ["ok"]=false,["error"]=e.ToString(),["checks"]=new JsonArray(checks.Select(s=>JsonValue.Create(s)).ToArray()),["root"]=root }.ToJsonString()); throw; }
        finally { File.Delete(block); await Stop(provider); Directory.Delete(root, true); }
    }
    [DllImport("kernel32.dll", EntryPoint="GetCurrentThreadId")] static extern uint CurrentThread();
    [DllImport("user32.dll")] static extern bool AttachThreadInput(uint from, uint to, bool attach);
    static void Focus(nint hwnd)
    {
        var other=Native.GetWindowThreadProcessId(Native.GetForegroundWindow(),out _); var here=CurrentThread();
        if(other!=here) AttachThreadInput(here,other,true);
        try {
            Native.SetForegroundWindow(hwnd);
            if(Native.GetForegroundWindow()!=hwnd) {
                Native.GetWindowRect(hwnd,out var rect);
                Native.SetCursorPos(rect.Left+60,rect.Top+60); Native.Mouse(2); Native.Mouse(4);
                Thread.Sleep(150); Native.SetForegroundWindow(hwnd);
            }
            if(Native.GetForegroundWindow()!=hwnd) throw new Exception("fixture cannot acquire foreground: "+System.Text.Json.JsonSerializer.Serialize(Desktop.Descriptor()));
        } finally { if(other!=here) AttachThreadInput(here,other,false); }
    }
}

public sealed class FaultWindow : Form
{
    readonly FaultProvider provider;
    internal FaultWindow(string root)
    {
        Text = "Gatyusha controlled UIA blocking fixture"; Width = 500; Height = 200; TopMost = true;
        provider = new FaultProvider(this, root);
        Shown += (_, _) => { Activate(); File.WriteAllText(Path.Combine(root, "ready"), Handle.ToInt64().ToString()); };
    }
    protected override void WndProc(ref Message message)
    {
        if (message.Msg == 0x3d && message.LParam.ToInt64() == AutomationInteropProvider.RootObjectId)
        { message.Result = AutomationInteropProvider.ReturnRawElementProvider(Handle, message.WParam, message.LParam, provider); return; }
        base.WndProc(ref message);
    }
}

[ComVisible(true)]
public sealed class FaultProvider(FaultWindow window, string root) : IRawElementProviderSimple, IInvokeProvider, IValueProvider
{
    public ProviderOptions ProviderOptions => ProviderOptions.ServerSideProvider | ProviderOptions.UseComThreading;
    public IRawElementProviderSimple HostRawElementProvider => AutomationInteropProvider.HostProviderFromHandle(window.Handle);
    public object? GetPatternProvider(int patternId) => patternId == InvokePattern.Pattern.Id || patternId == ValuePattern.Pattern.Id ? this : null;
    public object? GetPropertyValue(int id)
    {
        File.AppendAllText(Path.Combine(root,"provider-log"),id+"\n");
        if (id == AutomationElement.NameProperty.Id) { Hang("read"); return "controlled fixture"; }
        if (id == AutomationElement.ControlTypeProperty.Id) return ControlType.Button.Id;
        if (id == AutomationElement.IsEnabledProperty.Id || id == AutomationElement.IsControlElementProperty.Id || id == AutomationElement.IsContentElementProperty.Id) return true;
        return null;
    }
    void Hang(string kind)
    {
        var block = Path.Combine(root, "block");
        if (!File.Exists(block) || File.ReadAllText(block) != kind) return;
        File.WriteAllText(Path.Combine(root, "entered"), kind);
        while (File.Exists(block)) Thread.Sleep(25);
    }
    public void Invoke() { File.AppendAllText(Path.Combine(root, "clicks"), "click\n"); Hang("action"); }
    public bool IsReadOnly => false;
    public string Value => File.Exists(Path.Combine(root, "value")) ? File.ReadAllText(Path.Combine(root, "value")) : "";
    public void SetValue(string value) => File.WriteAllText(Path.Combine(root, "value"), value);
}
