using System.Globalization;
using System.Runtime.InteropServices;

namespace Gatyusha.Windows;

internal readonly record struct BootIdentity(string Id, string Source, string? Warning)
{
    internal delegate int Query(int informationClass, nint buffer, uint length, out uint returned);
    const int LengthMismatch = unchecked((int)0xc0000004);
    const int BufferTooSmall = unchecked((int)0xc0000023);

    // Windows requires the information class's exact buffer length on some releases.
    // Ask for that length instead of assuming an oversized buffer is accepted.
    internal static BootIdentity Read(Query query)
    {
        try
        {
            var status = query(3, 0, 0, out var length);
            // Some Windows builds return success with no size for the empty probe.
            if (length == 0 && (status == LengthMismatch || status == 0)) length = 48;
            for (var attempt = 0; attempt < 3 && length is >= 8 and <= 65536; attempt++)
            {
                var buffer = Marshal.AllocHGlobal(checked((int)length));
                try
                {
                    status = query(3, buffer, length, out var returned);
                    if (status == 0 && (returned == 0 || returned >= 8))
                    {
                        var boot = Marshal.ReadInt64(buffer);
                        if (boot > 0)
                            return new(boot.ToString(CultureInfo.InvariantCulture), "windows_boot_time", null);
                        return Fallback("INVALID_BOOT_TIME");
                    }
                    if ((status == LengthMismatch || status == BufferTooSmall) && returned != length)
                    {
                        length = returned;
                        continue;
                    }
                    break;
                }
                finally { Marshal.FreeHGlobal(buffer); }
            }
            return Fallback("NTSTATUS_" + unchecked((uint)status).ToString("X8"));
        }
        catch (Exception ex) when (ex is DllNotFoundException or EntryPointNotFoundException or BadImageFormatException)
        {
            return Fallback(ex.GetType().Name);
        }
    }

    // If the OS denies the query, keep connecting with a cached process identity.
    // A connector restart then conservatively forces the server to recheck retained tasks.
    static BootIdentity Fallback(string reason) => new("connector:" + Guid.NewGuid(), "connector_instance", reason);
}
