using System;using System.IO;using System.Text;using System.Runtime.InteropServices;
// Fixed PSEC 1.1 wire contract from Microsoft MXC c66201839d63cae2239db5e92f1f1d6076cf5181.
public static class FleetV6Psec {
 public static string LastPolicyDigest;
 [DllImport("C:\\Windows\\System32\\processmodel.dll")] static extern int QueryProcessSecurityEnvironmentSupport(out ulong flags);
 [DllImport("C:\\Windows\\System32\\processmodel.dll")] static extern int IsProcessSecurityEnvironmentVersionSupported(uint major,out byte available,out uint minor);
 [DllImport("C:\\Windows\\System32\\processmodel.dll")] static extern int CreateProcessSecurityEnvironment(byte[] spec,uint size,uint flags,out IntPtr environment);
 [DllImport("C:\\Windows\\System32\\processmodel.dll")] public static extern void CloseProcessSecurityEnvironment(IntPtr environment);
 public static IntPtr Create(string[] readOnly,string[] deny,string[] enumerate) {
  ulong flags;byte available;uint minor;
  int hr=QueryProcessSecurityEnvironmentSupport(out flags);if(hr!=0)Marshal.ThrowExceptionForHR(hr);
  hr=IsProcessSecurityEnvironmentVersionSupported(1,out available,out minor);if(hr!=0)Marshal.ThrowExceptionForHR(hr);
  if(available==0||minor<1||(flags&13)!=13)throw new InvalidOperationException("PSEC_REQUIRED_SUPPORT_UNAVAILABLE");
  var w=new Wire();byte[] spec=w.Policy(readOnly,deny,enumerate);using(var sha=System.Security.Cryptography.SHA256.Create())LastPolicyDigest=BitConverter.ToString(sha.ComputeHash(spec)).Replace("-", "").ToLowerInvariant();IntPtr result;
  hr=CreateProcessSecurityEnvironment(spec,(uint)spec.Length,0,out result);if(hr!=0)Marshal.ThrowExceptionForHR(hr);
  if(result==IntPtr.Zero)throw new InvalidOperationException("PSEC_NULL_ENVIRONMENT");return result;
 }
 sealed class Wire {
  byte[] b=new byte[65536];int at=8;
  int Alloc(int n,int align){at=(at+align-1)/align*align;int p=at;at+=n;if(at>b.Length)throw new InvalidOperationException("PSEC_POLICY_SIZE");return p;}
  void U16(int p,int x){Buffer.BlockCopy(BitConverter.GetBytes((ushort)x),0,b,p,2);}void U32(int p,int x){Buffer.BlockCopy(BitConverter.GetBytes(x),0,b,p,4);}
  int Table(int[] fields,int size,int align){int v=Alloc(4+2*fields.Length,2);U16(v,4+2*fields.Length);U16(v+2,size);for(int i=0;i<fields.Length;i++)U16(v+4+2*i,fields[i]);int t=Alloc(size,align);U32(t,t-v);return t;}
  void Ptr(int p,int target){U32(p,target-p);}int String(string s){byte[] text=Encoding.UTF8.GetBytes(s);int p=Alloc(5+text.Length,4);U32(p,text.Length);Buffer.BlockCopy(text,0,b,p+4,text.Length);return p;}
  int Strings(string[] list){int p=Alloc(4+4*list.Length,4);U32(p,list.Length);for(int i=0;i<list.Length;i++)Ptr(p+4+4*i,String(list[i]));return p;}
  public byte[] Policy(string[] ro,string[] deny,string[] enumerate){int r=Table(new[]{4,0,12,16,24,28,32,36,40},48,8);U32(0,r);Buffer.BlockCopy(Encoding.ASCII.GetBytes("PSEC"),0,b,4,4);U16(r+4,1);U16(r+6,1);U32(r+16,0x2ff);
   Ptr(r+24,Strings(new string[0]));Ptr(r+28,Strings(ro));Ptr(r+32,Strings(deny));Ptr(r+40,Strings(enumerate));int network=Table(new[]{0,4,0,8},12,4);Ptr(r+36,network);Ptr(network+4,Table(new[]{0,0,0},4,4));Ptr(network+8,Table(new[]{0,0},4,4));var result=new byte[at];Buffer.BlockCopy(b,0,result,0,at);return result;
  }
 }
}
