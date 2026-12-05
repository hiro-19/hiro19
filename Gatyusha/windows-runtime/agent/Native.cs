using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using Microsoft.Win32;

namespace Gatyusha.Windows;

internal static class Native
{
    [DllImport("user32.dll")] internal static extern nint GetForegroundWindow();
    [DllImport("user32.dll")] internal static extern bool SetForegroundWindow(nint hWnd);
    [DllImport("user32.dll")] internal static extern uint GetWindowThreadProcessId(nint hWnd, out uint processId);
    [DllImport("user32.dll")] internal static extern bool GetWindowRect(nint hWnd, out RECT rect);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] internal static extern int GetWindowText(nint hWnd, StringBuilder text, int length);
    [DllImport("user32.dll")] internal static extern bool EnumWindows(EnumWindowProc callback, nint parameter);
    [DllImport("user32.dll")] internal static extern bool IsWindowVisible(nint hwnd);
    internal delegate bool EnumWindowProc(nint hwnd, nint parameter);
    [DllImport("user32.dll")] internal static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] internal static extern uint SendInput(uint count, INPUT[] inputs, int size);
    [DllImport("user32.dll", SetLastError = true)] static extern nint OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll")] static extern bool CloseDesktop(nint desktop);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool GetUserObjectInformation(nint handle, int index, StringBuilder value, int length, out uint needed);
    [DllImport("user32.dll")] internal static extern bool SetProcessDpiAwarenessContext(nint value);
    [DllImport("ntdll.dll")] static extern int NtQuerySystemInformation(int informationClass, nint information, uint length, out uint returned);
    [DllImport("wtsapi32.dll",SetLastError=true)]static extern bool WTSQuerySessionInformation(nint server,int session,int information,out nint buffer,out uint bytes);
    [DllImport("wtsapi32.dll")]static extern void WTSFreeMemory(nint buffer);
    internal static bool IsSessionActive(int session){if(!WTSQuerySessionInformation(0,session,8,out var buffer,out _))return false;try{return Marshal.ReadInt32(buffer)==0;}finally{WTSFreeMemory(buffer);}}
    [StructLayout(LayoutKind.Sequential)] internal struct RECT { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] internal struct INPUT { public uint type; public InputUnion data; }
    [StructLayout(LayoutKind.Explicit)] internal struct InputUnion { [FieldOffset(0)] public MOUSEINPUT mouse; [FieldOffset(0)] public KEYBDINPUT keyboard; }
    [StructLayout(LayoutKind.Sequential)] internal struct MOUSEINPUT { public int dx, dy; public uint mouseData, dwFlags, time; public nuint dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)] internal struct KEYBDINPUT { public ushort wVk, wScan; public uint dwFlags, time; public nuint dwExtraInfo; }
    const nuint InputTag = 0x5641434B;
    internal static string Fingerprint() { var guid = Registry.GetValue(@"HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Cryptography", "MachineGuid", "")?.ToString() ?? ""; return Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(guid + "\0" + WindowsIdentity.GetCurrent().User?.Value))); }
    static readonly Lazy<BootIdentity> bootIdentity = new(() => BootIdentity.Read(NtQuerySystemInformation));
    internal static BootIdentity BootIdentityInfo => bootIdentity.Value;
    internal static string BootId() => BootIdentityInfo.Id;
    internal static (string id, bool interactive, bool locked) Desktop() { var session = Process.GetCurrentProcess().SessionId; var h = OpenInputDesktop(0, false, 1); var name = new StringBuilder(256); var ready = h != 0&&IsSessionActive(session); try { if (ready) ready = GetUserObjectInformation(h, 2, name, 512, out _); } finally { if (h != 0) CloseDesktop(h); } var sid = WindowsIdentity.GetCurrent().User?.Value ?? "unknown"; return ($"{session}:{sid}", Environment.UserInteractive && session != 0, !ready || !name.ToString().Equals("Default", StringComparison.OrdinalIgnoreCase)); }
    internal static string Title(nint h) { var s = new StringBuilder(4096); GetWindowText(h, s, s.Capacity); return s.ToString(); }
    internal static List<object> Windows() { var result = new List<object>(); EnumWindows((h, _) => { if (!IsWindowVisible(h)) return true; GetWindowThreadProcessId(h, out var pid); GetWindowRect(h, out var r); result.Add(new { hwnd = h.ToInt64().ToString(), pid, title = Title(h), bounds = new { x = r.Left, y = r.Top, width = r.Right - r.Left, height = r.Bottom - r.Top }, foreground = h == GetForegroundWindow() }); return result.Count < 200; }, 0); return result; }
    internal static void Input(INPUT input) { if (SendInput(1, [input], Marshal.SizeOf<INPUT>()) != 1) throw new InvalidOperationException("INPUT_DENIED: 检查桌面锁定、UAC或目标权限"); }
    internal static void Key(ushort key, bool up = false) => Input(new INPUT { type = 1, data = new InputUnion { keyboard = new KEYBDINPUT { wVk = key, dwFlags = up ? 2u : 0, dwExtraInfo = InputTag } } });
    internal static void Text(string text, Func<bool>? allowed = null)
    {
        for(var offset=0;offset<text.Length;offset+=32)
        {
            if(allowed!=null&&!allowed())throw new InvalidOperationException("CONTROL_REVOKED: 人工控制权已失效");
            var length=Math.Min(32,text.Length-offset);var inputs=new INPUT[length*2];
            for(var i=0;i<length;i++)for(var up=0;up<2;up++)inputs[i*2+up]=new INPUT {type=1,data=new InputUnion {keyboard=new KEYBDINPUT {wScan=text[offset+i],dwFlags=4u|(up==1?2u:0u),dwExtraInfo=InputTag}}};
            if(SendInput((uint)inputs.Length,inputs,Marshal.SizeOf<INPUT>())!=inputs.Length)throw new InvalidOperationException("INPUT_DENIED: 检查桌面锁定、UAC或目标权限");
        }
    }
    internal static void Mouse(uint flags, uint data = 0) => Input(new INPUT { type = 0, data = new InputUnion { mouse = new MOUSEINPUT { dwFlags = flags, mouseData = data, dwExtraInfo = InputTag } } });
    internal static void ReleaseInputs() { try { Mouse(4); Mouse(16); foreach (var k in new ushort[] { 16, 17, 18, 91, 92 }) Key(k, true); } catch { } }
    internal static byte[] Protect(byte[] value, bool decrypt = false) { var input = new DATA_BLOB { Length = value.Length }; input.Data = Marshal.AllocHGlobal(value.Length); Marshal.Copy(value, 0, input.Data, value.Length); DATA_BLOB output = default; try { var ok = decrypt ? CryptUnprotectData(ref input, 0, 0, 0, 0, 1, out output) : CryptProtectData(ref input, "Gatyusha Windows Connector", 0, 0, 0, 1, out output); if (!ok) throw new InvalidOperationException("CREDENTIAL_PROTECTION_FAILED"); var bytes = new byte[output.Length]; Marshal.Copy(output.Data, bytes, 0, bytes.Length); return bytes; } finally { Marshal.FreeHGlobal(input.Data); if (output.Data != 0) LocalFree(output.Data); } }
    [StructLayout(LayoutKind.Sequential)] struct DATA_BLOB { public int Length; public nint Data; }
    [DllImport("crypt32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CryptProtectData(ref DATA_BLOB input, string description, nint entropy, nint reserved, nint prompt, uint flags, out DATA_BLOB output);
    [DllImport("crypt32.dll", SetLastError = true)] static extern bool CryptUnprotectData(ref DATA_BLOB input, nint description, nint entropy, nint reserved, nint prompt, uint flags, out DATA_BLOB output);
    [DllImport("kernel32.dll")] static extern nint LocalFree(nint pointer);
}
