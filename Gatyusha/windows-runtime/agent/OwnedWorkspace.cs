namespace Gatyusha.Windows;

internal static class OwnedWorkspace
{
    // Windows can briefly retain image sections after a Job has no active processes.
    internal static async Task Delete(string root, CancellationToken ct, Action<string>? remove = null)
    {
        remove ??= path => { if (Directory.Exists(path)) Directory.Delete(path, true); };
        for (var attempt=0; ; attempt++)
        {
            ct.ThrowIfCancellationRequested();
            try { remove(root); return; }
            catch (Exception ex) when (attempt<10 && (ex is IOException or UnauthorizedAccessException))
            { await Task.Delay(200,ct); }
        }
    }
}
