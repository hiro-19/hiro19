using System.Text;
using System.Text.Json.Nodes;

namespace Gatyusha.Windows;

internal static class DesktopWorkerHost
{
    internal static int Run()
    {
        Console.InputEncoding = new UTF8Encoding(false); Console.OutputEncoding = new UTF8Encoding(false);
        var desktop = new Desktop();
        for (;;)
        {
            var line = Console.ReadLine(); if (line == null) return 0;
            var request = JsonNode.Parse(line)!.AsObject();
            var kind = State.String(request, "kind"); JsonObject result;
            try
            {
                var env = request["environment"]!.AsObject(); var payload = request["payload"]!.AsObject();
                result = kind == "observe" ? new JsonObject { ["ok"] = true, ["snapshot"] = desktop.Observe(env, CancellationToken.None) }
                    : kind == "action" ? desktop.Action(env, payload, State.Bool(request, "human"), CancellationToken.None).GetAwaiter().GetResult()
                    : throw new InvalidOperationException("UNSUPPORTED_DESKTOP_COMMAND");
            }
            catch (Exception e)
            {
                result = new JsonObject { ["ok"] = false, ["reason"] = e.Message.Split(':')[0], ["detail"] = e.Message.Length > 2000 ? e.Message[..2000] : e.Message };
            }
            Console.WriteLine(new JsonObject { ["id"] = request["id"]?.DeepClone(), ["result"] = result }.ToJsonString());
        }
    }
}
