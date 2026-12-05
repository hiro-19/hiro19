using System.Text.Json.Nodes;
namespace Gatyusha.Windows;

internal static class DesktopBounds
{
    // UI Automation uses Rect.Empty (infinite coordinates) for hidden controls.
    // Keep the control's text, but never serialize or click invalid geometry.
    internal static JsonObject? Describe(double x, double y, double width, double height)
    {
        if (!double.IsFinite(x) || !double.IsFinite(y) || !double.IsFinite(width) || !double.IsFinite(height) || width <= 0 || height <= 0 || !double.IsFinite(x + width) || !double.IsFinite(y + height)) return null;
        return new JsonObject { ["x"] = x, ["y"] = y, ["width"] = width, ["height"] = height };
    }
}
