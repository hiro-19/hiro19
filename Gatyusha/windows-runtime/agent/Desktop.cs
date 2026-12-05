using System.Collections.Concurrent;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Text.Json.Nodes;
using System.Windows.Automation;
namespace Gatyusha.Windows;

internal sealed class Desktop
{
    readonly ConcurrentDictionary<string, Dictionary<string, AutomationElement>> snapshots = new();
    readonly ConcurrentDictionary<string, (nint hwnd, Rectangle bounds, Rectangle screen)> geometry = new();
    internal static object Descriptor() { var d = Native.Desktop(); return new { id = d.id, interactive = d.interactive, locked = d.locked, bounds = new { x = SystemInformation.VirtualScreen.X, y = SystemInformation.VirtualScreen.Y, width = SystemInformation.VirtualScreen.Width, height = SystemInformation.VirtualScreen.Height }, monitors = Screen.AllScreens.Select(s => new { name = s.DeviceName, x = s.Bounds.X, y = s.Bounds.Y, width = s.Bounds.Width, height = s.Bounds.Height }) }; }
    internal static byte[] Capture(bool jpeg = true) { var d = Native.Desktop(); if (d.locked || !d.interactive) throw new InvalidOperationException("DESKTOP_LOCKED"); var b = SystemInformation.VirtualScreen; if (b.Width < 16 || b.Height < 16 || b.Width > 16384 || b.Height > 16384) throw new InvalidOperationException("DISPLAY_SIZE_UNSUPPORTED"); using var image = new Bitmap(b.Width, b.Height, PixelFormat.Format24bppRgb); using (var g = Graphics.FromImage(image)) g.CopyFromScreen(b.Location, Point.Empty, b.Size); using var output = new MemoryStream(); if (jpeg) { var w = Math.Min(1440, b.Width); var h = Math.Max(1, (int)((long)b.Height * w / b.Width)); using var scaled = new Bitmap(image, new Size(w, h)); var codec = ImageCodecInfo.GetImageEncoders().First(c => c.FormatID == ImageFormat.Jpeg.Guid); using var args = new EncoderParameters(1); args.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 70L); scaled.Save(output, codec, args); } else image.Save(output, ImageFormat.Png); return output.ToArray(); }
    internal JsonObject Observe(JsonObject env,CancellationToken ct)
    {
        var hwnd = Native.GetForegroundWindow(); Native.GetWindowThreadProcessId(hwnd, out var pid);
        var owned = Owns(env, (int)pid); var local = Guid.NewGuid().ToString(); var elements = new Dictionary<string, AutomationElement>(); var nodes = new JsonArray();
        if (owned) { try { var root = AutomationElement.FromHandle(hwnd); var queue = new Queue<(AutomationElement, int)>(); queue.Enqueue((root, 0)); while (queue.Count > 0 && nodes.Count < 300) {ct.ThrowIfCancellationRequested(); var (el, depth) = queue.Dequeue(); try { var p = el.Current; var r = p.BoundingRectangle; var bounds = DesktopBounds.Describe(r.X,r.Y,r.Width,r.Height); var id = "n" + nodes.Count; elements[id] = el; nodes.Add(new JsonObject { ["ref"] = id, ["name"] = p.Name, ["automation_id"] = p.AutomationId, ["type"] = p.ControlType.ProgrammaticName, ["enabled"] = p.IsEnabled, ["offscreen"] = p.IsOffscreen || bounds == null, ["bounds_available"] = bounds != null, ["bounds"] = bounds }); if (depth < 7) { var child = TreeWalker.ControlViewWalker.GetFirstChild(el); while (child != null && queue.Count < 400) { queue.Enqueue((child, depth + 1)); child = TreeWalker.ControlViewWalker.GetNextSibling(child); } } } catch (ElementNotAvailableException) { } } } catch (UnauthorizedAccessException) { throw new InvalidOperationException("UI_ACCESS_DENIED"); } }
        snapshots.Clear(); geometry.Clear(); snapshots[local] = elements; Native.GetWindowRect(hwnd, out var wr); geometry[local] = (hwnd, Rectangle.FromLTRB(wr.Left, wr.Top, wr.Right, wr.Bottom), SystemInformation.VirtualScreen);
        var adminRequired = State.Bool(env,"installer_pending") && nodes.Any(n => {var text=State.String(n,"name");return text.Contains("需要管理员权限") || text.Contains("requires administrator",StringComparison.OrdinalIgnoreCase) || text.Contains("administrator privileges",StringComparison.OrdinalIgnoreCase);});
        return new JsonObject { ["installation_blocker"] = adminRequired ? new JsonObject { ["code"] = "ADMINISTRATOR_REQUIRED", ["message"] = "安装器要求管理员权限。请关闭旧连接器（保留现场），以管理员身份启动连接器并确认UAC后重试安装。" } : null, ["local_id"] = local, ["desktop"] = JsonNode.Parse(System.Text.Json.JsonSerializer.Serialize(Descriptor())), ["foreground_hwnd"] = hwnd.ToInt64().ToString(), ["foreground_pid"] = pid, ["foreground_title"] = Native.Title(hwnd), ["target_foreground"] = owned, ["nodes"] = nodes, ["windows"] = JsonNode.Parse(System.Text.Json.JsonSerializer.Serialize(Native.Windows())) };
    }
    internal static bool Owns(JsonObject env, int pid) { foreach (var n in env["processes"]?.AsArray() ?? new JsonArray()) { if (n?["pid"]?.GetValue<int>() != pid) continue; try { using var p = Process.GetProcessById(pid); if (p.StartTime.ToUniversalTime().Ticks.ToString() == State.String(n, "started")) return true; } catch { } } return OwnedJob.Contains(State.String(env, "root"), pid); }
    internal async Task<JsonObject> Action(JsonObject env, JsonObject p, bool human, CancellationToken token)
    {
        var d = Native.Desktop(); if (d.locked || !d.interactive) throw new InvalidOperationException("DESKTOP_LOCKED");
        var action = State.String(p, "action");
        if (!human) { Native.GetWindowThreadProcessId(Native.GetForegroundWindow(), out var pid); if (!Owns(env, (int)pid)) throw new InvalidOperationException("TARGET_NOT_FOREGROUND"); }
        if (!human) { var snapshot = State.String(p, "snapshot_id"); if (!snapshots.TryRemove(snapshot, out var nodes) || !geometry.TryRemove(snapshot, out var prior)) throw new InvalidOperationException("STALE_SNAPSHOT"); Native.GetWindowRect(Native.GetForegroundWindow(), out var now); if (prior.hwnd != Native.GetForegroundWindow() || prior.bounds != Rectangle.FromLTRB(now.Left, now.Top, now.Right, now.Bottom) || prior.screen != SystemInformation.VirtualScreen) throw new InvalidOperationException("STALE_SNAPSHOT: 窗口或显示器布局变化，请重新观察"); snapshots.Clear(); geometry.Clear(); var id = State.String(p, "ref"); if (id.Length > 0) { if (!nodes.TryGetValue(id, out var el)) throw new InvalidOperationException("STALE_SNAPSHOT"); try { if (action == "click" && el.TryGetCurrentPattern(InvokePattern.Pattern, out var invoke)) { ((InvokePattern)invoke).Invoke(); return new JsonObject { ["ok"] = true, ["executed"] = true, ["method"] = "UIA.Invoke" }; } if (action == "text" && el.TryGetCurrentPattern(ValuePattern.Pattern, out var value)) { ((ValuePattern)value).SetValue(State.String(p, "text")); return new JsonObject { ["ok"] = true, ["executed"] = true, ["method"] = "UIA.Value" }; } el.SetFocus(); var bounds = el.Current.BoundingRectangle; if (DesktopBounds.Describe(bounds.X,bounds.Y,bounds.Width,bounds.Height) == null || bounds.Left+bounds.Width/2 < int.MinValue || bounds.Left+bounds.Width/2 > int.MaxValue || bounds.Top+bounds.Height/2 < int.MinValue || bounds.Top+bounds.Height/2 > int.MaxValue) throw new InvalidOperationException("CONTROL_NOT_VISIBLE"); p["x"] = (int)(bounds.Left + bounds.Width / 2); p["y"] = (int)(bounds.Top + bounds.Height / 2); } catch (ElementNotAvailableException) { throw new InvalidOperationException("STALE_SNAPSHOT"); } } }
        if (action == "text") Native.Text(State.String(p, "text"));
        else if (action == "key") { var key = p["keycode"]!.GetValue<ushort>(); Native.Key(key); Native.Key(key, true); }
        else if (action == "scroll") Native.Mouse(0x800, unchecked((uint)(p["delta"]?.GetValue<int>() ?? -120)));
        else if (action is "click" or "drag")
        {
            var x = p["x"]!.GetValue<int>(); var y = p["y"]!.GetValue<int>(); var screen = SystemInformation.VirtualScreen; if (!screen.Contains(x, y)) throw new InvalidOperationException("COORDINATES_OUTSIDE_DESKTOP"); Native.SetCursorPos(x, y); Native.Mouse(2);
            try { if (action == "drag") { var x2 = p["x2"]!.GetValue<int>(); var y2 = p["y2"]!.GetValue<int>(); if (!screen.Contains(x2, y2)) throw new InvalidOperationException("COORDINATES_OUTSIDE_DESKTOP"); for (var i = 1; i <= 12; i++) { token.ThrowIfCancellationRequested(); Native.SetCursorPos(x + (x2 - x) * i / 12, y + (y2 - y) * i / 12); await Task.Delay(20, token); } } } finally { Native.Mouse(4); }
        }
        else throw new InvalidOperationException("UNSUPPORTED_ACTION");
        return new JsonObject { ["ok"] = true, ["executed"] = true };
    }
}
