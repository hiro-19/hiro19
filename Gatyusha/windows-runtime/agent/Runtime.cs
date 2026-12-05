using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.IO.Compression;

namespace Gatyusha.Windows;

internal sealed class Runtime : IDisposable
{
    readonly State state; readonly Agent client; readonly DesktopWorkerProcess desktop = new();
    public void Dispose() => desktop.Dispose();
    internal Runtime(State s, Agent c) { state = s; client = c; foreach (var pair in state.Operations.ToArray()) if (pair.Value?["state"]?.ToString() == "running") { pair.Value!["state"] = "unknown_outcome"; pair.Value["result"] = new JsonObject { ["ok"] = false, ["reason"] = "UNKNOWN_OUTCOME", ["detail"] = "连接器在动作中重启；先核对原操作，禁止重放" }; } }
    internal async Task<JsonObject> Execute(JsonObject operation,CancellationToken cancellation=default)
    {
        var id = State.String(operation, "operation_id"); var kind = State.String(operation, "kind"); var fingerprint = State.String(operation, "params_hash");
        var p = operation["payload"]!.AsObject(); var eid = State.String(p, "environment_id"); if (!Guid.TryParse(id, out _) || !Guid.TryParse(eid, out _)) throw new InvalidOperationException("INVALID_ENVELOPE");
        if (state.Operations[id] is JsonObject cached) { if (State.String(cached, "params_hash") != fingerprint) throw new InvalidOperationException("IDEMPOTENCY_CONFLICT"); var answer = cached["result"]?.DeepClone()?.AsObject() ?? new JsonObject { ["ok"] = false, ["reason"] = "UNKNOWN_OUTCOME" }; return Bind(answer, p, id); }
        if (State.Bool(operation, "query_only")) return Bind(new JsonObject { ["ok"] = false, ["reason"] = "UNKNOWN_OUTCOME" }, p, id);
        var authorized = await client.Request("/api/windows/node-channel/operations/" + id + "/authorize", new JsonObject());
        if (State.String(authorized, "kind") != kind || State.String(authorized, "params_hash") != fingerprint || !JsonNode.DeepEquals(authorized["payload"], p)) throw new InvalidOperationException("ENVELOPE_CHANGED");
        var d = Native.Desktop(); if (kind != "environment.stop" && !(kind=="environment.control"&&State.Bool(p,"release_desktop")) && (d.locked || !d.interactive || d.id != State.String(p, "desktop_id"))) throw new InvalidOperationException("DESKTOP_UNAVAILABLE");
        var record = new JsonObject { ["state"] = "running", ["params_hash"] = fingerprint, ["started_at"] = DateTimeOffset.UtcNow.ToString("O"), ["environment_id"] = eid }; state.Operations[id] = record; await state.Save();
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellation); var deadline = DateTimeOffset.Parse(State.String(operation, "deadline_at")); timeout.CancelAfter(TimeSpan.FromMilliseconds(Math.Clamp((deadline - DateTimeOffset.UtcNow).TotalMilliseconds, 1, 300000)));
        JsonObject result; try { result = await Perform(kind, p, State.String(operation, "actor_type"), timeout.Token); _ = result.ToJsonString(); } catch (Exception ex) { result = new JsonObject { ["ok"] = false, ["reason"] = ex is OperationCanceledException ? (kind is "observe" or "package.inspect" or "package.reconcile" or "logs" || kind=="process"&&State.String(p,"action")=="list" ? "READ_TIMEOUT" : "UNKNOWN_OUTCOME") : ex.Message.Split(':')[0], ["detail"] = ex.Message.Length > 2000 ? ex.Message[..2000] : ex.Message };  if (state.Environments[eid] is JsonObject env && State.Bool(env, "installer_pending")) try { result["installation_candidates"] = Installations.PublicCandidates(env);result["installer_pending"]=true; } catch { } }
        result = Bind(result, p, id); OperationResults.Complete(record,result); await state.Save(); return result;
    }
    static JsonObject Bind(JsonObject result, JsonObject p, string id) { foreach (var key in new[] { "environment_id", "device_id", "runtime_generation", "fence", "control_revision" }) result[key] = p[key]?.DeepClone(); result["operation_id"] = id; result["completed_at"] ??= DateTimeOffset.UtcNow.ToString("O"); return result; }
    JsonObject EnvironmentRecord(JsonObject p, bool create = false) { var id = State.String(p, "environment_id"); if (state.Environments[id] is JsonObject e) return e; if (!create) throw new InvalidOperationException("ENVIRONMENT_NOT_FOUND"); var root = Path.Combine(state.Root, "environments", id); Directory.CreateDirectory(root); e = new JsonObject { ["id"] = id, ["task_id"] = State.String(p, "task_id"), ["device_id"] = State.String(p, "device_id"), ["root"] = root, ["processes"] = new JsonArray(), ["installations"] = new JsonArray(), ["resources"] = new JsonArray(), ["cleaned"] = false }; state.Environments[id] = e; return e; }
    async Task<JsonObject> Perform(string kind, JsonObject p, string actor, CancellationToken ct)
    {
        if (kind is "environment.control" or "environment.resume" or "environment.stop") await desktop.Drain();
        if (client.Live != null && !(kind=="environment.control" && State.Bool(p,"end_task") && State.Bool(p,"desktop_released"))) await client.Live.StopForOperation(kind,State.String(p,"environment_id"));
        var e = EnvironmentRecord(p, kind == "environment.start");
        if (kind == "environment.start") return new JsonObject { ["ok"] = true, ["desktop"] = JsonSerializer.SerializeToNode(Desktop.Descriptor()), ["resources"] = e["resources"]!.DeepClone() };
        if (kind == "environment.control") { if(!State.Bool(p,"desktop_released")&&!Native.Desktop().locked)Native.ReleaseInputs(); if(State.Bool(p,"end_task")){e["automation_ended"]=true;e["applications_preserved"]=true;await state.Save();} return new JsonObject { ["ok"] = true, ["control_owner"] = p["control_owner"]?.DeepClone(),["applications_preserved"]=State.Bool(p,"end_task") }; }
        if (kind == "environment.stop") return await Cleanup(e, ct,!State.Bool(p,"desktop_released"));
        if (State.Bool(e, "cleaned")) throw new InvalidOperationException("ENVIRONMENT_ENDED");
        if (kind == "environment.resume")
        {
            Native.ReleaseInputs(); var main = State.String(e, "main_path"); if (main.Length > 0) { if (!File.Exists(main) || await HashFile(main) != State.String(e, "main_sha256")) throw new InvalidOperationException("APPLICATION_CHANGED: 原应用缺失或被替换，保留现场"); var pid = LiveProcess(e); if (pid == null) await Launch(e, main, Array.Empty<string>(), ct); else { using var proc = Process.GetProcessById(pid.Value); if (proc.MainWindowHandle != 0) Native.SetForegroundWindow(proc.MainWindowHandle); } }
            return new JsonObject { ["ok"] = true, ["application_preserved"] = main.Length > 0, ["desktop"] = JsonSerializer.SerializeToNode(Desktop.Descriptor()), ["resources"] = e["resources"]!.DeepClone() };
        }
        if(kind=="package.complete"){if(actor!="worker")throw new InvalidOperationException("WORKER_OPERATION_REQUIRED");var completed=await InstallerCompletion.Complete(e,p,ct);await state.Save();return completed;}
        if(kind=="package.reconcile"){var candidates=State.Bool(e,"installer_pending")?Installations.PublicCandidates(e):new JsonArray();return new JsonObject{["ok"]=true,["installation_candidates"]=candidates,["installer_pending"]=State.Bool(e,"installer_pending")};}
        if(kind=="package.confirm"){await Installations.Confirm(e,p["keys"]!.AsArray(),p["ignore_keys"]?.AsArray()??new JsonArray());await state.Save();return new JsonObject{["ok"]=true,["installer_pending"]=State.Bool(e,"installer_pending"),["installation_candidates"]=State.Bool(e,"installer_pending")?Installations.PublicCandidates(e):new JsonArray(),["resources"]=e["installations"]!.DeepClone()};}
        if (kind == "package.inspect" || kind == "package.install")
        {
            var sample = await Sample(e, p, ct); var info = await Inspect(sample, ct); if (kind == "package.inspect") return new JsonObject { ["ok"] = true, ["inspection"] = info };
            var mode = State.String(p, "mode", Path.GetExtension(sample).Equals(".msi", StringComparison.OrdinalIgnoreCase) ? "msi" : "interactive");
            if (mode == "zip")
            {
                if (!sample.EndsWith(".zip", StringComparison.OrdinalIgnoreCase)) throw new InvalidOperationException("ZIP_PACKAGE_REQUIRED"); var target = Path.Combine(State.String(e, "root"), "portable"); Directory.CreateDirectory(target); long total = 0; using (var archive = ZipFile.OpenRead(sample)) { if (archive.Entries.Count > 20000) throw new InvalidOperationException("ZIP_TOO_MANY_FILES"); foreach (var item in archive.Entries) { total += item.Length; if (total > 1024L * 1024 * 1024) throw new InvalidOperationException("ZIP_EXPANDED_TOO_LARGE"); var dest = Path.GetFullPath(Path.Combine(target, item.FullName)); if (!dest.StartsWith(target + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase) || item.FullName.Contains(':') || (item.ExternalAttributes >> 16 & 0xf000) == 0xa000) throw new InvalidOperationException("ZIP_PATH_INVALID"); if (item.Name.Length == 0) { Directory.CreateDirectory(dest); continue; } Directory.CreateDirectory(Path.GetDirectoryName(dest)!); item.ExtractToFile(dest, true); } }
                var entry = Path.GetFullPath(Path.Combine(target, State.String(p, "entry"))); if (!entry.StartsWith(target + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase) || !entry.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) || !File.Exists(entry)) throw new InvalidOperationException("ZIP_ENTRY_REQUIRED: 指定压缩包内的EXE相对路径"); e["main_path"] = entry; e["main_sha256"] = await HashFile(entry); await state.Save(); return new JsonObject { ["ok"] = true, ["installed"] = true, ["mode"] = "zip", ["entry"] = entry };
            }
            if (mode == "portable") { if (!sample.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) throw new InvalidOperationException("PORTABLE_EXECUTABLE_REQUIRED"); e["main_path"] = sample; e["main_sha256"] = await HashFile(sample); await state.Save(); return new JsonObject { ["ok"] = true, ["installed"] = true, ["mode"] = "portable", ["entry"] = sample, ["inspection"] = info, ["resources"] = e["resources"]!.DeepClone() }; }
            if (mode == "msi") return await InstallMsi(e, sample, info, ct);
            if (mode != "interactive") throw new InvalidOperationException("INSTALL_MODE_UNSUPPORTED");
            if(State.Bool(e,"installer_pending")){
                if(State.String(e["installer_source"],"sha256")!=await HashFile(sample))throw new InvalidOperationException("INSTALLER_PENDING: 先完成当前安装并reconcile/complete，不能覆盖安装基线");
                if(Installations.Candidates(e).Count>0)throw new InvalidOperationException("INSTALLATION_REVIEW_REQUIRED: 已出现新增安装，完成向导后使用reconcile/complete");
                var current=Processes(e).FirstOrDefault(n=>State.String(n,"path")==sample);
                if(current!=null)return new JsonObject{["ok"]=true,["state"]="installer_open",["installed"]=false,["installer_pending"]=true,["pid"]=current["pid"]!.DeepClone(),["reused"]=true};
            }else{
                e["registry_before"]=Installations.Snapshot();e["installer_source"]=new JsonObject{["path"]=sample,["sha256"]=await HashFile(sample),["operation_id"]=p["operation_id"]!.DeepClone(),["actor"]=actor};
            }
            e["installer_pending"]=true;await state.Save();var launched=await Launch(e,sample,Array.Empty<string>(),ct);
            return new JsonObject{["ok"]=true,["state"]="installer_open",["installed"]=false,["installer_pending"]=true,["pid"]=launched,["next"]="windows_observe + windows_action 完成向导，再 windows_package reconcile/complete；不能把打开向导作为安装成功"};
        }
        if (kind == "process")
        {
            var action = State.String(p, "action", "list"); if (action == "list") return new JsonObject { ["ok"] = true, ["processes"] = Processes(e) };
            if (action == "launch") { var requested = State.String(p, "path", State.String(e, "main_path")); var full = Path.GetFullPath(requested); if (!full.StartsWith(State.String(e, "root") + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase) && full != State.String(e, "main_path") && !Installations.ApprovedPath(e, full) && !OwnedJob.OwnsExecutable(State.String(e,"root"),full) && !await Installations.ApprovedVersionedLauncher(e,full,ct)) throw new InvalidOperationException("PATH_NOT_OWNED"); if (!File.Exists(full)) throw new InvalidOperationException("FILE_NOT_FOUND"); var args = p["args"]?.AsArray().Select(n => n?.ToString() ?? "").ToArray() ?? Array.Empty<string>(); var pid = await Launch(e, full, args, ct); if (!State.Bool(e, "installer_pending")) { e["main_path"] = full; e["main_sha256"] = await HashFile(full); await state.Save(); } return new JsonObject { ["ok"] = true, ["pid"] = pid, ["processes"] = Processes(e), ["resources"] = e["resources"]!.DeepClone() }; }
            if (action == "stop") { var pid = p["pid"]!.GetValue<int>(); await StopOwned(e, pid); return new JsonObject { ["ok"] = true }; }
            throw new InvalidOperationException("UNSUPPORTED_ACTION");
        }
        if (kind == "observe")
        {
            var observed = await desktop.Execute("observe",e,p,false,ct); if (!State.Bool(observed,"ok")) return observed;
            var snap = observed["snapshot"]!.DeepClone(); var bytes = Desktop.Capture(false); var artifact = await client.Upload(State.String(p, "environment_id"), State.String(p, "operation_id"), "screenshot", "image/png", bytes, ct); return new JsonObject { ["ok"] = true, ["snapshot"] = snap, ["artifact"] = artifact };
        }
        if (kind == "action") { var result = await desktop.Execute("action",e,p,actor == "human",ct); if(!State.Bool(result,"ok")&&State.Bool(result,"helper_stopped")&&!Native.Desktop().locked)Native.ReleaseInputs(); return result; }
        if (kind == "exec")
        {
            var command = State.String(p, "command"); if (command.Length == 0 || command.Length > 65536) throw new InvalidOperationException("INVALID_COMMAND"); return await DiagnosticProcess.Run(command,State.String(e,"root"),ct);
        }
        if (kind == "logs") { var file = Path.Combine(State.String(e, "root"), "install.log"); return new JsonObject { ["ok"] = true, ["install_log"] = File.Exists(file) ? Tail(await File.ReadAllTextAsync(file, ct), 64000) : "", ["processes"] = Processes(e) }; }
        throw new InvalidOperationException("UNSUPPORTED_COMMAND");
    }
    async Task<string> Sample(JsonObject e, JsonObject p, CancellationToken ct) { var package = await client.Package(State.String(p, "environment_id"), State.String(p, "package_id"), ct); var name = Path.GetFileName(package.name); if (name != package.name) throw new InvalidOperationException("INVALID_PACKAGE_NAME"); var root = Path.Combine(State.String(e, "root"), "samples"); Directory.CreateDirectory(root); var file = Path.Combine(root, package.sha256[..16] + "-" + name); if (!File.Exists(file)) { await File.WriteAllBytesAsync(file + ".part", package.bytes, ct); if (await HashFile(file + ".part") != package.sha256) throw new InvalidOperationException("HASH_MISMATCH"); File.Move(file + ".part", file); } else if (await HashFile(file) != package.sha256) throw new InvalidOperationException("LOCAL_PACKAGE_CHANGED"); return file; }
    static string Quote(string value) => "'" + value.Replace("'", "''") + "'";
    internal static async Task<JsonObject> Inspect(string file, CancellationToken ct) { var ps = "$s=Get-AuthenticodeSignature -LiteralPath " + Quote(file) + ";$v=(Get-Item -LiteralPath " + Quote(file) + ").VersionInfo;[pscustomobject]@{signature=$s.Status.ToString();publisher=$s.SignerCertificate.Subject;thumbprint=$s.SignerCertificate.Thumbprint;product=$v.ProductName;version=$v.FileVersion}|ConvertTo-Json -Compress"; var r = await Run("powershell.exe", PowerShellArgs(ps), Path.GetDirectoryName(file)!, ct); if (r.code != 0) throw new InvalidOperationException("INSPECTION_FAILED: " + r.stderr); return JsonNode.Parse(r.stdout)?.AsObject() ?? new JsonObject(); }
    async Task<JsonObject> InstallMsi(JsonObject e, string file, JsonObject info, CancellationToken ct)
    {
        var script = "$i=New-Object -ComObject WindowsInstaller.Installer;$d=$i.OpenDatabase(" + Quote(file) + ",0);$v=$d.OpenView(\"SELECT Value FROM Property WHERE Property = 'ProductCode'\");$v.Execute();$r=$v.Fetch();$r.StringData(1)";
        var queried = await Run("powershell.exe", PowerShellArgs(script), State.String(e, "root"), ct); var code = queried.stdout.Trim(); if (!Guid.TryParse(code, out _)) throw new InvalidOperationException("MSI_PRODUCT_CODE_UNAVAILABLE"); if (Installed(code)) throw new InvalidOperationException("APPLICATION_ALREADY_INSTALLED: 不覆盖已有安装");
        var entry = new JsonObject { ["type"] = "msi", ["product_code"] = code, ["created_by_task"] = true, ["state"] = "installing" }; e["installations"]!.AsArray().Add(entry); await state.Save();
        var result = await Run("msiexec.exe", ["/i", file, "/qn", "/norestart", "/L*v", Path.Combine(State.String(e, "root"), "install.log")], State.String(e, "root"), ct); var installed = Installed(code); entry["state"] = installed ? "installed" : "failed"; entry["exit_code"] = result.code; await state.Save(); if (result.code == 3010) return new JsonObject { ["ok"] = false, ["reason"] = "REBOOT_REQUIRED", ["detail"] = "安装已登记，需要本机重启后恢复验证", ["product_code"] = code }; return new JsonObject { ["ok"] = result.code == 0 && installed, ["installed"] = result.code == 0 && installed, ["product_code"] = code, ["exit_code"] = result.code, ["inspection"] = info, ["resources"] = e["installations"]!.DeepClone() };
    }
    static bool Installed(string product) { foreach (var hive in new[] { Microsoft.Win32.Registry.CurrentUser, Microsoft.Win32.Registry.LocalMachine }) foreach (var prefix in new[] { @"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\", @"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\" }) using (var key = hive.OpenSubKey(prefix + product)) if (key != null) return true; return false; }
    async Task<int> Launch(JsonObject e, string file, string[] arguments, CancellationToken ct) { var sha = await HashFile(file);
        if(!State.Bool(e,"installer_pending")&&arguments.Length==0){
            int? existing=null;var session=Process.GetCurrentProcess().SessionId;
            foreach(var existingProcess in Process.GetProcesses())using(existingProcess){
                try{
                    if(existingProcess.SessionId!=session||!string.Equals(existingProcess.MainModule?.FileName,file,StringComparison.OrdinalIgnoreCase))continue;
                    var started=existingProcess.StartTime.ToUniversalTime().Ticks.ToString();var joinedJob=OwnedJob.Adopt(existingProcess,State.String(e,"root"));
                    if(!e["processes"]!.AsArray().Any(n=>n?["pid"]?.GetValue<int>()==existingProcess.Id&&State.String(n,"started")==started))e["processes"]!.AsArray().Add(new JsonObject{["pid"]=existingProcess.Id,["started"]=started,["path"]=file,["sha256"]=sha,["job_owned"]=joinedJob,["ownership_method"]="approved_executable_pid_start_hash"});
                    existing??=existingProcess.Id;if(existingProcess.MainWindowHandle!=0){existing=existingProcess.Id;Native.SetForegroundWindow(existingProcess.MainWindowHandle);}
                }catch(System.ComponentModel.Win32Exception ex) when(!ex.Message.Contains("PROCESS_OWNERSHIP_UNCONFIRMED")){}catch(InvalidOperationException){}catch(ArgumentException){}
            }
            if(existing.HasValue){await state.Save();return existing.Value;}
        }
         var intent = new JsonObject { ["type"] = "launch", ["path"] = file, ["sha256"] = sha, ["state"] = "starting", ["at"] = DateTimeOffset.UtcNow.ToString("O") }; e["resources"]!.AsArray().Add(intent); await state.Save(); var start = new ProcessStartInfo(file) { UseShellExecute = false, WorkingDirectory = Path.GetDirectoryName(file)! }; foreach (var arg in arguments) start.ArgumentList.Add(arg); using var process = Process.Start(start) ?? throw new InvalidOperationException("LAUNCH_FAILED"); OwnedJob.Assign(process, State.String(e, "root")); var record = new JsonObject { ["pid"] = process.Id, ["started"] = process.StartTime.ToUniversalTime().Ticks.ToString(), ["path"] = file, ["sha256"] = sha }; e["processes"]!.AsArray().Add(record); intent["state"] = "started"; intent["pid"] = process.Id; await state.Save(); for (var i = 0; i < 200 && !process.HasExited; i++) { process.Refresh(); if (process.MainWindowHandle != 0) { Native.SetForegroundWindow(process.MainWindowHandle); break; } await Task.Delay(100, ct); } return process.Id; }
    static JsonArray Processes(JsonObject e) { var r = new JsonArray(); foreach (var n in e["processes"]!.AsArray()) try { using var p = Process.GetProcessById(n!["pid"]!.GetValue<int>()); if (p.StartTime.ToUniversalTime().Ticks.ToString() != State.String(n, "started")) continue; r.Add(new JsonObject { ["pid"] = p.Id, ["started"] = State.String(n, "started"), ["path"] = State.String(n, "path"), ["window_title"] = p.MainWindowTitle, ["hwnd"] = p.MainWindowHandle.ToInt64().ToString() }); } catch { } return r; }
    static int? LiveProcess(JsonObject e) { foreach (var n in e["processes"]!.AsArray().Reverse()) try { using var p = Process.GetProcessById(n!["pid"]!.GetValue<int>()); if (!p.HasExited && p.StartTime.ToUniversalTime().Ticks.ToString() == State.String(n, "started") && State.String(n, "path") == State.String(e, "main_path")) return p.Id; } catch { } return null; }
    static async Task StopOwned(JsonObject e, int pid) { var n = e["processes"]!.AsArray().FirstOrDefault(n => n?["pid"]?.GetValue<int>() == pid); if (n == null) throw new InvalidOperationException("PROCESS_NOT_OWNED"); try { using var p = Process.GetProcessById(pid); if (p.StartTime.ToUniversalTime().Ticks.ToString() != State.String(n, "started")) throw new InvalidOperationException("PROCESS_ID_REUSED"); if (await HashFile(State.String(n, "path")) != State.String(n, "sha256")) throw new InvalidOperationException("PROCESS_IMAGE_CHANGED"); p.Kill(true); await p.WaitForExitAsync(); } catch (ArgumentException) { } }
    async Task<JsonObject> Cleanup(JsonObject e, CancellationToken ct,bool releaseInputs=true)
    {
        if(releaseInputs&&!Native.Desktop().locked)Native.ReleaseInputs(); if (State.Bool(e, "cleaned")) return new JsonObject { ["ok"] = true, ["cleanup"] = new JsonObject { ["complete"] = true, ["steps"] = new JsonArray("already_cleaned") } }; await OwnedJob.Stop(State.String(e, "root"), ct); foreach (var n in e["processes"]!.AsArray().ToArray()) await StopOwned(e, n!["pid"]!.GetValue<int>());
        // Windows applications and files are user managed. Ending a task must
        // never invoke uninstallers, msiexec /x, or delete application files.
        e["cleaned"] = true; e["applications_preserved"] = true; await state.Save();
        return new JsonObject { ["ok"] = true, ["cleanup"] = new JsonObject { ["complete"] = true, ["applications_preserved"] = true, ["files_preserved"] = true, ["uninstall_policy"] = "manual", ["steps"] = new JsonArray("owned_processes_stopped", "applications_and_files_preserved") } };
    }
    internal static Task<string> ReadLiveError(StreamReader reader, CancellationToken ct) => ReadTail(reader, 4000, ct);
    static string[] PowerShellArgs(string command) => ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Convert.ToBase64String(Encoding.Unicode.GetBytes("$ProgressPreference='SilentlyContinue';[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);$OutputEncoding=[Console]::OutputEncoding;" + command))];
    internal static async Task<(int code, string stdout, string stderr)> Run(string file, string[] args, string cwd, CancellationToken ct) { var start = new ProcessStartInfo(file) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true, WorkingDirectory = cwd }; if (Path.GetFileName(file).Equals("powershell.exe", StringComparison.OrdinalIgnoreCase)) { start.StandardOutputEncoding = new UTF8Encoding(false); start.StandardErrorEncoding = new UTF8Encoding(false); } foreach (var arg in args) start.ArgumentList.Add(arg); using var p = Process.Start(start) ?? throw new InvalidOperationException("PROCESS_START_FAILED"); OwnedJob.Assign(p, cwd); var stdout = ReadTail(p.StandardOutput, 64000, ct); var stderr = ReadTail(p.StandardError, 16000, ct); try { await p.WaitForExitAsync(ct); } catch { try { p.Kill(true); await p.WaitForExitAsync(); } catch { } throw; } return (p.ExitCode, Tail(await stdout, 64000), Tail(await stderr, 16000)); }
    static async Task<string> ReadTail(StreamReader reader, int max, CancellationToken ct) { var tail = new StringBuilder(); var chunk = new char[4096]; for (; ; ) { var count = await reader.ReadAsync(chunk.AsMemory(), ct); if (count == 0) return tail.ToString(); tail.Append(chunk, 0, count); if (tail.Length > max) tail.Remove(0, tail.Length - max); } }
    static string Tail(string s, int max) => s.Length > max ? s[^max..] : s;
    static async Task<string> HashFile(string file) { await using var stream = File.OpenRead(file); return Convert.ToHexStringLower(await SHA256.HashDataAsync(stream)); }
}
