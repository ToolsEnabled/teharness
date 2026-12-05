using System;
using System.IO;
using System.Text;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Security.Cryptography;
using System.Web.Script.Serialization;
using Microsoft.Win32.SafeHandles;

// Production native Windows branch. PSEC 1.1 enforces explicit filesystem and
// network denial; an atomically assigned trusted ancestor supplies the job.
// The snapshot package profile retains the exclusive custody/cleanup namespace.
public static class FleetV6Guard {
    public static string BrokerScript;
    public class Binding { public string outputId; public string path; }
    public class Receipt { public int version; public string outputId,path,sha256,data; public int size; }
    public class Request { public string operation,root,snapshotId,workspace,command,runtimeSource; public int index,timeoutMs; public Binding[] bindings; public Receipt receipt; }
    public class Artifact { public string outputId,path,sha256,capturedIdentity,viewIdentity; public int size; }
    public class RuntimeFile {public string path,source,sha256,viewIdentity;public int size;}
    public class Manifest { public int version=1; public string snapshotId,workspace,workspaceIdentity,viewIdentity,packageSid; public Binding[] bindings; public List<Artifact> artifacts=new List<Artifact>();public List<RuntimeFile> runtime=new List<RuntimeFile>(); public List<RuntimeFile> installed=new List<RuntimeFile>(); }
    static JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength=1048576 };
    static string Sid { get { return WindowsIdentity.GetCurrent().User.Value; } }
    static string Hash(byte[] b) { using(var h=SHA256.Create()) return BitConverter.ToString(h.ComputeHash(b)).Replace("-", "").ToLowerInvariant(); }
    static byte[] Utf(string s) { return Encoding.UTF8.GetBytes(s); }
    static void Check(bool ok,string name) { if(!ok) throw new InvalidOperationException("FLEET_V6_VIEW_"+name); }
    static void Win(bool ok,string name) { if(!ok) {int code=Marshal.GetLastWin32Error();throw new Win32Exception(code,name+" win32="+code+" "+new Win32Exception(code).Message);} }
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern SafeFileHandle CreateFileW(string p,uint a,uint s,IntPtr sa,uint c,uint f,IntPtr t);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetFileInformationByHandle(SafeFileHandle h,out FleetV6Ntfs.Info i);
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern uint GetFinalPathNameByHandleW(SafeFileHandle h,StringBuilder b,uint n,uint flags);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetFileInformationByHandle(SafeFileHandle h,int c,ref int data,uint size);
    [DllImport("userenv.dll",CharSet=CharSet.Unicode)] static extern int DeriveAppContainerSidFromAppContainerName(string name,out IntPtr sid);
    [DllImport("userenv.dll",CharSet=CharSet.Unicode)] static extern int CreateAppContainerProfile(string name,string display,string description,IntPtr capabilities,uint count,out IntPtr sid);
    [DllImport("userenv.dll",CharSet=CharSet.Unicode)] static extern int DeleteAppContainerProfile(string name);
    [DllImport("advapi32.dll")] static extern IntPtr FreeSid(IntPtr sid);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool CloseHandle(IntPtr h);
    static string Package(string id) { IntPtr p; int hr=DeriveAppContainerSidFromAppContainerName("FleetV6.Checked."+id,out p); if(hr!=0)Marshal.ThrowExceptionForHR(hr);try{return new SecurityIdentifier(p).Value;}finally{FreeSid(p);} }
    static string Identity(SafeFileHandle h) { FleetV6Ntfs.Info i; Win(GetFileInformationByHandle(h,out i),"file identity");return i.Volume+":"+i.IndexHigh+":"+i.IndexLow; }
    static string Rel(string value) {
        Check(!String.IsNullOrEmpty(value) && value.Length<=240 && !Path.IsPathRooted(value),"RELATIVE_PATH");
        string normalized=value.Replace('/', '\\');
        foreach(string part in normalized.Split('\\')) Check(part.Length>0 && part!="." && part!=".." && !part.Contains(":") && !part.EndsWith(".") && !part.EndsWith(" ") && part.IndexOfAny(Path.GetInvalidFileNameChars())<0 && !System.Text.RegularExpressions.Regex.IsMatch(part,@"^(?i:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)"),"RELATIVE_PATH");
        return normalized;
    }
    sealed class Pin : IDisposable {
        public SafeFileHandle Handle; public string Id; byte[] descriptor; string filename; bool directory;
        public Pin(string file,bool dir,string package,bool delete) {
            filename=file;directory=dir;
            Handle=CreateFileW(file,(dir?0x20080u:0x80020080u)|(delete?0x10000u:0),dir?3u:1u,IntPtr.Zero,3,0x02200000,IntPtr.Zero);
            try {
                Win(!Handle.IsInvalid,"open pinned view: "+file); FleetV6Ntfs.Info i;Win(GetFileInformationByHandle(Handle,out i),"view info");
                Check((i.Attributes&0x400)==0,"REPARSE"); // GUARD:view-reparse
                Check(((i.Attributes&0x10)!=0)==dir && (dir||i.Links==1),"TYPE_LINKS");
                var actual=new StringBuilder(32768);uint n=GetFinalPathNameByHandleW(Handle,actual,32768,0);
                Check(n>0 && n<32768 && String.Equals(actual.ToString(),@"\\?\"+file,StringComparison.OrdinalIgnoreCase),"FINAL_PATH");
                descriptor=FleetV6Ntfs.Descriptor(Handle);var raw=new RawSecurityDescriptor(descriptor,0);
                Check(raw.Owner!=null && raw.Owner.Value==Sid && raw.DiscretionaryAcl!=null,"OWNER_ACL");
                foreach(GenericAce a in raw.DiscretionaryAcl) {var ace=a as CommonAce;Check(ace!=null && !ace.IsCallback,"ACE"); if(ace.AceQualifier!=AceQualifier.AccessAllowed)continue;
                    string who=ace.SecurityIdentifier.Value;
                    Check(who==Sid || who=="S-1-5-18" || who=="S-1-5-32-544" || (who==package && (unchecked((uint)ace.AccessMask)&~0x1200a9u)==0),"ACL_GRANT");
                }
                Id=Identity(Handle);
            } catch {Handle.Dispose();throw;}
        }
        public byte[] Read(int max) {Check(!directory,"FILE_REQUIRED");FleetV6Ntfs.Info i;Win(GetFileInformationByHandle(Handle,out i),"read info");Check(i.SizeHigh==0&&i.SizeLow<=max,"SIZE");
            byte[] b=new byte[i.SizeLow];using(var borrowed=new SafeFileHandle(Handle.DangerousGetHandle(),false))using(var s=new FileStream(borrowed,FileAccess.Read)){s.Position=0;int at=0;while(at<b.Length){int n=s.Read(b,at,b.Length-at);Check(n>0,"SHORT_READ");at+=n;}}Verify();return b;
        }
        public void Verify(){Check(Id==Identity(Handle) && Hash(descriptor)==Hash(FleetV6Ntfs.Descriptor(Handle)),"PIN_CHANGED");}
        public void Delete(){int yes=1;Win(SetFileInformationByHandle(Handle,4,ref yes,4),"delete exact view handle");}
        public void Dispose(){Handle.Dispose();}
    }
    static void Grant(string file,bool directory,string package) {
        var acl=directory?(FileSystemSecurity)new DirectorySecurity():new FileSecurity();acl.SetOwner(new SecurityIdentifier(Sid));acl.SetAccessRuleProtection(true,false);
        var inherit=directory?InheritanceFlags.ContainerInherit|InheritanceFlags.ObjectInherit:InheritanceFlags.None;
        foreach(string who in new[]{Sid,"S-1-5-18","S-1-5-32-544"})acl.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(who),FileSystemRights.FullControl,inherit,PropagationFlags.None,AccessControlType.Allow));
        acl.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(package),FileSystemRights.ReadAndExecute,inherit,PropagationFlags.None,AccessControlType.Allow));
        if(directory)Directory.SetAccessControl(file,(DirectorySecurity)acl);else File.SetAccessControl(file,(FileSecurity)acl);
    }

    static readonly string[] SystemRuntime = new[]{"ntdll.dll","kernel32.dll","kernelbase.dll","crypt32.dll","ucrtbase.dll","ws2_32.dll","rpcrt4.dll","user32.dll","win32u.dll","gdi32.dll","gdi32full.dll","msvcp_win.dll","advapi32.dll","msvcrt.dll","sechost.dll","shell32.dll","ole32.dll","combase.dll","dbghelp.dll","oleaut32.dll","iphlpapi.dll","userenv.dll","winmm.dll","dbgcore.dll","cryptbase.dll","imm32.dll","powrprof.dll","umpdc.dll","bcryptprimitives.dll","uxtheme.dll","mswsock.dll","cryptsp.dll","rsaenh.dll","kernel.appcore.dll","nsi.dll","dhcpcsvc6.dll","dhcpcsvc.dll","dnsapi.dll","dsparse.dll","napinsp.dll","winrnr.dll","nlansp_c.dll","wshbth.dll"};
    sealed class Installed : IDisposable {
        public SafeFileHandle Handle;public RuntimeFile Record;byte[] descriptor;List<SafeFileHandle> parents=new List<SafeFileHandle>();
        public Installed(string file) {
            Check(Path.IsPathRooted(file)&&Path.GetFullPath(file)==file,"INSTALLED_PATH");
            try{var names=new Stack<string>();for(string p=Path.GetDirectoryName(file);!String.IsNullOrEmpty(p)&&p!=Path.GetPathRoot(p);p=Path.GetDirectoryName(p))names.Push(p);
                while(names.Count>0){string p=names.Pop();var h=CreateFileW(p,0x20080,3,IntPtr.Zero,3,0x02200000,IntPtr.Zero);parents.Add(h);Win(!h.IsInvalid,"runtime parent pin");FleetV6Ntfs.Info info;Win(GetFileInformationByHandle(h,out info),"runtime parent info");Check((info.Attributes&0x410)==0x10,"RUNTIME_PARENT_REPARSE");var actual=new StringBuilder(32768);uint len=GetFinalPathNameByHandleW(h,actual,32768,0);Check(len>0&&len<32768&&String.Equals(actual.ToString(),@"\\?\"+p,StringComparison.OrdinalIgnoreCase),"RUNTIME_PARENT_FINAL_PATH");}
                Handle=CreateFileW(file,0x80020080,1,IntPtr.Zero,3,0x02200000,IntPtr.Zero);Win(!Handle.IsInvalid,"installed runtime pin");FleetV6Ntfs.Info i;Win(GetFileInformationByHandle(Handle,out i),"runtime file info");Check((i.Attributes&0x410)==0&&i.SizeHigh==0&&i.SizeLow<=134217728,"INSTALLED_TYPE_SIZE");
                var final=new StringBuilder(32768);uint n=GetFinalPathNameByHandleW(Handle,final,32768,0);Check(n>0&&n<32768&&String.Equals(final.ToString(),@"\\?\"+file,StringComparison.OrdinalIgnoreCase),"INSTALLED_FINAL_PATH");
                descriptor=FleetV6Ntfs.Descriptor(Handle);Record=new RuntimeFile{path=file,source=file,size=(int)i.SizeLow,viewIdentity=Identity(Handle),sha256=Digest()};
            }catch{Dispose();throw;}
        }
        string Digest(){using(var borrowed=new SafeFileHandle(Handle.DangerousGetHandle(),false))using(var stream=new FileStream(borrowed,FileAccess.Read))using(var sha=SHA256.Create()){stream.Position=0;return BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();}}
        public void Verify(RuntimeFile expected){Check(Record.path==expected.path&&Record.size==expected.size&&Record.viewIdentity==expected.viewIdentity&&Record.sha256==expected.sha256,"INSTALLED_IDENTITY_CHANGED");Check(Identity(Handle)==Record.viewIdentity&&Hash(FleetV6Ntfs.Descriptor(Handle))==Hash(descriptor)&&Digest()==Record.sha256,"INSTALLED_BYTES_CHANGED");}
        public void Dispose(){if(Handle!=null)Handle.Dispose();for(int i=parents.Count-1;i>=0;i--)parents[i].Dispose();parents.Clear();}
    }
    static string[] RuntimePaths(string node){Check(!String.IsNullOrEmpty(node)&&Path.IsPathRooted(node)&&Path.GetFileName(node).Equals("node.exe",StringComparison.OrdinalIgnoreCase),"NODE_RUNTIME_REQUIRED");var paths=new List<string>{node};foreach(string name in SystemRuntime)paths.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System),name));return paths.ToArray();}

    static string ValidateRoot(Request q) {
        Check(q.snapshotId!=null&&System.Text.RegularExpressions.Regex.IsMatch(q.snapshotId,"^[a-f0-9]{32}$"),"ID");
        string expected=Path.Combine(Path.GetTempPath(),"fleet-v6-snapshot-"+q.snapshotId);
        Check(String.Equals(expected,q.root,StringComparison.OrdinalIgnoreCase),"ROOT");FleetV6Ntfs.Plain(q.root);
        Check(Encoding.UTF8.GetString(FleetV6Ntfs.Read(Path.Combine(q.root,"identity"),q.root,32))==q.snapshotId,"IDENTITY");return expected;
    }
    static string ReadPrivate(string file,string root){return Encoding.UTF8.GetString(FleetV6Ntfs.Read(file,root,8192));}
    static void WritePrivate(string file,string text){byte[] bytes=Utf(text);Check(bytes.Length<=65536,"PRIVATE_METADATA_SIZE");if(bytes.Length<=8192){FleetV6Ntfs.WriteNew(file,bytes);return;}
        using(var parent=new FleetV6Ntfs.Lease(Path.GetDirectoryName(file),Path.GetDirectoryName(file),false)){
            var acl=new FileSecurity();acl.SetOwner(new SecurityIdentifier(Sid));acl.SetAccessRuleProtection(true,false);foreach(string who in new[]{Sid,"S-1-5-18","S-1-5-32-544"})acl.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(who),FileSystemRights.FullControl,AccessControlType.Allow));
            using(var stream=new FileStream(file,FileMode.CreateNew,FileSystemRights.Write,FileShare.None,4096,FileOptions.WriteThrough,acl)){stream.Write(bytes,0,bytes.Length);stream.Flush(true);}parent.Verify();}}
    static string WorkspaceIdentity(string workspace) {using(var p=new FleetV6Ntfs.Lease(workspace,workspace,false)){p.Verify();return Identity(p.FileHandle);} }
    static object Capture(Request q) {
        string root=ValidateRoot(q);Check(q.bindings!=null&&q.bindings.Length>0&&q.bindings.Length<=128&&q.index>=0&&q.index<q.bindings.Length,"MANIFEST");
        var paths=new HashSet<string>(StringComparer.OrdinalIgnoreCase);var ids=new HashSet<string>();
        foreach(var b in q.bindings){Check(b!=null&&!String.IsNullOrEmpty(b.outputId)&&ids.Add(b.outputId)&&paths.Add(Rel(b.path)),"BINDINGS");Check(!Rel(b.path).Split('\\')[0].Equals(".fleet-runtime",StringComparison.OrdinalIgnoreCase),"RESERVED_RUNTIME_PATH");}
        foreach(string a in paths)foreach(string b in paths)Check(a==b||!b.StartsWith(a+"\\",StringComparison.OrdinalIgnoreCase),"PATH_COLLISION");
        string workspace=FleetV6Ntfs.Plain(q.workspace), workId=WorkspaceIdentity(workspace);
        string specification=Json.Serialize(new {snapshotId=q.snapshotId,workspace=workspace,workspaceIdentity=workId,bindings=q.bindings});
        string contract=Path.Combine(root,"contract.json");
        if(q.index==0)WritePrivate(contract,specification); else Check(ReadPrivate(contract,root)==specification,"CONTRACT_CHANGED");
        Check(!File.Exists(Path.Combine(root,"view.ready")),"ALREADY_PUBLISHED");
        for(int i=0;i<q.index;i++)Check(File.Exists(Path.Combine(root,"receipt-"+i+".json")),"INCOMPLETE");
        var current=q.bindings[q.index];var r=q.receipt;
        byte[] captured=FleetV6Ntfs.Read(Path.Combine(root,"captured",Hash(Utf(current.outputId))),root,3072);
        Check(r!=null&&r.outputId==current.outputId&&r.path==current.path&&r.size==captured.Length&&r.sha256==Hash(captured)&&r.data==Convert.ToBase64String(captured),"CAPTURE_MISMATCH");
        WritePrivate(Path.Combine(root,"receipt-"+q.index+".json"),Json.Serialize(r));
        if(q.index!=q.bindings.Length-1)return new {ready=false};
        string view=Path.Combine(root,"view"),package=Package(q.snapshotId);
        Check(!Directory.Exists(view),"VIEW_EXISTS");FleetV6Ntfs.EnsureDirectory(view);
        var m=new Manifest{snapshotId=q.snapshotId,workspace=workspace,workspaceIdentity=workId,bindings=q.bindings,packageSid=package};
        for(int i=0;i<q.bindings.Length;i++) {
            var b=q.bindings[i];var receipt=Json.Deserialize<Receipt>(ReadPrivate(Path.Combine(root,"receipt-"+i+".json"),root));
            string source=Path.Combine(root,"captured",Hash(Utf(b.outputId)));byte[] bytes;
            using(var lease=new FleetV6Ntfs.Lease(source,root,true)) {bytes=lease.Read(3072);Check(receipt.outputId==b.outputId&&receipt.path==b.path&&receipt.sha256==Hash(bytes)&&receipt.size==bytes.Length,"CAPTURE_CHANGED");
                string target=Path.Combine(view,Rel(b.path));FleetV6Ntfs.EnsureDirectory(Path.GetDirectoryName(target));FleetV6Ntfs.WriteNew(target,bytes);
                using(var dest=new FleetV6Ntfs.Lease(target,view,true)){m.artifacts.Add(new Artifact{outputId=b.outputId,path=b.path,size=bytes.Length,sha256=Hash(bytes),capturedIdentity=Identity(lease.FileHandle),viewIdentity=Identity(dest.FileHandle)});}
            }
        }
        // The installed command interpreter is admitted by exact copied bytes,
        // without granting the package access to any installed file or directory.
        string runtimeDir=Path.Combine(view,".fleet-runtime");FleetV6Ntfs.EnsureDirectory(runtimeDir);
        string runtimeSource=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System),"cmd.exe"),runtimeTarget=Path.Combine(runtimeDir,"cmd.exe");
        byte[] runtimeBytes;using(var src=new FileStream(runtimeSource,FileMode.Open,FileAccess.Read,FileShare.Read)){Check(src.Length>0&&src.Length<=16777216,"RUNTIME_SIZE");runtimeBytes=new byte[src.Length];int at=0;while(at<runtimeBytes.Length){int n=src.Read(runtimeBytes,at,runtimeBytes.Length-at);Check(n>0,"RUNTIME_READ");at+=n;}}
        using(var parent=new FleetV6Ntfs.Lease(runtimeDir,view,false)){using(var dst=new FileStream(runtimeTarget,FileMode.CreateNew,FileAccess.Write,FileShare.None)){dst.Write(runtimeBytes,0,runtimeBytes.Length);dst.Flush(true);}parent.Verify();}
        using(var p=new Pin(runtimeTarget,false,null,false))m.runtime.Add(new RuntimeFile{path=".fleet-runtime/cmd.exe",source=runtimeSource,sha256=Hash(runtimeBytes),size=runtimeBytes.Length,viewIdentity=p.Id});
        // Grant only this ephemeral package SID, never ALL APPLICATION PACKAGES.
        foreach(string d in Directory.GetDirectories(view,"*",SearchOption.AllDirectories))Grant(d,true,package);
        foreach(string f in Directory.GetFiles(view,"*",SearchOption.AllDirectories))Grant(f,false,package);
        Grant(view,true,package);
        using(var v=new Pin(view,true,package,false))m.viewIdentity=v.Id;
        foreach(string file in RuntimePaths(q.runtimeSource))using(var runtime=new Installed(file))m.installed.Add(runtime.Record);
        string manifest=Json.Serialize(m);WritePrivate(Path.Combine(root,"view.manifest.json"),manifest);
        // Publication is CREATE_NEW and binds the entire manifest, not merely an ID.
        WritePrivate(Path.Combine(root,"view.ready"),Hash(Utf(manifest)));
        using(var verified=new Verified(q,false)){}
        return new {ready=true,manifestDigest=Hash(Utf(manifest)),manifest=m};
    }
    sealed class Verified : IDisposable {
        public Manifest Manifest;public List<Pin> Pins=new List<Pin>();public FleetV6Ntfs.Lease Root;
        public List<FleetV6Ntfs.Lease> Custody=new List<FleetV6Ntfs.Lease>();
        HashSet<string> expected=new HashSet<string>(StringComparer.OrdinalIgnoreCase),dirs=new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        Dictionary<Artifact,Pin> files=new Dictionary<Artifact,Pin>();
        List<Installed> installed=new List<Installed>();
        Dictionary<RuntimeFile,Pin> runtimeFiles=new Dictionary<RuntimeFile,Pin>();
        static void AssertCheckedBytes(Pin pin,Artifact artifact) {Check(pin.Id==artifact.viewIdentity && Hash(pin.Read(3072))==artifact.sha256,"CHECKED_BYTES_CHANGED");} // GUARD:checked-bytes
        string HeldText(string file,string root,int limit) {var lease=new FleetV6Ntfs.Lease(file,root,true);Custody.Add(lease);if(limit<=8192)return Encoding.UTF8.GetString(lease.Read(limit));
            using(var borrowed=new SafeFileHandle(lease.FileHandle.DangerousGetHandle(),false))using(var stream=new FileStream(borrowed,FileAccess.Read)){Check(stream.Length<=limit,"METADATA_SIZE");byte[] bytes=new byte[stream.Length];int at=0;while(at<bytes.Length){int n=stream.Read(bytes,at,bytes.Length-at);Check(n>0,"METADATA_SHORT_READ");at+=n;}lease.Verify();return Encoding.UTF8.GetString(bytes);}}
        public Verified(Request q,bool deleting) {
            try {
                ValidateRoot(q);Root=new FleetV6Ntfs.Lease(q.root,q.root,false);
                string manifest=HeldText(Path.Combine(q.root,"view.manifest.json"),q.root,65536);
                Check(HeldText(Path.Combine(q.root,"view.ready"),q.root,64)==Hash(Utf(manifest)),"READY_DIGEST"); // GUARD:ready-digest
                Manifest=Json.Deserialize<Manifest>(manifest);var m=Manifest;
                Check(m.snapshotId==q.snapshotId&&m.packageSid==Package(q.snapshotId)&&m.bindings.Length==m.artifacts.Count,"MANIFEST_IDENTITY");
                if(q.workspace!=null)Check(String.Equals(q.workspace,m.workspace,StringComparison.OrdinalIgnoreCase)&&WorkspaceIdentity(q.workspace)==m.workspaceIdentity,"WORKSPACE_IDENTITY");
                string view=Path.Combine(q.root,"view");var root=new Pin(view,true,m.packageSid,deleting);Pins.Add(root);Check(root.Id==m.viewIdentity,"VIEW_IDENTITY");
                dirs.Add(view);
                for(int i=0;i<m.artifacts.Count;i++){
                    var a=m.artifacts[i];var b=m.bindings[i];Check(a.outputId==b.outputId&&a.path==b.path,"BINDING_IDENTITY");
                    string file=Path.Combine(view,Rel(a.path));Check(expected.Add(file),"DUPLICATE");
                    var parents=new Stack<string>();for(string d=Path.GetDirectoryName(file);d!=view;d=Path.GetDirectoryName(d))parents.Push(d);
                    while(parents.Count>0){string d=parents.Pop();if(dirs.Add(d))Pins.Add(new Pin(d,true,m.packageSid,deleting));}
                    var pin=new Pin(file,false,m.packageSid,deleting);Pins.Add(pin);
                    files.Add(a,pin);AssertCheckedBytes(pin,a);
                    var cap=new FleetV6Ntfs.Lease(Path.Combine(q.root,"captured",Hash(Utf(a.outputId))),q.root,true);Custody.Add(cap);Check(Identity(cap.FileHandle)==a.capturedIdentity&&Hash(cap.Read(3072))==a.sha256,"CAPTURE_IDENTITY");
                }
                Check(m.runtime!=null&&m.runtime.Count==1,"RUNTIME_MANIFEST");
                var runtime=m.runtime[0];Check(runtime.path==".fleet-runtime/cmd.exe"&&runtime.source==Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System),"cmd.exe"),"RUNTIME_IDENTITY");
                string runtimeDir=Path.Combine(view,".fleet-runtime"),runtimeFile=Path.Combine(runtimeDir,"cmd.exe");dirs.Add(runtimeDir);Pins.Add(new Pin(runtimeDir,true,m.packageSid,deleting));
                var runtimePin=new Pin(runtimeFile,false,m.packageSid,deleting);Pins.Add(runtimePin);expected.Add(runtimeFile);runtimeFiles.Add(runtime,runtimePin);
                Check(m.installed!=null&&m.installed.Count==SystemRuntime.Length+1,"INSTALLED_MANIFEST");
                string[] paths=RuntimePaths(q.runtimeSource);for(int i=0;i<paths.Length;i++){Check(m.installed[i].source==paths[i]&&m.installed[i].path==paths[i],"INSTALLED_SOURCE_BINDING");var p=new Installed(paths[i]);installed.Add(p);p.Verify(m.installed[i]);}
                Verify();
            }catch{Dispose();throw;}
        }
        public void Verify(){for(int i=0;i<installed.Count;i++)installed[i].Verify(Manifest.installed[i]);foreach(string d in dirs)foreach(string entry in Directory.GetFileSystemEntries(d))Check(expected.Contains(entry)||dirs.Contains(entry),"UNDECLARED_ENTRY");foreach(var p in Pins)p.Verify();foreach(var pair in files)AssertCheckedBytes(pair.Value,pair.Key);foreach(var pair in runtimeFiles)Check(pair.Value.Id==pair.Key.viewIdentity&&Hash(pair.Value.Read(16777216))==pair.Key.sha256,"RUNTIME_BYTES_CHANGED");foreach(var c in Custody)c.Verify();Root.Verify();}
        public void Dispose(){foreach(var p in installed)p.Dispose();installed.Clear();for(int i=Pins.Count-1;i>=0;i--)Pins[i].Dispose();Pins.Clear();foreach(var c in Custody)c.Dispose();Custody.Clear();if(Root!=null)Root.Dispose();}
    }

    [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)] struct SI {public int cb;public string reserved,desktop,title;public uint x,y,xs,ys,xc,yc,fill,flags;public short show,reserved2;public IntPtr reservedPtr,input,output,error;}
    [StructLayout(LayoutKind.Sequential)] struct SIX {public SI si;public IntPtr attributes;}
    [StructLayout(LayoutKind.Sequential)] struct PI {public IntPtr process,thread;public uint pid,tid;}
    [StructLayout(LayoutKind.Sequential)] struct Caps {public IntPtr sid,capabilities;public uint count,reserved;}
    [StructLayout(LayoutKind.Sequential)] struct SA {public int size;public IntPtr descriptor;public int inherit;}
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool CreatePipe(out IntPtr read,out IntPtr write,ref SA security,uint size);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetHandleInformation(IntPtr handle,uint mask,uint flags);
    [StructLayout(LayoutKind.Sequential)] struct Basic {public long processTime,jobTime;public uint flags;public UIntPtr min,max;public uint active;public UIntPtr affinity;public uint priority,scheduling;}
    [StructLayout(LayoutKind.Sequential)] struct Extended {public Basic basic;public ulong readOp,writeOp,otherOp,readBytes,writeBytes,otherBytes;public UIntPtr processMemory,jobMemory,peakProcess,peakJob;}
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr p,int count,int flags,ref IntPtr size);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr p,uint flags,IntPtr attribute,IntPtr value,IntPtr size,IntPtr previous,IntPtr returned);
    [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr p);
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool CreateProcessW(string app,StringBuilder command,IntPtr pa,IntPtr ta,bool inherit,uint flags,IntPtr environment,string cwd,ref SIX si,out PI pi);
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr CreateJobObjectW(IntPtr a,string name);
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr OpenJobObjectW(uint access,bool inherit,string name);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetInformationJobObject(IntPtr h,int info,ref Extended value,int size);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job,IntPtr process);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool TerminateJobObject(IntPtr job,uint code);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool TerminateProcess(IntPtr p,uint code);
    [DllImport("kernel32.dll",SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll",SetLastError=true)] static extern uint WaitForSingleObject(IntPtr p,uint ms);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr p,out uint code);
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool QueryFullProcessImageNameW(IntPtr p,uint flags,StringBuilder name,ref uint size);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job,int info,IntPtr buffer,uint size,out uint returned);
    [DllImport("advapi32.dll",SetLastError=true)] static extern bool OpenProcessToken(IntPtr p,uint access,out IntPtr token);
    [DllImport("advapi32.dll",SetLastError=true)] static extern bool GetTokenInformation(IntPtr token,int info,IntPtr data,int size,out int returned);
    class Observed {public uint pid;public string startTime,image;public int? exitCode;public bool exited;[ScriptIgnore]public Process process;}
    sealed class OutputPipe : IDisposable {
        public IntPtr Read,Write,Input;System.Threading.Thread thread;volatile byte[] tail=new byte[0];public string Text {get {return Encoding.UTF8.GetString(tail);}} public long Bytes;public string Error;
        public OutputPipe(string package){IntPtr unused,descriptor=IntPtr.Zero;
            var sd=new RawSecurityDescriptor("O:"+Sid+"D:(A;;GA;;;"+Sid+")(A;;GA;;;"+package+")S:(ML;;NW;;;LW)");byte[] raw=new byte[sd.BinaryLength];sd.GetBinaryForm(raw,0);
            try{descriptor=Marshal.AllocHGlobal(raw.Length);Marshal.Copy(raw,0,descriptor,raw.Length);var sa=new SA{size=Marshal.SizeOf(typeof(SA)),inherit=1,descriptor=descriptor};
                Win(CreatePipe(out Read,out Write,ref sa,0),"stdout pipe");Win(SetHandleInformation(Read,1,0),"private pipe reader");
                Win(CreatePipe(out Input,out unused,ref sa,0),"stdin EOF pipe");CloseHandle(unused);
            }finally{if(descriptor!=IntPtr.Zero)Marshal.FreeHGlobal(descriptor);}
            thread=new System.Threading.Thread(()=>{try{using(var h=new SafeFileHandle(Read,false))using(var stream=new FileStream(h,FileAccess.Read)){var buffer=new byte[4096];int n;while((n=stream.Read(buffer,0,buffer.Length))>0){Bytes+=n;int keep=Math.Min(tail.Length,8192-n);byte[] next=new byte[keep+n];Buffer.BlockCopy(tail,tail.Length-keep,next,0,keep);Buffer.BlockCopy(buffer,0,next,keep,n);tail=next;}}}catch(Exception e){Error=e.Message;}});thread.IsBackground=true;thread.Start();
        }
        public void ParentWritesClosed(){if(Write!=IntPtr.Zero){CloseHandle(Write);Write=IntPtr.Zero;}if(Input!=IntPtr.Zero){CloseHandle(Input);Input=IntPtr.Zero;}}
        public string Finish(){ParentWritesClosed();Check(thread.Join(5000),"OUTPUT_PIPE_NOT_DRAINED");Check(Error==null,"OUTPUT_PIPE_ERROR");return Encoding.UTF8.GetString(tail);}
        public void Dispose(){ParentWritesClosed();if(Read!=IntPtr.Zero){CloseHandle(Read);Read=IntPtr.Zero;}if(thread!=null)thread.Join(1000);}
    }
    static void Observe(IntPtr job,Dictionary<uint,Observed> observed){foreach(uint id in Pids(job))if(!observed.ContainsKey(id)){var o=new Observed{pid=id};observed.Add(id,o);try{o.process=Process.GetProcessById((int)id);var retainedHandle=o.process.Handle;o.startTime=o.process.StartTime.ToUniversalTime().ToString("o");var name=new StringBuilder(32768);uint size=32768;Win(QueryFullProcessImageNameW(retainedHandle,0,name,ref size),"observed image");o.image=name.ToString();}catch{o.image="unavailable-at-query";}}}
    static List<uint> Pids(IntPtr job) {var result=new List<uint>();IntPtr b=Marshal.AllocHGlobal(4096);try{uint n;Win(QueryInformationJobObject(job,3,b,4096,out n),"job PIDs");int count=Marshal.ReadInt32(b,4);Check(count>=0&&count<128,"PROCESS_COUNT");for(int i=0;i<count;i++)result.Add((uint)Marshal.ReadIntPtr(b,8+i*IntPtr.Size).ToInt64());return result;}finally{Marshal.FreeHGlobal(b);} }
    static string JobName(string package){return "Local\\FleetV6Guard-"+package;}
    sealed class ExecutionLease : IDisposable {
        public FleetV6Ntfs.Lease Root;public SafeFileHandle Handle;
        public void Dispose(){if(Handle!=null)Handle.Dispose();if(Root!=null)Root.Dispose();}
    }
    static ExecutionLease ExecutionLock(Request q) {
        ValidateRoot(q);var lease=new ExecutionLease();
        try{lease.Root=new FleetV6Ntfs.Lease(q.root,q.root,false);
            lease.Handle=CreateFileW(Path.Combine(q.root,"execution.lock"),0xC0020080,0,IntPtr.Zero,4,0x02200000,IntPtr.Zero);
            Win(!lease.Handle.IsInvalid,"exclusive snapshot execution lock");FleetV6Ntfs.Info i;Win(GetFileInformationByHandle(lease.Handle,out i),"execution lock identity");Check((i.Attributes&0x410)==0&&i.Links==1,"EXECUTION_LOCK_TYPE");FleetV6Ntfs.AssertSecurity(lease.Handle,Sid,true);lease.Root.Verify();return lease;
        }catch{lease.Dispose();throw;}
    }
    static void RemoveOrphanProfile(Request q) {
        IntPtr job=OpenJobObjectW(4,false,JobName(Package(q.snapshotId)));
        if(job!=IntPtr.Zero){try{Check(Pids(job).Count==0,"EXECUTION_STILL_ACTIVE");}finally{CloseHandle(job);}}
        else Check(Marshal.GetLastWin32Error()==2,"JOB_QUERY_UNKNOWN");
        int hr=DeleteAppContainerProfile("FleetV6.Checked."+q.snapshotId);if(hr!=0)Marshal.ThrowExceptionForHR(hr);
    }
    public class ChildSpec {public string package,cwd,command,job;public string[] runtime;public long input,output,control;}
    static string EnvironmentBlock(string cwd,string exe) {
        string system=Environment.GetFolderPath(Environment.SpecialFolder.System),windows=Directory.GetParent(system).FullName;
        return "COMSPEC="+exe+"\0LOCALAPPDATA="+Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData)+"\0NODE_OPTIONS=--max-old-space-size=512\0PATH="+Path.GetDirectoryName(exe)+";"+system+"\0SystemRoot="+windows+"\0TEMP="+cwd+"\0TMP="+cwd+"\0USERPROFILE="+Environment.GetFolderPath(Environment.SpecialFolder.UserProfile)+"\0WINDIR="+windows+"\0\0";
    }
    static void ControlWrite(Stream stream,object record){byte[] bytes=Utf(Json.Serialize(record)+"\n");stream.Write(bytes,0,bytes.Length);stream.Flush();}
    public static void ChildDispatch(string encoded) {
        var q=Json.Deserialize<ChildSpec>(Encoding.UTF8.GetString(Convert.FromBase64String(encoded)));
        IntPtr attrs=IntPtr.Zero,psec=IntPtr.Zero,value=IntPtr.Zero,handles=IntPtr.Zero,env=IntPtr.Zero;PI pi=new PI();bool resumed=false;
        // This control handle is never inherited by the authored process, including
        // on PSEC versions which disregard a HANDLE_LIST. It is not a Job handle.
        Win(SetHandleInformation((IntPtr)q.control,1,0),"private control writer");
        using(var h=new SafeFileHandle((IntPtr)q.control,false))using(var control=new FileStream(h,FileAccess.Write))try {
            var ro=new List<string>(q.runtime);ro.Add(q.cwd);var deny=new List<string>();foreach(var drive in DriveInfo.GetDrives())deny.Add(drive.Name);
            var enumerate=new HashSet<string>(StringComparer.OrdinalIgnoreCase);enumerate.Add(Path.GetDirectoryName(q.runtime[0]));
            psec=FleetV6Psec.Create(ro.ToArray(),deny.ToArray(),new List<string>(enumerate).ToArray());
            IntPtr size=IntPtr.Zero;InitializeProcThreadAttributeList(IntPtr.Zero,2,0,ref size);attrs=Marshal.AllocHGlobal(size);Win(InitializeProcThreadAttributeList(attrs,2,0,ref size),"payload attributes");
            value=Marshal.AllocHGlobal(IntPtr.Size);Marshal.WriteIntPtr(value,psec);Win(UpdateProcThreadAttribute(attrs,0,(IntPtr)0x20023,value,(IntPtr)IntPtr.Size,IntPtr.Zero,IntPtr.Zero),"PSEC attribute");
            handles=Marshal.AllocHGlobal(2*IntPtr.Size);Marshal.WriteIntPtr(handles,0,(IntPtr)q.input);Marshal.WriteIntPtr(handles,IntPtr.Size,(IntPtr)q.output);Win(UpdateProcThreadAttribute(attrs,0,(IntPtr)0x20002,handles,(IntPtr)(2*IntPtr.Size),IntPtr.Zero,IntPtr.Zero),"payload stdio handles");
            string exe=Path.Combine(q.cwd,".fleet-runtime","cmd.exe");if(!File.Exists(exe))exe=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System),"cmd.exe");
            env=Marshal.StringToHGlobalUni(EnvironmentBlock(q.cwd,exe));var si=new SIX();si.si.cb=Marshal.SizeOf(si);si.si.flags=1|0x100;si.si.show=0;si.si.input=(IntPtr)q.input;si.si.output=si.si.error=(IntPtr)q.output;si.attributes=attrs;
            Win(CreateProcessW(exe,new StringBuilder("\""+exe+"\" /d /v:on /s /c \""+q.command+"\""),IntPtr.Zero,IntPtr.Zero,true,0x80000|0x400|0x4|0x08000000,env,q.cwd,ref si,out pi),"PSEC payload create");
            IntPtr ancestor=OpenJobObjectW(4,false,q.job);Win(ancestor!=IntPtr.Zero,"ancestor job query");bool member;
            try{member=Pids(ancestor).Contains(pi.pid);}finally{CloseHandle(ancestor);}
            Check(member,"ATOMIC_ANCESTOR_JOB_ASSIGNMENT"); // GUARD:atomic-ancestor-job
            IntPtr token=IntPtr.Zero,data=Marshal.AllocHGlobal(4096);int returned;string actualPackage;int count;var capabilitySids=new List<string>();
            try{Win(OpenProcessToken(pi.process,8,out token),"payload token");Win(GetTokenInformation(token,29,data,4096,out returned),"container token");Check(Marshal.ReadInt32(data)==1,"TOKEN_NOT_CONTAINER");
                Win(GetTokenInformation(token,1,data,4096,out returned),"payload user");Check(new SecurityIdentifier(Marshal.ReadIntPtr(data)).Value==Sid,"TOKEN_USER");
                Win(GetTokenInformation(token,31,data,4096,out returned),"PSEC package");actualPackage=new SecurityIdentifier(Marshal.ReadIntPtr(data)).Value;
                Win(GetTokenInformation(token,30,data,4096,out returned),"capabilities");count=Marshal.ReadInt32(data);Check(count>=0&&count<=32,"CAPABILITY_COUNT");for(int i=0;i<count;i++)capabilitySids.Add(new SecurityIdentifier(Marshal.ReadIntPtr(data,IntPtr.Size+i*(IntPtr.Size==8?16:8))).Value);
            }finally{if(token!=IntPtr.Zero)CloseHandle(token);Marshal.FreeHGlobal(data);}
            using(var process=Process.GetProcessById((int)pi.pid))ControlWrite(control,new {phase="started",pid=pi.pid,startTime=process.StartTime.ToUniversalTime().ToString("o"),image=exe,jobMember=member,actualPackageSid=actualPackage,capabilityCount=count,capabilitySids=capabilitySids,policySha256=FleetV6Psec.LastPolicyDigest});
            Win(ResumeThread(pi.thread)!=0xffffffff,"resume PSEC payload");resumed=true;
            uint wait=WaitForSingleObject(pi.process,35000);if(wait!=0)throw new InvalidOperationException("PSEC_PARENT_DEADLINE_MISSING");uint code;Win(GetExitCodeProcess(pi.process,out code),"payload exit");
            ControlWrite(control,new {phase="exit",exitCode=unchecked((int)code)});
            // The supervisor drains the entire job once this authenticated pipe
            // records root exit. No descendant owns the supervisor's job handle.
            System.Threading.Thread.Sleep(35000);
        }catch(Exception e){ControlWrite(control,new {phase="error",error=e.ToString()});throw;}
        finally{if(pi.process!=IntPtr.Zero){if(!resumed)TerminateProcess(pi.process,124);CloseHandle(pi.process);}if(pi.thread!=IntPtr.Zero)CloseHandle(pi.thread);
            if(attrs!=IntPtr.Zero){DeleteProcThreadAttributeList(attrs);Marshal.FreeHGlobal(attrs);}foreach(IntPtr p in new[]{value,handles,env})if(p!=IntPtr.Zero)Marshal.FreeHGlobal(p);
            if(psec!=IntPtr.Zero)FleetV6Psec.CloseProcessSecurityEnvironment(psec);}
    }
    static Dictionary<string,object> Phase(string text,string name){foreach(string line in text.Split('\n')){if(line.Length==0)continue;try{var r=Json.Deserialize<Dictionary<string,object>>(line);if((string)r["phase"]==name)return r;}catch{}}return null;}
    static object Execute(string package,string cwd,string command,int timeout,string[] runtime) {
        Check(timeout>=100&&timeout<=30000,"TIMEOUT");
        IntPtr attrs=IntPtr.Zero,env=IntPtr.Zero,job=IntPtr.Zero,handles=IntPtr.Zero,jobs=IntPtr.Zero;PI pi=new PI();bool assigned=false;OutputPipe output=null,control=null;
        var observed=new Dictionary<uint,Observed>();
        try {
            output=new OutputPipe(package);control=new OutputPipe(package);
            IntPtr size=IntPtr.Zero;InitializeProcThreadAttributeList(IntPtr.Zero,2,0,ref size);attrs=Marshal.AllocHGlobal(size);Win(InitializeProcThreadAttributeList(attrs,2,0,ref size),"supervisor attributes");
            handles=Marshal.AllocHGlobal(3*IntPtr.Size);Marshal.WriteIntPtr(handles,0,output.Input);Marshal.WriteIntPtr(handles,IntPtr.Size,output.Write);Marshal.WriteIntPtr(handles,2*IntPtr.Size,control.Write);
            Win(UpdateProcThreadAttribute(attrs,0,(IntPtr)0x20002,handles,(IntPtr)(3*IntPtr.Size),IntPtr.Zero,IntPtr.Zero),"broker bounded handle list");
            job=CreateJobObjectW(IntPtr.Zero,JobName(package));Win(job!=IntPtr.Zero,"create job");Check(Marshal.GetLastWin32Error()!=183,"JOB_ALREADY_EXISTS");
            var limits=new Extended();limits.basic.flags=0x2000|0x8|0x200;limits.basic.active=32;limits.jobMemory=(UIntPtr)(512u*1024*1024);
            Win(SetInformationJobObject(job,9,ref limits,Marshal.SizeOf(limits)),"job limits");
            jobs=Marshal.AllocHGlobal(IntPtr.Size);Marshal.WriteIntPtr(jobs,job);
            Win(UpdateProcThreadAttribute(attrs,0,(IntPtr)0x2000d,jobs,(IntPtr)IntPtr.Size,IntPtr.Zero,IntPtr.Zero),"atomic broker job-list attribute"); // GUARD:atomic-broker-job
            string exe=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System),"WindowsPowerShell","v1.0","powershell.exe");
            Check(BrokerScript!=null&&Path.IsPathRooted(BrokerScript)&&File.Exists(BrokerScript),"BROKER_SOURCE");
            var q=new ChildSpec{runtime=runtime,package=package,cwd=cwd,command=command,job=JobName(package),input=output.Input.ToInt64(),output=output.Write.ToInt64(),control=control.Write.ToInt64()};
            string args="\""+exe+"\" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File \""+BrokerScript+"\" -Child -Spec "+Convert.ToBase64String(Utf(Json.Serialize(q)));
            env=Marshal.StringToHGlobalUni(EnvironmentBlock(Path.GetTempPath(),exe));
            var si=new SIX();si.si.cb=Marshal.SizeOf(si);si.si.flags=1|0x100;si.si.show=0;si.si.input=output.Input;si.si.output=si.si.error=output.Write;si.attributes=attrs;
            Win(CreateProcessW(exe,new StringBuilder(args),IntPtr.Zero,IntPtr.Zero,true,0x80000|0x400|0x4|0x08000000,env,cwd,ref si,out pi),"trusted broker create");
            assigned=Pids(job).Contains(pi.pid);Check(assigned,"ATOMIC_JOB_ASSIGNMENT");output.ParentWritesClosed();control.ParentWritesClosed();
            Observe(job,observed);Win(ResumeThread(pi.thread)!=0xffffffff,"resume trusted broker");var clock=Stopwatch.StartNew();uint wait=258;Dictionary<string,object> finished=null,error=null;
            do {Observe(job,observed);finished=Phase(control.Text,"exit");error=Phase(control.Text,"error");if(finished!=null||error!=null)break;
                wait=WaitForSingleObject(pi.process,20);Check(wait!=0xffffffff,"WAIT_FAILED");
            }while(wait==258&&clock.ElapsedMilliseconds<timeout);
            Observe(job,observed);bool timedOut=finished==null&&error==null&&wait==258;int exit=finished!=null?Convert.ToInt32(finished["exitCode"]):timedOut?124:24;
            Win(TerminateJobObject(job,124),"drain entire exact job");var drain=Stopwatch.StartNew();while(Pids(job).Count>0&&drain.ElapsedMilliseconds<5000)System.Threading.Thread.Sleep(10);Check(Pids(job).Count==0,"JOB_NOT_EMPTY");
            foreach(var o in observed.Values)if(o.process!=null){try{o.exited=o.process.HasExited;if(o.exited)o.exitCode=o.process.ExitCode;}catch{}}
            string outputTail=output.Finish(),controlText=control.Finish();var started=Phase(controlText,"started");
            Check(started!=null||timedOut,"PAYLOAD_START_FAILED:"+controlText+":"+outputTail);
            return new {exitCode=exit,timedOut=timedOut,rootPid=started==null?0:Convert.ToUInt32(started["pid"]),brokerPid=pi.pid,processes=observed.Values,remaining=0,userSid=Sid,packageSid=package,isolation="PSEC-1.1",launch=started,control=controlText,outputTail=outputTail,outputBytes=output.Bytes,boundary="PSEC native deny policy; checked view RX; explicit runtime; atomic ancestor job; no inherited job/control handle in authored payload; EOF/stdout only; environment allowlist; 512MiB job commit cap"};
        }finally{
            if(pi.process!=IntPtr.Zero){if(assigned)TerminateJobObject(job,124);else TerminateProcess(pi.process,124);WaitForSingleObject(pi.process,5000);CloseHandle(pi.process);}if(pi.thread!=IntPtr.Zero)CloseHandle(pi.thread);if(job!=IntPtr.Zero)CloseHandle(job);
            if(attrs!=IntPtr.Zero){DeleteProcThreadAttributeList(attrs);Marshal.FreeHGlobal(attrs);}foreach(IntPtr p in new[]{env,handles,jobs})if(p!=IntPtr.Zero)Marshal.FreeHGlobal(p);
            if(output!=null)output.Dispose();if(control!=null)control.Dispose();foreach(var o in observed.Values)if(o.process!=null)o.process.Dispose();
        }
    }

    static object WithProfile(string id,string cwd,string command,int timeout,string[] runtime) {
        string name="FleetV6.Checked."+id;IntPtr p;int hr=CreateAppContainerProfile(name,name,"Ephemeral checked-view contract guard",IntPtr.Zero,0,out p);
        // Existing profiles are never adopted or deleted: they could be another
        // active execution. Exclusive profile creation serializes this snapshot.
        if(hr!=0)Marshal.ThrowExceptionForHR(hr);string package=new SecurityIdentifier(p).Value;FreeSid(p);
        try {Check(package==Package(id),"PROFILE_SID");return Execute(package,cwd,command,timeout,runtime);}
        finally {int deleted=DeleteAppContainerProfile(name);if(deleted!=0)Marshal.ThrowExceptionForHR(deleted);}
    }
    public static string Dispatch(string input) {
        var q=Json.Deserialize<Request>(input);Check(Environment.OSVersion.Platform==PlatformID.Win32NT,"PLATFORM");
        if(q.operation=="probe")return Json.Serialize(WithProfile(Guid.NewGuid().ToString("N"),Environment.GetFolderPath(Environment.SpecialFolder.System),"exit /b 0",5000,RuntimePaths(q.runtimeSource)));
        if(q.operation=="capture")return Json.Serialize(Capture(q));
        if(q.operation=="run") {using(var execution=ExecutionLock(q))using(var verified=new Verified(q,false)){
            Check(!String.IsNullOrWhiteSpace(q.command),"COMMAND");
            var result=Json.Deserialize<Dictionary<string,object>>(Json.Serialize(WithProfile(q.snapshotId,Path.Combine(q.root,"view"),q.command,q.timeoutMs,RuntimePaths(q.runtimeSource))));
            result["profileName"]="FleetV6.Checked."+q.snapshotId;result["profileDeleted"]=true;
            try{verified.Verify();result["viewVerified"]=true;}catch(Exception e){result["payloadExitCode"]=result["exitCode"];result["exitCode"]=24;result["viewVerified"]=false;result["viewVerificationError"]=e.Message;}
            return Json.Serialize(result);
        }}
        if(q.operation=="cleanup") {
            // An incomplete or changed view is retained for diagnosis. Never recurse
            // on arbitrary paths; deletion uses exact verified NTFS handles only.
            using(var execution=ExecutionLock(q))using(var verified=new Verified(q,true)) {RemoveOrphanProfile(q);for(int i=verified.Pins.Count-1;i>=0;i--){verified.Pins[i].Delete();verified.Pins[i].Dispose();}verified.Pins.Clear();}
            // Captures/identity/manifest remain durable; ready is revoked by exact handle.
            using(var ready=new Pin(Path.Combine(q.root,"view.ready"),false,null,true))ready.Delete();
            return Json.Serialize(new {cleaned=true,capturesRetained=true});
        }
        throw new InvalidOperationException("unknown Windows guard operation");
    }
}
