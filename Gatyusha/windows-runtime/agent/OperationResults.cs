using System.Text.Json.Nodes;
namespace Gatyusha.Windows;

internal static class OperationResults
{
    internal static void Complete(JsonObject record, JsonObject result)
    {
        // Validate before attaching a result to the shared persistent ledger.
        // An invalid read result must not break every subsequent control command.
        var valid = JsonNode.Parse(result.ToJsonString())!.AsObject();
        record["state"] = valid["reason"]?.ToString() == "UNKNOWN_OUTCOME" ? "unknown_outcome" : valid["ok"]?.GetValue<bool>() == true ? "succeeded" : "failed";
        record["result"] = valid;
    }
}
