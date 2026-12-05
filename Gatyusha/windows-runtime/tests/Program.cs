using System.Runtime.InteropServices;
using Gatyusha.Windows;

const int mismatch = unchecked((int)0xc0000004);
const int denied = unchecked((int)0xc0000022);
var count = 0;
void Check(bool condition, string message)
{
    if (!condition) throw new Exception(message);
    count++;
}

var lengths = new List<uint>();
int StrictWindowsQuery(int info, nint buffer, uint length, out uint returned)
{
    Check(info == 3, "query the Windows boot-time information class");
    lengths.Add(length);
    returned = 48;
    if (length != 48) return mismatch;
    Marshal.WriteInt64(buffer, 134000000000000000);
    return 0;
}
var native = BootIdentity.Read(StrictWindowsQuery);
Check(lengths.SequenceEqual(new uint[] { 0, 48 }), "retry with the exact OS-reported size, not 128 bytes");
Check(native.Id == "134000000000000000" && native.Source == "windows_boot_time", "read boot time on successful query");
Check(native.Warning is null, "normal boot query does not warn");
int EmptyProbe(int info, nint buffer, uint length, out uint returned)
{
    returned = 0;
    if (length == 0) return 0;
    Check(length == 48, "empty successful probe uses the Windows time-of-day structure size");
    Marshal.WriteInt64(buffer, 134000000000000002);
    return 0;
}
Check(BootIdentity.Read(EmptyProbe).Id == "134000000000000002", "empty size probes must still query boot time");

var rejectedCalls = 0;
int Rejected(int info, nint buffer, uint length, out uint returned)
{
    rejectedCalls++;
    returned = 0;
    return denied;
}
var cached = new Lazy<BootIdentity>(() => BootIdentity.Read(Rejected));
Check(cached.Value.Id.StartsWith("connector:"), "denied query must not block connection");
Check(cached.Value.Id == cached.Value.Id && rejectedCalls == 1, "fallback remains stable across heartbeats and reconnects");
Check(cached.Value.Warning == "NTSTATUS_C0000022", "retain diagnostic status");
Check(BootIdentity.Read(Rejected).Id != cached.Value.Id, "new connector process forces retained-task recovery");

int ChangingLength(int info, nint buffer, uint length, out uint returned)
{
    returned = length == 0 ? 48u : 64u;
    if (length != 64) return mismatch;
    Marshal.WriteInt64(buffer, 134000000000000001);
    return 0;
}
Check(BootIdentity.Read(ChangingLength).Id == "134000000000000001", "handle a changing OS-reported size");
int InvalidLength(int info, nint buffer, uint length, out uint returned)
{
    returned = uint.MaxValue;
    return mismatch;
}
Check(BootIdentity.Read(InvalidLength).Source == "connector_instance", "reject unreasonable allocation sizes");
Console.WriteLine($"Boot identity regression checks passed: {count}");

byte[] Nal(byte type, params byte[] payload) => new byte[] {0,0,0,1,type}.Concat(payload).ToArray();
var stream = Nal(9,0xf0).Concat(Nal(7,1,2)).Concat(Nal(8,3)).Concat(Nal(5,4,5)).Concat(Nal(9,0xf0)).Concat(Nal(1,6)).ToArray();
var parser=new AnnexB();var frames=new List<byte[]>();
foreach(var b in stream) frames.AddRange(parser.Push(new[]{b}));
frames.AddRange(parser.Push(Array.Empty<byte>(),true));
Check(frames.Count==2,"fragmented Annex-B produces exactly two access units");
Check(AnnexB.Nals(frames[0]).Select(AnnexB.Type).SequenceEqual(new[]{9,7,8,5}),"first frame retains SPS, PPS and IDR");
Check(AnnexB.Nals(frames[1]).Select(AnnexB.Type).SequenceEqual(new[]{9,1}),"subsequent frame has its own AUD and P slice");
var mixed=new byte[]{0,0,1,0x67,1,0,0,0,1,0x68,2};
Check(AnnexB.Nals(mixed).Select(AnnexB.Type).SequenceEqual(new[]{7,8}),"accept both Annex-B start code sizes");
var bounded=false;try{new AnnexB().Push(new byte[4*1024*1024+1]);}catch(InvalidOperationException){bounded=true;}
Check(bounded,"reject unbounded encoder output");
Console.WriteLine($"Windows regression checks passed: {count}");

