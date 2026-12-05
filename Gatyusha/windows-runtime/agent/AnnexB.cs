namespace Gatyusha.Windows;

/// <summary>Bounded Annex-B framing; x264 emits one AUD per captured desktop frame.</summary>
internal sealed class AnnexB
{
    readonly List<byte> pending = new();
    readonly List<byte[]> current = new();
    internal static int Prefix(ReadOnlySpan<byte> bytes, int at) =>
        at + 3 < bytes.Length && bytes[at] == 0 && bytes[at + 1] == 0 && bytes[at + 2] == 0 && bytes[at + 3] == 1 ? 4 :
        at + 2 < bytes.Length && bytes[at] == 0 && bytes[at + 1] == 0 && bytes[at + 2] == 1 ? 3 : 0;
    static int Find(byte[] bytes, int from)
    {
        for (var i = from; i < bytes.Length - 2; i++) if (Prefix(bytes, i) > 0) return i;
        return -1;
    }
    internal static IEnumerable<byte[]> Nals(byte[] bytes)
    {
        var at = Find(bytes, 0);
        while (at >= 0)
        {
            var next = Find(bytes, at + Prefix(bytes, at));
            yield return bytes[at..(next < 0 ? bytes.Length : next)];
            at = next;
        }
    }
    internal static int Type(byte[] nal) => nal.Length > Prefix(nal, 0) ? nal[Prefix(nal, 0)] & 31 : -1;
    void Accept(byte[] nal, List<byte[]> result)
    {
        if (Type(nal) == 9 && current.Count > 0) Emit(result);
        current.Add(nal);
        if (current.Sum(n => n.Length) > 3 * 1024 * 1024) throw new InvalidOperationException("VIDEO_FRAME_TOO_LARGE");
    }
    void Emit(List<byte[]> result)
    {
        if (current.Any(n => Type(n) is >= 1 and <= 5)) result.Add(current.SelectMany(n => n).ToArray());
        current.Clear();
    }
    internal List<byte[]> Push(ReadOnlySpan<byte> bytes, bool final = false)
    {
        pending.AddRange(bytes.ToArray());
        if (pending.Count > 4 * 1024 * 1024) throw new InvalidOperationException("VIDEO_BUFFER_TOO_LARGE");
        var result = new List<byte[]>();
        while (true)
        {
            var data = pending.ToArray(); var first = Find(data, 0);
            if (first < 0) break;
            var next = Find(data, first + Prefix(data, first));
            if (next < 0) break;
            Accept(data[first..next], result); pending.RemoveRange(0, next);
        }
        if (final)
        {
            var data = pending.ToArray(); var first = Find(data, 0);
            if (first >= 0) Accept(data[first..], result);
            pending.Clear(); Emit(result);
        }
        return result;
    }
}
