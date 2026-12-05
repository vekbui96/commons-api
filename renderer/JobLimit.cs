// Puts a started process into a Windows job object: a memory cap per process, at most a few processes,
// and every process in the job killed when the job handle closes (timeout, size cap, or the worker dying).
// The renderer's own helper (not the loop kit's): LowRights.cs starts OpenSCAD under the reduced token,
// this only limits it. Loaded by render-job.ps1 with Add-Type. No secrets.
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class StudioRenderJobLimit
{
    const int JobObjectExtendedLimitInformation = 9;
    const uint JOB_OBJECT_LIMIT_ACTIVE_PROCESS = 0x8;
    const uint JOB_OBJECT_LIMIT_PROCESS_MEMORY = 0x100;
    const uint JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION = 0x400;
    const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;

    [StructLayout(LayoutKind.Sequential)]
    struct BASIC_LIMIT {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct IO_COUNTERS { public ulong a, b, c, d, e, f; }
    [StructLayout(LayoutKind.Sequential)]
    struct EXTENDED_LIMIT {
        public BASIC_LIMIT Basic;
        public IO_COUNTERS Io;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr sa, string name);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int cls, ref EXTENDED_LIMIT info, int len);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr job, int cls, ref EXTENDED_LIMIT info, int len, IntPtr ret);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr h);

    // Returns the job handle. Throws (and closes the job) if the process cannot be assigned.
    public static long Attach(long processHandle, long memoryBytes, int maxProcesses) {
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateJobObject failed");
        var info = new EXTENDED_LIMIT();
        info.Basic.LimitFlags = JOB_OBJECT_LIMIT_PROCESS_MEMORY | JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION | JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
        info.Basic.ActiveProcessLimit = (uint)Math.Max(1, maxProcesses);
        info.ProcessMemoryLimit = new UIntPtr((ulong)memoryBytes);
        if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref info, Marshal.SizeOf(typeof(EXTENDED_LIMIT)))) {
            int e = Marshal.GetLastWin32Error(); CloseHandle(job); throw new Win32Exception(e, "SetInformationJobObject failed");
        }
        if (!AssignProcessToJobObject(job, new IntPtr(processHandle))) {
            int e = Marshal.GetLastWin32Error(); CloseHandle(job); throw new Win32Exception(e, "AssignProcessToJobObject failed");
        }
        return job.ToInt64();
    }

    // Peak memory of any process in the job, in bytes.
    public static long PeakMemory(long job) {
        var info = new EXTENDED_LIMIT();
        if (!QueryInformationJobObject(new IntPtr(job), JobObjectExtendedLimitInformation, ref info, Marshal.SizeOf(typeof(EXTENDED_LIMIT)), IntPtr.Zero)) return -1;
        return (long)info.PeakProcessMemoryUsed.ToUInt64();
    }

    // Closing the job kills every process still in it.
    public static void Close(long job) { if (job != 0) CloseHandle(new IntPtr(job)); }
}