var attempts=0;
await OwnedWorkspace.Delete("owned",CancellationToken.None,_=>{attempts++;if(attempts<3)throw new IOException("image still mapped");});
Check(attempts==3,"cleanup retries transient image release after process exit");
using(var stopped=new CancellationTokenSource()) { stopped.Cancel();var cancelled=false;try{await OwnedWorkspace.Delete("owned",stopped.Token,_=>throw new Exception("must not delete"));}catch(OperationCanceledException){cancelled=true;}Check(cancelled,"cancelled cleanup never removes files");}
Console.WriteLine($"All Windows regression checks passed: {count}");


var observation = new System.Text.Json.Nodes.JsonObject { ["ok"] = true, ["nodes"] = new System.Text.Json.Nodes.JsonArray() };
foreach (var b in new[] { (double.PositiveInfinity,double.PositiveInfinity,double.NegativeInfinity,double.NegativeInfinity), (double.NaN,0d,1d,1d),(0d,0d,double.PositiveInfinity,1d),(0d,0d,0d,0d) }) {
 var bounds=DesktopBounds.Describe(b.Item1,b.Item2,b.Item3,b.Item4);Check(bounds==null,"invalid/empty UIA coordinates stay unavailable");
 observation["nodes"]!.AsArray().Add(new System.Text.Json.Nodes.JsonObject { ["name"]="hidden installer control",["bounds"]=bounds });
}
Check(DesktopBounds.Describe(-1920,0,1920,1080) != null,"negative monitor origins are valid");
var ledger=new System.Text.Json.Nodes.JsonObject();var read=new System.Text.Json.Nodes.JsonObject();ledger["read"]=read;OperationResults.Complete(read,observation);Check(ledger.ToJsonString().Contains("hidden installer control"),"hidden control labels serialize without poisoning the ledger");
var invalid=new System.Text.Json.Nodes.JsonObject { ["ok"]=true,["bounds"]=double.PositiveInfinity };var rejected=false;try { OperationResults.Complete(read,invalid); } catch(ArgumentException){rejected=true;}Check(rejected,"reject nonfinite operation results before changing the ledger");
var control=new System.Text.Json.Nodes.JsonObject();ledger["control"]=control;OperationResults.Complete(control,new System.Text.Json.Nodes.JsonObject { ["ok"]=true,["control_owner"]="human" });Check(control["state"]!.ToString()=="succeeded" && ledger.ToJsonString().Length>0,"control confirmation and ledger serialization still work after rejected geometry");
Console.WriteLine($"All Windows regression checks passed: {count}");

var appSignature=new System.Text.Json.Nodes.JsonObject { ["signature"]="Valid",["publisher"]="CN=Owned vendor, SERIALNUMBER=company-id",["thumbprint"]="new-certificate" };
var uninstallSignature=new System.Text.Json.Nodes.JsonObject { ["signature"]="Valid",["publisher"]="CN=Owned vendor, SERIALNUMBER=company-id",["thumbprint"]="previous-certificate" };
Check(InstallationSignatures.SamePublisher(appSignature,uninstallSignature),"valid certificates rotated by the same publisher can identify a launcher beside its versioned install");
uninstallSignature["signature"]="HashMismatch";Check(!InstallationSignatures.SamePublisher(appSignature,uninstallSignature),"modified binaries must not inherit launcher authorization");
uninstallSignature["signature"]="Valid";uninstallSignature["publisher"]="CN=Different vendor";Check(!InstallationSignatures.SamePublisher(appSignature,uninstallSignature),"another valid signer must not inherit task ownership");
appSignature["publisher"]="";uninstallSignature["publisher"]="";Check(!InstallationSignatures.SamePublisher(appSignature,uninstallSignature),"missing signer identities do not match");
Console.WriteLine($"All Windows regression checks passed: {count}");
