using System.Diagnostics;
using System.Text;
using System.Text.Json.Nodes;

namespace Gatyusha.Windows;

internal static class DiagnosticProcess
{
    internal static async Task<JsonObject> Run(string command,string cwd,CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        using var job=new DiagnosticJob();
        // The command is sent only after both Jobs own the interpreter. This
        // prevents a fast script from creating children before Job assignment.
        const string gate="$ProgressPreference='SilentlyContinue';[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);$OutputEncoding=[Console]::OutputEncoding;& ([scriptblock]::Create([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String([Console]::ReadLine()))))";
        var start=new ProcessStartInfo("powershell.exe") { UseShellExecute=false,CreateNoWindow=true,RedirectStandardInput=true,RedirectStandardOutput=true,RedirectStandardError=true,WorkingDirectory=cwd,StandardOutputEncoding=new UTF8Encoding(false),StandardErrorEncoding=new UTF8Encoding(false) };
        foreach(var arg in new[]{"-NoLogo","-NoProfile","-NonInteractive","-EncodedCommand",Convert.ToBase64String(Encoding.Unicode.GetBytes(gate))})start.ArgumentList.Add(arg);
        using var process=Process.Start(start)??throw new InvalidOperationException("DIAGNOSTIC_PROCESS_START_FAILED");
        try { OwnedJob.Assign(process,cwd);job.Assign(process); }
        catch { try{process.Kill(true);}catch{}throw; }
        using var reads=new CancellationTokenSource();
        var stdout=ReadTail(process.StandardOutput,64000,reads.Token);
        var stderr=ReadTail(process.StandardError,16000,reads.Token);
        bool cancelled=false,background=false,stopped=false;int? exitCode=null;
        try {
            await process.StandardInput.WriteLineAsync(Convert.ToBase64String(Encoding.Unicode.GetBytes(command)).AsMemory(),ct);
            process.StandardInput.Close();
            await process.WaitForExitAsync(ct);exitCode=process.ExitCode;
            background=job.ActiveProcesses()>0;
        } catch(OperationCanceledException) { cancelled=true; }
        finally {
            // A fresh bounded cancellation budget, independent of the expired
            // operation token. Empty Job is the proof that execution stopped.
            try { stopped=await job.Stop(); } catch { stopped=false; }
            reads.CancelAfter(1000);
        }
        var output=await stdout;var errors=await stderr;
        return new JsonObject {
            ["ok"]=!cancelled&&!background&&stopped&&exitCode==0,
            ["exit_code"]=exitCode,["stdout"]=output,["stderr"]=errors,
            ["execution_stopped"]=stopped,["timed_out_or_cancelled"]=cancelled,
            ["background_processes_stopped"]=background,
            ["reason"]=cancelled||!stopped?"UNKNOWN_OUTCOME":background?"BACKGROUND_PROCESS_STOPPED":exitCode==0?null:"ACTION_FAILED",
            ["detail"]=cancelled?"诊断已到期或被取消；执行结果需核对，execution_stopped表示进程树已确认停止，禁止自动重放。":background?"同步诊断不支持后台常驻；已停止该诊断的后台子进程。应用启动请用windows_process。":null
        };
    }
    static async Task<string> ReadTail(StreamReader reader,int max,CancellationToken ct)
    {
        var tail=new StringBuilder();var buffer=new char[4096];
        try { for(;;){var n=await reader.ReadAsync(buffer.AsMemory(),ct);if(n==0)break;tail.Append(buffer,0,n);if(tail.Length>max)tail.Remove(0,tail.Length-max);} }
        catch(OperationCanceledException) when(ct.IsCancellationRequested) { }
        return tail.ToString();
    }
}
