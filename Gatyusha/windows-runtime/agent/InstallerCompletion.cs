using System.Diagnostics;
using System.Security.Cryptography;
using System.Text.Json.Nodes;
namespace Gatyusha.Windows;

internal static class InstallerCompletion
{
    static string Text(JsonNode? n,string key)=>n?[key]?.ToString()??"";
    static bool Within(string file,string root)=>InstallationPaths.Within(file,root);
    static async Task<string> Hash(string file){await using var stream=File.OpenRead(file);return Convert.ToHexStringLower(await SHA256.HashDataAsync(stream));}
    internal static async Task<JsonObject> Complete(JsonObject env,JsonObject p,CancellationToken ct)
    {
        var source=env["installer_source"]?.AsObject()??throw new InvalidOperationException("INSTALLER_SOURCE_REQUIRED: 先通过本任务package.install打开安装器");
        if(Text(source,"actor")!="worker")throw new InvalidOperationException("WORKER_INSTALL_REQUIRED: 人工安装不能记为Worker完成安装");
        var sample=Text(source,"path");
        if(!File.Exists(sample)||await Hash(sample)!=Text(source,"sha256"))throw new InvalidOperationException("INSTALLER_SOURCE_CHANGED");
        // Do not register the installer merely because it has copied some files.
        foreach(var item in env["processes"]!.AsArray()){
            if(!string.Equals(Text(item,"path"),sample,StringComparison.OrdinalIgnoreCase))continue;
            try{using var process=Process.GetProcessById(item!["pid"]!.GetValue<int>());if(process.StartTime.ToUniversalTime().Ticks.ToString()==Text(item,"started"))throw new InvalidOperationException("INSTALLER_STILL_RUNNING: 完成安装向导的最后一步，再重新观察和complete");}catch(ArgumentException){}
        }
        var candidates=Installations.Candidates(env);
        var keys=p["keys"]?.AsArray()??(candidates.Count==1?new JsonArray(candidates[0]!["key"]!.DeepClone()):throw new InvalidOperationException("INSTALLATION_SELECTION_REQUIRED: 用reconcile查看新增安装并提供keys"));
        if(keys.Count==0||keys.Count>20||keys.Select(n=>n!.ToString()).Distinct().Count()!=keys.Count)throw new InvalidOperationException("INSTALLATION_SELECTION_REQUIRED");
        var selected=keys.Select(k=>candidates.FirstOrDefault(c=>Text(c,"key")==k!.ToString())?.AsObject()??throw new InvalidOperationException("INSTALLATION_CHANGED: 只能登记本次安装后新增的记录")).ToArray();
        var entry=Text(p,"entry");
        if(entry.Length==0){var icons=selected.Select(c=>Installations.Executable(Text(c,"display_icon"))).Where(File.Exists).Distinct(StringComparer.OrdinalIgnoreCase).ToArray();if(icons.Length!=1)throw new InvalidOperationException("ENTRY_REQUIRED: 根据新增安装的display_icon或真实文件提供应用EXE路径");entry=icons[0];}
        entry=Path.GetFullPath(entry.Trim().Trim('"'));
        if(!entry.EndsWith(".exe",StringComparison.OrdinalIgnoreCase)||!File.Exists(entry))throw new InvalidOperationException("APPLICATION_ENTRY_MISSING");
        var sourceInspection=await Runtime.Inspect(sample,ct);var entryInspection=await Runtime.Inspect(entry,ct);
        foreach(var candidate in selected){
            var msi=State.Bool(candidate,"msi")&&Guid.TryParse(Text(candidate,"registry_name"),out _);
            if(msi&&(env["registry_before"]?.AsArray()??new JsonArray()).Any(old=>string.Equals(Text(old,"registry_name"),Text(candidate,"registry_name"),StringComparison.OrdinalIgnoreCase)))throw new InvalidOperationException("INSTALLATION_PREEXISTING_PRODUCT: 原有MSI产品不能通过其他注册表视图重新归属");
            var uninstaller=Installations.Executable(Text(candidate,"quiet").Length>0?Text(candidate,"quiet"):Text(candidate,"uninstall"));
            // Uninstall support is optional: Windows applications are retained
            // for the user. App provenance must still be verified independently.
            var hasUninstaller=File.Exists(uninstaller);
            var workspaceOwned=Within(entry,Text(env,"root"))&&(msi||!hasUninstaller||Within(uninstaller,Text(env,"root")));
            if(!workspaceOwned){
                if(!InstallationSignatures.SamePublisher(sourceInspection,entryInspection)||!msi&&hasUninstaller&&!InstallationSignatures.SamePublisher(sourceInspection,await Runtime.Inspect(uninstaller,ct)))throw new InvalidOperationException("INSTALLATION_PROVENANCE_UNVERIFIED: 安装源、应用以及存在的卸载程序的有效发布者必须一致");
                var location=Text(candidate,"location").Trim().Trim('"').TrimEnd(Path.DirectorySeparatorChar);
                var icon=Installations.Executable(Text(candidate,"display_icon"));
                var versionSibling=Path.IsPathRooted(location)&&Version.TryParse(Path.GetFileName(location),out _)&&string.Equals(Path.GetDirectoryName(entry),Path.GetDirectoryName(location),StringComparison.OrdinalIgnoreCase);
                if(!Path.IsPathRooted(location)||!(Within(entry,location)||versionSibling||string.Equals(entry,icon,StringComparison.OrdinalIgnoreCase)))throw new InvalidOperationException("APPLICATION_ENTRY_NOT_ASSOCIATED");
            }
        }
        var entryHash=await Hash(entry);
        await Installations.Confirm(env,keys,new JsonArray(),false);
        foreach(var record in env["installations"]!.AsArray().Where(r=>keys.Any(k=>k!.ToString()==Text(r,"key")))){
            record!["installation_source_operation_id"]=source["operation_id"]!.DeepClone();record["entry"]=entry;record["entry_sha256"]=entryHash;
        }
        env["main_path"]=entry;env["main_sha256"]=entryHash;
        return new JsonObject{["ok"]=true,["installed"]=true,["entry"]=entry,["entry_sha256"]=entryHash,["installation_source_operation_id"]=source["operation_id"]!.DeepClone(),["installer_pending"]=State.Bool(env,"installer_pending"),["resources"]=env["installations"]!.DeepClone(),["installation_candidates"]=State.Bool(env,"installer_pending")?Installations.PublicCandidates(env):new JsonArray()};
    }
}
