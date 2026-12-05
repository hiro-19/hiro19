using System.Diagnostics;
using System.IO.Pipes;
using System.Security.Principal;
using System.Text.Json.Nodes;

namespace Gatyusha.Windows;

// One owner of the shared ledger. A same-user active RDP session can ask an
// obsolete disconnected instance to exit; task Jobs and applications survive.
internal static class SessionRecovery
{
    static string PipeName => "GatyushaWindowsSession-"+Native.Fingerprint();
    internal static string? Install(string configFile)
    {
        try
        {
            dynamic scheduler=Activator.CreateInstance(Type.GetTypeFromProgID("Schedule.Service")!)!; scheduler.Connect();
            dynamic task=scheduler.NewTask(0);
            var sid=WindowsIdentity.GetCurrent().User!.Value;
            task.RegistrationInfo.Description="Restore the Gatyusha connector in this user's active desktop after logon, RDP reconnect or unlock.";
            task.Principal.UserId=sid;task.Principal.LogonType=3;task.Principal.RunLevel=0;
            task.Settings.RestartInterval="PT1M";task.Settings.RestartCount=6;task.Settings.MultipleInstances=0;task.Settings.ExecutionTimeLimit="PT0S";task.Settings.DisallowStartIfOnBatteries=false;task.Settings.StopIfGoingOnBatteries=false;
            dynamic login=task.Triggers.Create(9);login.UserId=sid;
            foreach(var change in new[]{1,3,8}){dynamic trigger=task.Triggers.Create(11);trigger.UserId=sid;trigger.StateChange=change;trigger.Delay="PT2S";}
            dynamic action=task.Actions.Create(0);action.Path=Environment.ProcessPath!;action.WorkingDirectory=AppContext.BaseDirectory;
            action.Arguments="run --follow-session --state \""+Path.GetFullPath(configFile)+"\"";
            scheduler.GetFolder("\\").RegisterTaskDefinition("GatyushaWindowsConnector-"+Native.Fingerprint()[..16],task,6,null,null,3,null);
            return null;
        }
        catch(Exception ex){return "SESSION_RECOVERY_SETUP_FAILED: "+ex.Message;}
    }
    internal static async Task<bool> RequestMove()
    {
        try
        {
            using var client=new NamedPipeClientStream(".",PipeName,PipeDirection.InOut,PipeOptions.Asynchronous|PipeOptions.CurrentUserOnly);
            await client.ConnectAsync(2000);
            using var reader=new StreamReader(client,leaveOpen:true);using var writer=new StreamWriter(client,leaveOpen:true){AutoFlush=true};
            await writer.WriteLineAsync(new JsonObject{["pid"]=Environment.ProcessId}.ToJsonString());
            return await reader.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(3))=="moving";
        }catch{return false;}
    }
    internal static async Task Listen(Action stop,CancellationToken ct)
    {
        while(!ct.IsCancellationRequested)
        {
            try
            {
                using var pipe=new NamedPipeServerStream(PipeName,PipeDirection.InOut,1,PipeTransmissionMode.Byte,PipeOptions.Asynchronous|PipeOptions.CurrentUserOnly);
                await pipe.WaitForConnectionAsync(ct);using var reader=new StreamReader(pipe,leaveOpen:true);using var writer=new StreamWriter(pipe,leaveOpen:true){AutoFlush=true};
                var raw=await reader.ReadLineAsync(ct).AsTask().WaitAsync(TimeSpan.FromSeconds(2),ct);
                var pid=JsonNode.Parse(raw??"{}")?["pid"]?.GetValue<int>()??0;
                using var request=Process.GetProcessById(pid);var session=request.SessionId;
                if(JsonNode.Parse(raw??"{}")?["action"]?.ToString()=="repair" && JsonNode.Parse(raw??"{}")?["target_pid"]?.GetValue<int>()==Environment.ProcessId
                    && ConnectorRepair.IsConnectorFile(request.MainModule?.FileName))
                {await writer.WriteLineAsync("stopping");stop();return;}
                if(session!=Process.GetCurrentProcess().SessionId&&Native.IsSessionActive(session)&&!Native.IsSessionActive(Process.GetCurrentProcess().SessionId))
                {await writer.WriteLineAsync("moving");stop();return;}
                await writer.WriteLineAsync("retained");
            }
            catch(OperationCanceledException) when(ct.IsCancellationRequested){return;}
            catch(Exception ex){Console.Error.WriteLine("Session recovery: "+ex.Message);}
        }
    }
}
