using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
namespace Gatyusha.Windows;
// A named kernel Job records descendants even when their launcher exits.
// No KILL_ON_JOB_CLOSE: connector restart must preserve the task application.
internal static class OwnedJob
{
    static readonly Dictionary<string, nint> handles = new();
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern nint CreateJobObject(nint attributes, string name);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern nint OpenJobObject(uint access, bool inherit, string name);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(nint job, nint process);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(nint job, int info, nint buffer, uint length, out uint returned);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(nint job, uint code);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool IsProcessInJob(nint process, nint job, out bool member);
    static string? Key(string cwd) { var parts = Path.GetFullPath(cwd).Split(Path.DirectorySeparatorChar); for (var i = 0; i < parts.Length - 1; i++) if (parts[i].Equals("environments", StringComparison.OrdinalIgnoreCase) && Guid.TryParse(parts[i + 1], out var id)) return @"Global\GatyushaTask-" + id; return null; }
    static nint Handle(string cwd, bool create) { var key = Key(cwd); if (key == null) return 0; lock (handles) { if (handles.TryGetValue(key, out var h)) return h; h = create ? CreateJobObject(0, key) : OpenJobObject(0x1f003f, false, key); if (h != 0) handles[key] = h; else if (create) throw new Win32Exception(Marshal.GetLastWin32Error(), "JOB_CREATE_FAILED"); return h; } }
    internal static void Assign(Process p, string cwd) { var job = Handle(cwd, true); if (job == 0) return; if (!AssignProcessToJobObject(job, p.Handle)) { try { p.Kill(true); } catch { } throw new Win32Exception(Marshal.GetLastWin32Error(), "PROCESS_OWNERSHIP_FAILED"); } }
    internal static bool Adopt(Process p,string cwd) {
        if(Contains(cwd,p.Id))return true;
        var job=Handle(cwd,true);
        // Chromium applications can already be in a non-nestable Job. Their
        // approved executable, PID, start time and hash remain the ownership proof.
        return job!=0&&AssignProcessToJobObject(job,p.Handle);
    }
    internal static bool Contains(string cwd, int pid) { var job = Handle(cwd, false); if (job == 0) return false; try { using var p = Process.GetProcessById(pid); return IsProcessInJob(p.Handle, job, out var member) && member; } catch { return false; } }
    internal static bool OwnsExecutable(string cwd,string file) {
        // Some installers put the launcher beside their versioned InstallLocation.
        // Accept only an executable already running in this task's kernel Job.
        foreach(var process in Process.GetProcesses())using(process)try{
            if(Contains(cwd,process.Id)&&string.Equals(process.MainModule?.FileName,file,StringComparison.OrdinalIgnoreCase))return true;
        }catch{}
        return false;
    }
    internal static bool HasProcesses(string cwd) {
        var job=Handle(cwd,false);if(job==0)return false;
        var buffer=Marshal.AllocHGlobal(16+8192*nint.Size);
        try{if(!QueryInformationJobObject(job,3,buffer,(uint)(16+8192*nint.Size),out _))throw new Win32Exception(Marshal.GetLastWin32Error(),"TASK_PROCESSES_QUERY_FAILED");return Marshal.ReadInt32(buffer)>0;}finally{Marshal.FreeHGlobal(buffer);}
    }
    internal static async Task Stop(string cwd, CancellationToken ct) { var job = Handle(cwd, false); if (job == 0) return; if (!TerminateJobObject(job, 1)) throw new Win32Exception(Marshal.GetLastWin32Error(), "TASK_PROCESSES_STOP_FAILED"); for (var i = 0; i < 100; i++) { ct.ThrowIfCancellationRequested(); if(!HasProcesses(cwd))return;await Task.Delay(50, ct); } throw new InvalidOperationException("TASK_PROCESSES_STILL_RUNNING"); }
}
