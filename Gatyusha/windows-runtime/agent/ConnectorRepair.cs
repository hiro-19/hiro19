using System.ComponentModel;
using System.Diagnostics;
using System.Reflection;
using System.Security.Principal;
using System.Text;
using System.Text.Json.Nodes;

namespace Gatyusha.Windows;

internal static class ConnectorRepair
{
    internal static string LockName => @"Global\GatyushaWindowsRepair-" + Native.Fingerprint();
    internal static bool IsConnectorFile(string? path)
    {
        try { return path != null && Path.GetFileName(path).Equals("Gatyusha.Windows.exe", StringComparison.OrdinalIgnoreCase)
            && FileVersionInfo.GetVersionInfo(path).ProductName == "Gatyusha.Windows"; }
        catch { return false; }
    }
    internal static bool IsRunning()
    {
        using var gate = new Mutex(false, LockName);
        try { if (!gate.WaitOne(0)) return true; }
        catch (AbandonedMutexException) { }
        gate.ReleaseMutex(); return false;
    }
    internal static int Run(string stateFile, bool checkOnly = false, bool noStart = false, bool confirmed = false)
    {
        if (!checkOnly && !confirmed && MessageBox.Show(
            "清除当前 Windows 账号正在运行的连接器，并改用当前版本？\n\n桌面自动化和预览会暂时中断。已安装软件、绑定配置和任务文件保留。旧恢复启动项会先备份，再更新为当前版本。需要时会请求 Windows 管理员授权。",
            "清除旧实例", MessageBoxButtons.YesNo, MessageBoxIcon.Question, MessageBoxDefaultButton.Button2) != DialogResult.Yes) return 2;
        var root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Gatyusha", "WindowsConnector", "maintenance");
        var reportDir = Path.Combine(root, "repair-" + DateTime.UtcNow.ToString("yyyyMMdd-HHmmss") + "-" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(reportDir);
        var script = Path.Combine(reportDir, "repair.ps1");
        using (var source = Assembly.GetExecutingAssembly().GetManifestResourceStream("Gatyusha.Windows.ConnectorRepair.ps1")
            ?? throw new InvalidOperationException("清理组件缺失，请重新下载完整连接器"))
        using (var target = File.Create(script)) source.CopyTo(target);
        var identity = WindowsIdentity.GetCurrent();
        var admin = new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator);
        var start = new ProcessStartInfo(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), @"WindowsPowerShell\v1.0\powershell.exe"))
        { UseShellExecute = true, WindowStyle = ProcessWindowStyle.Hidden };
        if (!checkOnly && !admin) start.Verb = "runas";
        foreach (var arg in new[] { "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script,
            "-ConnectorExe", Environment.ProcessPath!, "-StateFile", Path.GetFullPath(stateFile), "-OwnerSid", identity.User!.Value,
            "-RepairPid", Environment.ProcessId.ToString(), "-ReportDirectory", reportDir, "-LockName", LockName,
            "-RecoveryTaskName", "GatyushaWindowsConnector-" + Native.Fingerprint()[..16] }) start.ArgumentList.Add(arg);
        if (checkOnly) start.ArgumentList.Add("-CheckOnly");
        if (noStart) start.ArgumentList.Add("-NoStart");
        try
        {
            using var process = Process.Start(start) ?? throw new InvalidOperationException("无法启动连接器清理");
            process.WaitForExit();
            var report = Path.Combine(reportDir, "result.json");
            if (!File.Exists(report)) throw new InvalidOperationException("清理未完成，诊断目录：" + reportDir);
            var result = JsonNode.Parse(File.ReadAllText(report, Encoding.UTF8))!;
            if (result["ok"]?.GetValue<bool>() != true) throw new InvalidOperationException(result["error"] + "\n诊断记录：" + report);
            if (checkOnly) Console.WriteLine(result.ToJsonString(new() { WriteIndented = true }));
            else Console.WriteLine((noStart ? "旧实例已清除。" : result["started_pid"] != null ? "旧实例已清除，当前版本已启动。" : "旧实例已清除，请先使用平台绑定命令完成绑定。") + "\n诊断及启动项备份：" + reportDir);
            return 0;
        }
        catch (Win32Exception e) when (e.NativeErrorCode == 1223) { Console.Error.WriteLine("已取消 Windows 管理员授权，未清理旧实例。"); return 2; }
    }
}
