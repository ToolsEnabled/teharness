using System;
using System.IO;
using System.Text;
using System.Security.Cryptography;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using Microsoft.Win32.SafeHandles;

// Candidate only. Policy mirrors windows-state-security.ps1/windows-volume.cs;
// ancestor pinning mirrors windows-job-wrapper.ps1. Decisions use handles,
// not a path ACL followed by a second, unbound file open.
public static class FleetV6Ntfs {
    [StructLayout(LayoutKind.Sequential)]
    public struct Info {
        public uint Attributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME Created, Accessed, Written;
        public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct SecurityAttributes { public int Length; public IntPtr Descriptor; public int Inherit; }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern SafeFileHandle CreateFileW(string path,uint access,uint share,IntPtr security,uint creation,uint flags,IntPtr template);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true, EntryPoint="CreateFileW")]
    static extern SafeFileHandle CreatePrivateFile(string path,uint access,uint share,ref SecurityAttributes security,uint creation,uint flags,IntPtr template);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true, EntryPoint="CreateDirectoryW")]
    static extern bool CreatePrivateDirectory(string path,ref SecurityAttributes security);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool GetFileInformationByHandle(SafeFileHandle handle,out Info information);
    [DllImport("kernel32.dll", SetLastError=true)] static extern uint GetFileType(SafeFileHandle handle);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern uint GetDriveTypeW(string root);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool GetVolumeInformationByHandleW(SafeFileHandle handle,StringBuilder name,uint size,IntPtr serial,IntPtr maximum,IntPtr flags,StringBuilder filesystem,uint fsSize);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern uint GetFinalPathNameByHandleW(SafeFileHandle handle,StringBuilder path,uint size,uint flags);
    [DllImport("advapi32.dll", SetLastError=true)]
    static extern uint GetSecurityInfo(SafeFileHandle handle,int objectType,uint information,out IntPtr owner,out IntPtr group,out IntPtr dacl,out IntPtr sacl,out IntPtr descriptor);
    [DllImport("advapi32.dll")] static extern uint GetSecurityDescriptorLength(IntPtr descriptor);
    [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr memory);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool FlushFileBuffers(SafeFileHandle handle);

    public static string CurrentSid { get { return WindowsIdentity.GetCurrent().User.Value; } }
    static void Refuse(string code) { throw new InvalidOperationException("FLEET_V6_NTFS_" + code); }
    public static string Plain(string value) {
        if (String.IsNullOrEmpty(value) || !System.Text.RegularExpressions.Regex.IsMatch(value, @"^[A-Za-z]:\\") || value.Substring(2).Contains(":")) Refuse("PATH");
        string full = Path.GetFullPath(value);
        if (!String.Equals(full,value,StringComparison.OrdinalIgnoreCase)) Refuse("PATH");
        foreach (string part in value.Substring(3).Split('\\')) {
            if (part.Length == 0 || part == "." || part == ".." || part.EndsWith(".") || part.EndsWith(" ") || part.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0
                || System.Text.RegularExpressions.Regex.IsMatch(part,@"^(?i:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)")) Refuse("PATH");
        }
        return full;
    }
    static Info Information(SafeFileHandle handle) {
        Info info=new Info();
        if (handle.IsInvalid || GetFileType(handle) != 1 || !GetFileInformationByHandle(handle,out info)) Refuse("HANDLE");
        return info;
    }
    public static byte[] Descriptor(SafeFileHandle handle) {
        IntPtr owner,group,dacl,sacl,descriptor;
        if (GetSecurityInfo(handle,1,5,out owner,out group,out dacl,out sacl,out descriptor) != 0) { Refuse("HANDLE_SECURITY"); return null; }
        try { uint length=GetSecurityDescriptorLength(descriptor); if(length==0 || length>65536) Refuse("HANDLE_SECURITY");
            byte[] bytes=new byte[length]; Marshal.Copy(descriptor,bytes,0,bytes.Length); return bytes;
        } finally { LocalFree(descriptor); }
    }
    // expectedSid is the trusted native identity, never read from an owner record.
    // Public for direct handle tests without impersonation or another account.
    public static void AssertSecurity(SafeFileHandle handle,string expectedSid,bool privateEntry) {
        var raw=new RawSecurityDescriptor(Descriptor(handle),0);
        if(raw.Owner==null || raw.DiscretionaryAcl==null) Refuse("ACL");
        string owner=raw.Owner.Value;
        bool ownerGood=privateEntry ? owner==expectedSid : owner==expectedSid || owner=="S-1-5-18" || owner=="S-1-5-32-544" || owner=="S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
        if(!ownerGood) Refuse("OWNER"); // GUARD:owner
        foreach(GenericAce entry in raw.DiscretionaryAcl) {
            var ace=entry as CommonAce;
            if(ace==null || ace.IsCallback || (ace.AceQualifier!=AceQualifier.AccessAllowed && ace.AceQualifier!=AceQualifier.AccessDenied)) Refuse("ACL");
            if(ace.AceQualifier!=AceQualifier.AccessAllowed || ace.SecurityIdentifier.Value==expectedSid || ace.SecurityIdentifier.Value=="S-1-5-18" || ace.SecurityIdentifier.Value=="S-1-5-32-544") continue;
            uint mask=unchecked((uint)ace.AccessMask);
            bool inheritOnly=(ace.AceFlags & AceFlags.InheritOnly)!=0;
            bool bad=privateEntry ? mask!=0 : !inheritOnly && (mask & 0x500D0150u)!=0;
            if(bad) Refuse("ACL"); // GUARD:acl
        }
    }
    static void AssertHandle(SafeFileHandle handle,string filename,bool directory,bool privateEntry) {
        Info info=Information(handle);
        if((info.Attributes & 0x400)!=0) Refuse("REPARSE"); // GUARD:reparse
        if(((info.Attributes & 0x10)!=0)!=directory) Refuse("TYPE");
        if(!directory && info.Links!=1) Refuse("HARDLINK"); // GUARD:hardlink
        var filesystem=new StringBuilder(32);
        if(GetDriveTypeW(Path.GetPathRoot(filename))!=3 || !GetVolumeInformationByHandleW(handle,null,0,IntPtr.Zero,IntPtr.Zero,IntPtr.Zero,filesystem,32) || filesystem.ToString()!="NTFS") Refuse("VOLUME");
        var actual=new StringBuilder(32768);
        uint length=GetFinalPathNameByHandleW(handle,actual,(uint)actual.Capacity,0);
        if(length==0 || length>=actual.Capacity || !String.Equals(actual.ToString(),@"\\?\"+filename,StringComparison.OrdinalIgnoreCase)) Refuse("IDENTITY");
        AssertSecurity(handle,CurrentSid,privateEntry);
    }
    static bool Same(Info a,Info b) {
        return a.Volume==b.Volume && a.IndexHigh==b.IndexHigh && a.IndexLow==b.IndexLow && a.Links==b.Links && a.Attributes==b.Attributes && a.SizeHigh==b.SizeHigh && a.SizeLow==b.SizeLow
            && a.Written.dwHighDateTime==b.Written.dwHighDateTime && a.Written.dwLowDateTime==b.Written.dwLowDateTime;
    }
    static bool Equal(byte[] a,byte[] b) { if(a.Length!=b.Length)return false; for(int i=0;i<a.Length;i++)if(a[i]!=b[i])return false; return true; }
    sealed class Entry {
        public SafeFileHandle Handle; public string Path; public bool Directory,Private;
        public Info Before; public byte[] Security;
    }
    public sealed class Lease : IDisposable {
        readonly List<Entry> entries=new List<Entry>();
        public SafeFileHandle FileHandle {get { return entries[entries.Count-1].Handle; }}
        public Lease(string filename,string privateRoot,bool file) : this(filename,privateRoot,file,false) {}
        internal Lease(string filename,string privateRoot,bool file,bool ancestorOnly) {
            Plain(filename); Plain(privateRoot);
            if(!ancestorOnly && !String.Equals(filename,privateRoot,StringComparison.OrdinalIgnoreCase) && !filename.StartsWith(privateRoot+"\\",StringComparison.OrdinalIgnoreCase)) Refuse("ROOT");
            try {
                var paths=new Stack<string>(); string part=filename;
                while(part!=null) {paths.Push(part); part=Path.GetDirectoryName(part);}
                while(paths.Count>0) {
                    string current=paths.Pop(); bool directory=paths.Count>0 || !file;
                    bool strict=String.Equals(current,privateRoot,StringComparison.OrdinalIgnoreCase) || current.StartsWith(privateRoot+"\\",StringComparison.OrdinalIgnoreCase);
                    // Directories deny DELETE sharing; leaf files also deny WRITE.
                    uint share=directory ? 3u : 1u; // GUARD:race
                    var handle=CreateFileW(current,directory ? 0x20080u : 0x80020080u,share,IntPtr.Zero,3,0x02200000,IntPtr.Zero);
                    if(handle.IsInvalid) {int error=Marshal.GetLastWin32Error();handle.Dispose();Refuse(error==32 ? "RACE" : error==2 || error==3 ? "MISSING" : "OPEN");}
                    var entry=new Entry {Handle=handle,Path=current,Directory=directory,Private=strict}; entries.Add(entry);
                    AssertHandle(handle,current,directory,strict); entry.Before=Information(handle); entry.Security=Descriptor(handle);
                }
            } catch {Dispose();throw;}
        }
        public void Verify() {
            foreach(var entry in entries) {
                AssertHandle(entry.Handle,entry.Path,entry.Directory,entry.Private);
                Info after=Information(entry.Handle);
                // Directory mtime/size changes on legitimate child creation.
                bool identity=entry.Before.Volume==after.Volume && entry.Before.IndexHigh==after.IndexHigh && entry.Before.IndexLow==after.IndexLow;
                if(!identity || (!entry.Directory && !Same(entry.Before,after)) || !Equal(entry.Security,Descriptor(entry.Handle))) Refuse("RACE");
            }
        }
        public byte[] Read(int limit) {
            if(limit<1 || limit>8192) Refuse("LIMIT");
            Info before=Information(FileHandle);
            if(before.SizeHigh!=0 || before.SizeLow>limit) Refuse("LIMIT");
            byte[] data=new byte[limit+1]; int count=0;
            // A non-owning wrapper lets the lease keep the OS handle until Verify.
            using(var borrowed=new SafeFileHandle(FileHandle.DangerousGetHandle(),false))
            using(var stream=new FileStream(borrowed,FileAccess.Read)) {
                while(count<data.Length) {int n=stream.Read(data,count,data.Length-count);if(n==0)break;count+=n;}
            }
            if(count>limit || count!=before.SizeLow) Refuse("LIMIT");
            Verify(); Array.Resize(ref data,count); return data;
        }
        public void Dispose() {for(int i=entries.Count-1;i>=0;i--)entries[i].Handle.Dispose();entries.Clear();}
    }
    public static byte[] Read(string filename,string root,int limit) {using(var lease=new Lease(filename,root,true)) return lease.Read(limit);}
    // Offline import: hash through the same SID/DACL/volume/name checked
    // handle, with every ancestor pinned against replacement until verified.
    public sealed class CensusEntry { public string relative,kind,stamp,sha256; }
    static string Hex(byte[] bytes) {return BitConverter.ToString(bytes).Replace("-","").ToLowerInvariant();}
    static string Stamp(SafeFileHandle handle) {
        Info i=Information(handle);
        using(var hash=SHA256.Create()) return String.Join(":",new string[] {
            i.Volume.ToString(),i.IndexHigh.ToString(),i.IndexLow.ToString(),i.Attributes.ToString(),i.Links.ToString(),
            i.SizeHigh.ToString(),i.SizeLow.ToString(),i.Written.dwHighDateTime.ToString(),i.Written.dwLowDateTime.ToString(),Hex(hash.ComputeHash(Descriptor(handle))) });
    }
    static void CensusVisit(string root,string filename,List<CensusEntry> entries) {
        bool directory=(File.GetAttributes(filename)&FileAttributes.Directory)!=0;
        using(var lease=new Lease(filename,root,!directory)) {
            var entry=new CensusEntry {relative=filename==root ? "" : filename.Substring(root.Length+1),kind=directory ? "directory" : "file",stamp=Stamp(lease.FileHandle)};
            if(!directory) {
                using(var borrowed=new SafeFileHandle(lease.FileHandle.DangerousGetHandle(),false))
                using(var stream=new FileStream(borrowed,FileAccess.Read))
                using(var hash=SHA256.Create()) entry.sha256=Hex(hash.ComputeHash(stream));
            }
            entries.Add(entry);
            if(directory) {
                var children=Directory.GetFileSystemEntries(filename);Array.Sort(children,StringComparer.Ordinal);
                foreach(string child in children) CensusVisit(root,child,entries);
            }
            lease.Verify();if(entry.stamp!=Stamp(lease.FileHandle)) Refuse("RACE");
        }
    }
    public static CensusEntry[] Census(string root) {
        Plain(root);var entries=new List<CensusEntry>();CensusVisit(root,root,entries);return entries.ToArray();
    }
    // Win32 has no supported unprivileged POSIX directory fsync. Flush data
    // using write-capable checked handles, verify pinned directories, and let
    // the caller publish host-mode last through MoveFileEx WRITE_THROUGH.
    public static void FlushTree(string root) {
        Plain(root);
        using(var lease=new Lease(root,root,false)) {
            foreach(string child in Directory.GetFileSystemEntries(root)) {
                if((File.GetAttributes(child)&FileAttributes.Directory)!=0) FlushTree(child);
                else using(var handle=CreateFileW(child,0x40020080u,1,IntPtr.Zero,3,0x02200000,IntPtr.Zero)) {
                    AssertHandle(handle,child,false,true);
                    if(!FlushFileBuffers(handle)) Refuse("FLUSH");
                    AssertHandle(handle,child,false,true);
                }
            }
            lease.Verify();
        }
    }
    static DirectorySecurity PrivateDirectorySecurity() {
        var acl=new DirectorySecurity();var sid=new SecurityIdentifier(CurrentSid);
        acl.SetOwner(sid);acl.SetAccessRuleProtection(true,false);
        foreach(string value in new [] {CurrentSid,"S-1-5-18","S-1-5-32-544"}) acl.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(value),FileSystemRights.FullControl,InheritanceFlags.ContainerInherit|InheritanceFlags.ObjectInherit,PropagationFlags.None,AccessControlType.Allow));
        return acl;
    }
    public static void EnsureDirectory(string directory) {
        Plain(directory);
        if(Directory.Exists(directory)) {using(var existing=new Lease(directory,directory,false))existing.Verify();return;}
        string parent=Path.GetDirectoryName(directory);
        if(String.IsNullOrEmpty(parent)) Refuse("ROOT");
        if(!Directory.Exists(parent)) EnsureDirectory(parent);
        // Existing parents need trusted owner/control, not private read ACLs.
        using(var pinned=new Lease(parent,directory,false,true)) {
            Directory.CreateDirectory(directory,PrivateDirectorySecurity());
            using(var created=new Lease(directory,directory,false))created.Verify();
            pinned.Verify();
        }
    }
    public static void ReserveDirectory(string directory) {
        Plain(directory);string parent=Path.GetDirectoryName(directory);
        using(var pinned=new Lease(parent,directory,false,true)) {
            byte[] raw=PrivateDirectorySecurity().GetSecurityDescriptorBinaryForm();IntPtr memory=Marshal.AllocHGlobal(raw.Length);
            try {
                Marshal.Copy(raw,0,memory,raw.Length);
                var attributes=new SecurityAttributes {Length=Marshal.SizeOf(typeof(SecurityAttributes)),Descriptor=memory,Inherit=0};
                if(!CreatePrivateDirectory(directory,ref attributes)) Refuse(Marshal.GetLastWin32Error()==183 ? "EXISTS" : "CREATE");
                using(var created=new Lease(directory,directory,false)) created.Verify();pinned.Verify();
            } finally {Marshal.FreeHGlobal(memory);}
        }
    }
    public static void Fresh(string file,bool create) {
        Plain(file);string parent=Path.GetDirectoryName(file);
        if(create)EnsureDirectory(parent);
        using(var lease=new Lease(parent,parent,false)) {
            if(File.Exists(file)||Directory.Exists(file))Refuse("EXISTS");
            lease.Verify();
        }
    }
    public static void WriteNew(string file,byte[] bytes) {
        Plain(file); if(bytes.Length>8192)Refuse("LIMIT");
        string parent=Path.GetDirectoryName(file);
        using(var lease=new Lease(parent,parent,false)) {
            var descriptor=new RawSecurityDescriptor("O:"+CurrentSid+"D:P(A;;FA;;;"+CurrentSid+")(A;;FA;;;SY)(A;;FA;;;BA)");
            byte[] raw=new byte[descriptor.BinaryLength];descriptor.GetBinaryForm(raw,0);
            IntPtr memory=Marshal.AllocHGlobal(raw.Length);
            try {
                Marshal.Copy(raw,0,memory,raw.Length);
                var attributes=new SecurityAttributes {Length=Marshal.SizeOf(typeof(SecurityAttributes)),Descriptor=memory,Inherit=0};
                using(var handle=CreatePrivateFile(file,0x40020080u,0,ref attributes,1,0x02200000,IntPtr.Zero)) {
                    if(handle.IsInvalid)Refuse("WRITE_UNKNOWN");
                    AssertHandle(handle,file,false,true);
                    using(var borrowed=new SafeFileHandle(handle.DangerousGetHandle(),false))
                    using(var stream=new FileStream(borrowed,FileAccess.Write)) {stream.Write(bytes,0,bytes.Length);stream.Flush(true);}
                    AssertHandle(handle,file,false,true);lease.Verify();
                }
            } finally {Marshal.FreeHGlobal(memory);}
        }
    }
}
