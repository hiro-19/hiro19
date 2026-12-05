using System.Text.Json;
using System.Text.Json.Nodes;
namespace Gatyusha.Windows;

internal sealed class State
{
    internal readonly string Root;
    internal JsonObject Value;
    readonly SemaphoreSlim sync = new(1, 1);
    internal State(string root) { Root = Path.GetFullPath(root); Directory.CreateDirectory(Root); var file = Path.Combine(Root, "ledger.json"); Value = File.Exists(file) ? JsonNode.Parse(File.ReadAllText(file))!.AsObject() : new JsonObject { ["version"] = 1, ["environments"] = new JsonObject(), ["operations"] = new JsonObject() }; }
    internal JsonObject Environments => Value["environments"]!.AsObject();
    internal JsonObject Operations => Value["operations"]!.AsObject();
    internal async Task Save() { await sync.WaitAsync(); try { var file = Path.Combine(Root, "ledger.json"); var temp = file + ".tmp"; await using (var stream = new FileStream(temp, FileMode.Create, FileAccess.Write, FileShare.None, 8192, FileOptions.WriteThrough)) { await JsonSerializer.SerializeAsync(stream, Value); stream.Flush(true); } File.Move(temp, file, true); } finally { sync.Release(); } }
    internal static async Task SaveConfig(string file, JsonObject config) { Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(file))!); var protectedBytes = Native.Protect(JsonSerializer.SerializeToUtf8Bytes(config)); await File.WriteAllBytesAsync(file + ".tmp", protectedBytes); File.Move(file + ".tmp", file, true); }
    internal static JsonObject Config(string file) => JsonNode.Parse(Native.Protect(File.ReadAllBytes(file), true))!.AsObject();
    internal static string String(JsonNode? o, string key, string fallback = "") => o?[key]?.ToString() ?? fallback;
    internal static bool Bool(JsonNode? o, string key) => o?[key]?.GetValue<bool>() == true;
}
