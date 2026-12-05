using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace Gatyusha.Windows;

// A diagnostic has its own nested Job. Terminating it cannot terminate the
// application Job, and closing the connector cannot leave its probes running.
internal sealed class DiagnosticJob : IDisposable
{
    readonly SafeFileHandle handle;
    [StructLayout(LayoutKind.Sequential)] struct Limits
    {
        public long ProcessTime, JobTime;
        public uint Flags;
        public nuint MinimumWorkingSet, MaximumWorkingSet;
        public uint ActiveProcessLimit;
        public nuint Affinity;
        public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)] struct IoCounters { public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes; }
    [StructLayout(LayoutKind.Sequential)] struct ExtendedLimits
    {
        public Limits Basic;
        public IoCounters Io;
        public nuint ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    [DllImport("kernel32.dll", SetLastError=true)] static extern SafeFileHandle CreateJobObject(nint attributes, string? name);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(SafeFileHandle job, int info, ref ExtendedLimits limits, uint length);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(SafeFileHandle job, nint process);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateJobObject(SafeFileHandle job, uint code);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool QueryInformationJobObject(SafeFileHandle job, int info, nint buffer, uint length, out uint returned);
    internal DiagnosticJob()
    {
        handle=CreateJobObject(0,null);
        if(handle.IsInvalid)throw new Win32Exception(Marshal.GetLastWin32Error(),"DIAGNOSTIC_JOB_CREATE_FAILED");
        var limits=new ExtendedLimits { Basic=new Limits { Flags=0x2000 } }; // KILL_ON_JOB_CLOSE, no breakaway
        if(!SetInformationJobObject(handle,9,ref limits,(uint)Marshal.SizeOf<ExtendedLimits>()))
        { var error=Marshal.GetLastWin32Error();handle.Dispose();throw new Win32Exception(error,"DIAGNOSTIC_JOB_LIMIT_FAILED"); }
    }
    internal void Assign(Process process)
    {
        if(!AssignProcessToJobObject(handle,process.Handle))throw new Win32Exception(Marshal.GetLastWin32Error(),"DIAGNOSTIC_JOB_ASSIGN_FAILED");
    }
    internal int ActiveProcesses()
    {
        var buffer=Marshal.AllocHGlobal(48);
        try {
            if(!QueryInformationJobObject(handle,1,buffer,48,out _))throw new Win32Exception(Marshal.GetLastWin32Error(),"DIAGNOSTIC_JOB_QUERY_FAILED");
            return Marshal.ReadInt32(buffer,40);
        } finally { Marshal.FreeHGlobal(buffer); }
    }
    internal async Task<bool> Stop()
    {
        if(ActiveProcesses()==0)return true;
        if(!TerminateJobObject(handle,1))return false;
        for(var i=0;i<100;i++) { if(ActiveProcesses()==0)return true;await Task.Delay(50); }
        return ActiveProcesses()==0;
    }
    public void Dispose()=>handle.Dispose();
}
