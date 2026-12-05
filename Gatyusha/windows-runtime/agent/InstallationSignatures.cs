using System.Text.Json.Nodes;
namespace Gatyusha.Windows;

internal static class InstallationSignatures
{
    internal static bool SamePublisher(JsonObject app,JsonObject uninstaller) {
        var publisher=app["publisher"]?.ToString();
        return app["signature"]?.ToString()=="Valid" && uninstaller["signature"]?.ToString()=="Valid" && !string.IsNullOrWhiteSpace(publisher) && publisher==uninstaller["publisher"]?.ToString();
    }
}
