# Dot-source this file for read-only file sharing/Restart Manager diagnostics.
# It never calls RmShutdown, terminates processes or changes file contents.
# API: https://learn.microsoft.com/windows/win32/api/restartmanager/nf-restartmanager-rmgetlist
if (-not ('AgyQQ.CleanupLocks' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;
namespace AgyQQ {
    public sealed class LockOwner {
        public uint Pid;
        public string StartedUtc;
        public string Application;
    }
    public sealed class FileLock {
        public string Path;
        public int Error;
        public LockOwner[] Owners;
    }
    public static class CleanupLocks {
        [StructLayout(LayoutKind.Sequential)]
        private struct UniqueProcess {
            public uint Pid;
            public System.Runtime.InteropServices.ComTypes.FILETIME Started;
        }
        [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
        private struct ProcessInfo {
            public UniqueProcess Process;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst=256)] public string Application;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst=64)] public string Service;
            public uint Type;
            public uint Status;
            public uint Session;
            [MarshalAs(UnmanagedType.Bool)] public bool Restartable;
        }
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
        private static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
        [DllImport("rstrtmgr.dll", CharSet=CharSet.Unicode)]
        private static extern int RmStartSession(out uint session, int flags, StringBuilder key);
        [DllImport("rstrtmgr.dll", CharSet=CharSet.Unicode)]
        private static extern int RmRegisterResources(uint session, uint count, string[] files, uint applications, IntPtr processes, uint services, IntPtr serviceNames);
        [DllImport("rstrtmgr.dll")]
        private static extern int RmGetList(uint session, out uint needed, ref uint count, [In,Out] ProcessInfo[] info, out uint reasons);
        [DllImport("rstrtmgr.dll")]
        private static extern int RmEndSession(uint session);
        public static LockOwner[] Owners(string[] files) {
            if (files.Length==0) return new LockOwner[0];
            uint session;
            int result=RmStartSession(out session,0,new StringBuilder(33));
            if(result!=0)throw new Win32Exception(result,"Cannot start file-lock diagnostics");
            try {
                result=RmRegisterResources(session,(uint)files.Length,files,0,IntPtr.Zero,0,IntPtr.Zero);
                if(result!=0)throw new Win32Exception(result,"Cannot register file-lock resources");
                uint needed=0,count=0,reasons;
                ProcessInfo[] info=null;
                for(int attempt=0;attempt<6;attempt++) {
                    result=RmGetList(session,out needed,ref count,info,out reasons);
                    if(result==0) {
                        List<LockOwner> owners=new List<LockOwner>();
                        for(int i=0;i<count;i++) {
                            long stamp=((long)(uint)info[i].Process.Started.dwHighDateTime<<32)|(uint)info[i].Process.Started.dwLowDateTime;
                            owners.Add(new LockOwner {Pid=info[i].Process.Pid,StartedUtc=DateTime.FromFileTimeUtc(stamp).ToString("o"),Application=info[i].Application});
                        }
                        return owners.ToArray();
                    }
                    if(result!=234)throw new Win32Exception(result,"Cannot enumerate file-lock owners");
                    count=Math.Max(needed,1);info=new ProcessInfo[count];
                }
                throw new InvalidOperationException("File-lock owners changed repeatedly; retry cleanup later");
            } finally { RmEndSession(session); }
        }
        public static FileLock[] Check(string[] files) {
            List<FileLock> blocked=new List<FileLock>();
            foreach(string path in files) {
                // Request DELETE access, but never mark the file for deletion.
                // Full sharing means this probe does not lock out other readers.
                int error;
                using(SafeFileHandle handle=CreateFileW(path,0x00010000,7,IntPtr.Zero,3,0x00200000,IntPtr.Zero)) {
                    if(!handle.IsInvalid)continue;
                    error=Marshal.GetLastWin32Error();
                }
                if(error==2 || error==3)continue; // a transient file already vanished
                blocked.Add(new FileLock {Path=path,Error=error,Owners=new LockOwner[0]});
            }
            if(blocked.Count>0) {
                string[] paths=new string[blocked.Count];
                for(int i=0;i<blocked.Count;i++)paths[i]=blocked[i].Path;
                LockOwner[] owners=Owners(paths);
                foreach(FileLock item in blocked)item.Owners=owners;
            }
            return blocked.ToArray();
        }
    }
}
'@ -Language CSharp
}

function Get-CleanupFileLocks {
    param([Parameter(Mandatory=$true)][AllowEmptyCollection()][string[]]$LiteralPath)
    [AgyQQ.CleanupLocks]::Check($LiteralPath)
}
