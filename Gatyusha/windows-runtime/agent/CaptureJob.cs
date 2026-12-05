using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace Gatyusha.Windows;

// Only the disposable video encoder belongs to this job. Task applications use OwnedJob.
internal sealed class CaptureJob : IDisposable
{
    [StructLayout(LayoutKind.Sequential)] struct BasicLimits
    {
        public long ProcessTime, JobTime;
        public uint Flags;
        public nuint MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcesses;
        public nuint Affinity;
        public uint Priority, Scheduling;
    }
    [StructLayout(LayoutKind.Sequential)] struct Counters { public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes; }
    [StructLayout(LayoutKind.Sequential)] struct Limits
    {
        public BasicLimits Basic;
        public Counters Io;
        public nuint ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern SafeFileHandle CreateJobObject(nint attributes, string? name);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(SafeFileHandle job, int kind, ref Limits limits, uint size);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(SafeFileHandle job, nint process);
    readonly SafeFileHandle handle;
    internal CaptureJob(Process process)
    {
        handle=CreateJobObject(0,null);
        var limits=new Limits { Basic=new BasicLimits { Flags=0x2000 } };
        if(handle.IsInvalid || !SetInformationJobObject(handle,9,ref limits,(uint)Marshal.SizeOf<Limits>()) || !AssignProcessToJobObject(handle,process.Handle))
        {
            var error=Marshal.GetLastWin32Error(); handle.Dispose();
            try { process.Kill(true); } catch { }
            throw new Win32Exception(error,"CAPTURE_JOB_FAILED");
        }
    }
    public void Dispose()=>handle.Dispose();
}
