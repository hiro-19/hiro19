using System.Net.Http;
using System.Text.Json.Nodes;
using System.Text.Json;
using Microsoft.Win32;
namespace Gatyusha.Windows;

internal static class Program
{
    [STAThread]
    static int Main(string[] args)
    {
        try
        {
            Native.SetProcessDpiAwarenessContext(-4); var root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Gatyusha", "WindowsConnector"); var file = Path.Combine(root, "connection.dat"); string Flag(string key, string value = "") { var i = Array.IndexOf(args, "--" + key); return i >= 0 && i + 1 < args.Length ? args[i + 1] : value; }
            if(args.FirstOrDefault()=="--desktop-worker") { var code=1;var thread=new Thread(()=>code=DesktopWorkerHost.Run());thread.SetApartmentState(ApartmentState.MTA);thread.Start();thread.Join();return code; }
            file = Flag("state", file);
            if (args.FirstOrDefault() == "repair") return ConnectorRepair.Run(file, args.Contains("--check"), args.Contains("--no-start"));
            if (ConnectorRepair.IsRunning()) { if (args.Contains("--follow-session")) return 0; throw new InvalidOperationException("正在清除旧连接器，请稍后再启动。"); }
            if (args.FirstOrDefault() == "doctor") { Console.WriteLine(Agent.Descriptor().ToJsonString(new JsonSerializerOptions { WriteIndented = true })); return 0; }
            if (args.FirstOrDefault() == "enroll") { var address = Flag("url"); if (!Uri.TryCreate(address, UriKind.Absolute, out var uri) || !new[] { "http", "https" }.Contains(uri.Scheme)) throw new InvalidOperationException("请输入有效平台地址"); var code = Flag("code"); if (code.Length == 0) throw new InvalidOperationException("请提供一次性绑定码 --code"); using var client = new HttpClient(); var response = client.PostAsync(new Uri(uri, "/api/windows/connectors/claim"), new StringContent(new JsonObject { ["code"] = code, ["name"] = Flag("name", Environment.MachineName) }.ToJsonString(), System.Text.Encoding.UTF8, "application/json")).GetAwaiter().GetResult(); var config = JsonNode.Parse(response.Content.ReadAsStringAsync().GetAwaiter().GetResult())!.AsObject(); if (!response.IsSuccessStatusCode) throw new InvalidOperationException(config.ToJsonString()); config["url"] = uri.GetLeftPart(UriPartial.Authority); State.SaveConfig(file, config).GetAwaiter().GetResult(); if (!args.Contains("--no-startup")) { using var startup = Registry.CurrentUser.CreateSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run"); startup.SetValue("GatyushaWindowsConnector", "\"" + Environment.ProcessPath + "\" run --state \"" + Path.GetFullPath(file) + "\""); } Console.WriteLine("绑定完成，节点：" + State.String(config, "node_id") + "。运行 run 开始连接。"); return 0; }
            if (!File.Exists(file)) throw new InvalidOperationException("尚未绑定，请先运行 enroll --url 平台地址 --code 绑定码"); var configLoaded = State.Config(file); if(ConnectorLifetime.IsBlocked(file,configLoaded)){Console.WriteLine("设备已解绑，请使用新绑定码重新绑定。");return 0;} using var mutex = new Mutex(false, @"Global\GatyushaWindowsConnector-" + Native.Fingerprint()); bool owned; try { owned=mutex.WaitOne(0); } catch(AbandonedMutexException) { owned=true; } if (!owned) {
                if (!args.Contains("--follow-session") || !SessionRecovery.RequestMove().GetAwaiter().GetResult()) {
                    if(args.Contains("--follow-session"))return 0;
                    if (MessageBox.Show("当前连接器已在运行。是否清除当前账号的旧实例，并启动此版本？\n\n桌面自动化和预览会暂时中断。软件、绑定配置及任务文件保留，旧恢复启动项会先备份后更新。", "连接器已在运行", MessageBoxButtons.YesNo, MessageBoxIcon.Question, MessageBoxDefaultButton.Button2) != DialogResult.Yes) return 2;
                    mutex.Dispose();
                    return ConnectorRepair.Run(file, confirmed: true);
                }
                try { owned=mutex.WaitOne(TimeSpan.FromSeconds(15)); } catch(AbandonedMutexException){owned=true;}
                if(!owned)throw new InvalidOperationException("SESSION_HANDOFF_PENDING: 等待原连接器保存任务现场");
            }
            var recoveryWarning=SessionRecovery.Install(file);if(recoveryWarning!=null)Console.Error.WriteLine(recoveryWarning); using var agent = new Agent(configLoaded, new State(Path.Combine(Path.GetDirectoryName(Path.GetFullPath(file))!, "runtime")),file); using var stop = new CancellationTokenSource(); Console.CancelKeyPress += (_, e) => { e.Cancel = true; stop.Cancel(); }; var work = Task.Run(() => agent.Run(stop.Token));
            ApplicationConfiguration.Initialize(); using var tray = new NotifyIcon { Icon = System.Drawing.SystemIcons.Application, Visible = true, Text = "Gatyusha Windows 连接器" }; var menu = new ContextMenuStrip(); var status = new ToolStripMenuItem("连接中") { Enabled = false }; menu.Items.Add(status); menu.Items.Add("申请人工接管", null, async (_, _) => await agent.Takeover()); menu.Items.Add("退出连接器（保留任务现场）", null, (_, _) => { stop.Cancel(); Application.ExitThread(); }); tray.ContextMenuStrip = menu; using var timer = new System.Windows.Forms.Timer { Interval = 1000 }; timer.Tick += (_, _) => { if(agent.BindingRevoked){tray.Visible=false;stop.Cancel();Application.ExitThread();return;} status.Text = agent.Status; tray.Text = agent.Status.Length > 60 ? agent.Status[..60] : agent.Status; }; timer.Start(); var sessionListener=Task.Run(()=>SessionRecovery.Listen(()=>{stop.Cancel();try{Application.Exit();}catch{}},stop.Token)); Application.Run(); stop.Cancel(); try { work.GetAwaiter().GetResult(); } catch (OperationCanceledException) { }
            try { sessionListener.GetAwaiter().GetResult(); } catch(OperationCanceledException){}
            mutex.ReleaseMutex();
            return 0;
        }
        catch (Exception ex) { Console.Error.WriteLine(ex.Message); return 1; }
    }
}
