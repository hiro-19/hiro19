"use client";
import {getUILocale} from "@/lib/i18n/core";

import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";

import { SettingsDisclosure } from "@/components/settings-controls";
import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { windowsDownload, windowsPost, windowsRequest, windowsUUID } from "@/lib/windows";
import { WindowsDesktopPanel } from "@/components/windows/desktop-panel";
import { WindowsUacPolicy } from "@/components/windows/uac-policy";
export default function WindowsDevices() {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [devices, setDevices] = useState<any[]>([]),
    [selection, setSelection] = useState<any>(null),
    [pair, setPair] = useState<any>(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [file, setFile] = useState<File | null>(null),
    [goal, setGoal] = useState(""),
    [editing, setEditing] = useState<any>(null),
    [name, setName] = useState(""),
    [deleting, setDeleting] = useState<any>(null),
    [preview, setPreview] = useState<string | null>(null);
  const router = useRouter();
  const [uacDevice, setUacDevice] = useState<any>(null);
  const refresh = useCallback(async () => {
    try {
      const [d, s] = await Promise.all([
        windowsRequest("/api/windows/devices"),
        windowsRequest("/api/windows/selection"),
      ]);
      setDevices(d.devices);
      setSelection(s);
    } catch (e) {
      setError(String(e));
    }
  }, []);
  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), 3000);
    return () => clearInterval(t);
  }, [refresh]);
  const action = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await fn();
      await refresh();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };
  const download = () =>
    action(async () => {
      await windowsDownload("/api/windows/connector-bundle", "gatyusha-windows-connector.zip");
    });
  const create = () =>
    action(async () => {
      if (!file || !selection?.selected_device_id) return;
      const p = await windowsRequest("/api/windows/packages", {
        method: "POST",
        headers: { "content-type": "application/octet-stream", "x-package-name": encodeURIComponent(file.name) },
        body: file,
      });
      const t = await windowsPost("/api/windows/tasks", {
        package_id: p.id,
        device_id: selection.selected_device_id,
        goal,
        name: file.name,
      });
      router.push("/function/tasks/detail?id=" + t.task.id);
    });
  return (
    <div className="settings-workspace device-workspace">
      <div>
        <h1 className="text-xl font-semibold">{tr("Windows 设备")}</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          {tr("连接远程Windows桌面进行动态调试。结束或删除任务只交还控制权，安装的软件和Windows文件由用户自行管理。")}</p>
      </div>
      {error && (
        <p role="alert" className="rounded border border-destructive p-3 text-sm text-destructive">
          {error}
        </p>
      )}
      <SettingsDisclosure title={tr("添加 Windows 设备")}>
        {" "}
        <section className="space-y-3 rounded border p-4">
          <h2 className="font-medium">{tr("连接远程Windows")}</h2>
          <p className="text-sm text-muted-foreground">
            {tr("下载连接器并解压，在需要操作的已登录Windows用户桌面运行绑定命令，然后运行“启动连接器.cmd”。连接器主动连接平台，无需开放RDP端口；请保持该用户桌面已登录且未锁屏。")}</p>
          <p className="text-sm text-muted-foreground">
            {tr("连接器1.4.2起，删除设备撤销绑定后会自动退出，重新绑定无需手动关闭托盘。旧连接器需要先更新才能使用此功能。")}</p>
          <div className="flex gap-2">
            <Button disabled={busy} onClick={() => void download()}>
              {tr("下载Windows连接器")}</Button>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() =>
                void action(async () => setPair(await windowsPost("/api/windows/connector-enrollments", {})))
              }
            >
              {tr("生成一次性绑定码")}</Button>
          </div>
          {pair && (
            <div className="space-y-2 rounded bg-muted p-3 text-sm">
              <p>{tr("绑定码有效期至 {{v0}}，使用一次后失效", {v0: new Date(pair.expires_at).toLocaleTimeString(getUILocale())})}</p>
              <pre className="overflow-x-auto whitespace-pre-wrap">{`Gatyusha.Windows.exe enroll --url "${typeof window !== "undefined" ? window.location.origin : ""}" --code "${pair.code}"`}</pre>
            </div>
          )}
        </section>
      </SettingsDisclosure>
      <section className="space-y-3 rounded border p-4">
        <h2 className="font-medium">{tr("目标桌面")}</h2>
        {!devices.length && (
          <p className="text-sm text-muted-foreground">{tr("暂无Windows设备。请在远程Windows桌面运行连接器并完成绑定。")}</p>
        )}
        <p className="text-sm text-muted-foreground">
          {tr("默认设备用于新建任务，修改默认设备不会移动已有任务。绑定完成后设备即显示，启动连接器后上线。")}</p>
        {devices.map((d) => {
          const online = d.node_status === "online" && Date.now() - Date.parse(d.last_seen_at) < 15000;
          const state = !online
            ? tr("离线")
            : ((
                {
                  ready: "在线可用",
                  locked: "已锁屏",
                  unavailable: "桌面不可用",
                  desktop_unavailable: "Windows会话已断开或锁屏",
                  offline: "等待桌面",
                } as Record<string, string>
              )[d.state] ?? d.state);
          const isDefault = selection?.selected_device_id === d.id;
          return (
            <div key={d.id} className="space-y-3 rounded border p-4" data-device-id={d.id}>
              <div className="flex flex-wrap items-center gap-3">
                <span className="font-medium">{d.name}</span>
                {isDefault && <span className="rounded bg-primary/10 px-2 py-1 text-xs text-primary">{tr("默认设备")}</span>}
                <span
                  className={`text-sm ${online && d.state === "ready" ? "text-green-600" : "text-muted-foreground"}`}
                >
                  {state}
                </span>
                {d.task_id && (
                  <a className="text-sm underline" href={`/function/tasks/detail?id=${d.task_id}`}>
                    {tr("任务 #")}{d.task_id} {tr("占用")}</a>
                )}
                {d.manual_control_id && <span className="text-sm">{tr("人工控制中")}</span>}
              </div>
              <p className="text-xs text-muted-foreground">
                {d.node_descriptor?.name ??
                  d.node_descriptor?.machine_name ??
                  d.node_descriptor?.hostname ??
                  d.identity ??
                  tr("等待首次连接")}{" "}
                {tr("· 连接器")}{d.node_descriptor?.connector_version ?? d.node_descriptor?.version ?? tr("尚未连接")}
                {d.last_seen_at ? tr(" · 最近在线 {{v0}}", {v0: new Date(d.last_seen_at).toLocaleString(getUILocale())}) : ""}
              </p>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" disabled={busy || !online} onClick={() => setPreview(d.id)}>
                  {tr("打开桌面")}</Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy || isDefault}
                  onClick={() =>
                    void action(async () => {
                      await windowsRequest("/api/windows/selection", {
                        method: "PUT",
                        body: JSON.stringify({ device_id: d.id, expected_revision: selection.revision }),
                      });
                    })
                  }
                >
                  {isDefault ? tr("已设为默认") : tr("设为默认")}
                </Button>
                {isDefault && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() =>
                      void action(async () => {
                        await windowsRequest("/api/windows/selection", {
                          method: "PUT",
                          body: JSON.stringify({ device_id: null, expected_revision: selection.revision }),
                        });
                      })
                    }
                  >
                    {tr("取消默认")}</Button>
                )}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => {
                    setEditing(d);
                    setName(d.name);
                  }}
                >
                  {tr("重命名")}</Button>
                <Button size="sm" variant="outline" disabled={busy} onClick={() => setUacDevice(d)}>
                  {tr("管理员提权免确认")}</Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy || d.can_delete === false}
                  onClick={() => setDeleting(d)}
                >
                  {tr("删除设备")}</Button>
              </div>
              {d.delete_block_reason && (
                <p className="text-xs text-muted-foreground">{tr("暂不能删除设备：")}{d.delete_block_reason}</p>
              )}
              {d.pending_releases?.map((release: any) => (
                <div key={release.environment_id} className="space-y-2 rounded border p-3 text-sm">
                  <p>
                    <a className="underline" href={`/function/tasks/detail?id=${release.task_id}`}>
                      {tr("任务 #")}{release.task_id}
                    </a>{" "}
                    {tr("正在交还桌面控制权")}</p>
                  <p className="text-muted-foreground">{tr("安装的软件和文件保留，卸载由用户自行操作。")}</p>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy || !online}
                    onClick={() =>
                      void action(async () => {
                        await windowsPost(`/api/windows/environments/${release.environment_id}/release`, {});
                      })
                    }
                  >
                    {tr("重试交还桌面")}</Button>
                </div>
              ))}
              {!online && (
                <p className="text-xs text-muted-foreground">
                  {tr("请在这台Windows的已登录桌面运行启动连接器.cmd；绑定完成后仍需启动连接器。")}</p>
              )}
            </div>
          );
        })}
      </section>
      <section className="space-y-3 rounded border p-4">
        <h2 className="font-medium">{tr("创建Windows测试任务")}</h2>
        <input
          type="file"
          accept=".exe,.msi,.zip"
          disabled={busy}
          onChange={(e) => setFile(e.target.files?.[0] ?? null)}
          className="block text-sm"
        />
        <textarea
          value={goal}
          onChange={(e) => setGoal(e.target.value)}
          placeholder={tr("描述测试目标、登录前提及需要实际验证的行为")}
          rows={3}
          className="w-full rounded border bg-background p-3 text-sm"
        />
        <Button disabled={busy || !file || !goal.trim() || !selection?.ready} onClick={() => void create()}>
          {tr("上传样本并创建任务")}</Button>
        <p className="text-sm text-muted-foreground">
          {tr("任务先进入队列，可在任务详情检查模型配置后运行。样本最大300MiB。")}</p>
      </section>
      {uacDevice && <WindowsUacPolicy device={uacDevice} onClose={() => setUacDevice(null)} />}
      {preview && (
        <div
          className="fixed inset-0 z-50 overflow-y-auto bg-black/60 p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget) setPreview(null);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={tr("Windows目标桌面")}
            className="mx-auto max-w-7xl space-y-4 rounded-lg border bg-background p-4"
          >
            <div className="flex items-center justify-between">
              <h2 className="font-semibold">{devices.find((d) => d.id === preview)?.name ?? tr("Windows桌面")}</h2>
              <Button variant="outline" onClick={() => setPreview(null)}>
                {tr("关闭桌面")}</Button>
            </div>
            {devices.find((d) => d.id === preview) && (
              <WindowsDesktopPanel device={devices.find((d) => d.id === preview)} />
            )}
          </div>
        </div>
      )}
      {editing && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <form
            role="dialog"
            aria-modal="true"
            aria-label={tr("重命名Windows设备")}
            className="w-full max-w-md space-y-4 rounded-lg border bg-background p-5"
            onSubmit={(e) => {
              e.preventDefault();
              void action(async () => {
                await windowsRequest(`/api/windows/devices/${editing.id}`, {
                  method: "PATCH",
                  body: JSON.stringify({ name }),
                });
                setEditing(null);
              });
            }}
          >
            <h2 className="font-semibold">{tr("重命名设备")}</h2>
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
            <label className="block space-y-2 text-sm">
              <span>{tr("设备名称")}</span>
              <input
                autoFocus
                maxLength={120}
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="h-10 w-full rounded border bg-background px-3"
              />
            </label>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" disabled={busy} onClick={() => setEditing(null)}>
                {tr("取消")}</Button>
              <Button type="submit" disabled={busy || !name.trim()}>
                {tr("保存名称")}</Button>
            </div>
          </form>
        </div>
      )}
      {deleting && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div
            role="dialog"
            aria-modal="true"
            aria-label={tr("删除Windows设备")}
            className="w-full max-w-md space-y-4 rounded-lg border bg-background p-5"
          >
            <h2 className="font-semibold">{tr("删除 {{v0}}？", {v0: deleting.name})}</h2>
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
            <p className="text-sm text-muted-foreground">
              {tr("删除后将解除平台绑定并撤销连接器凭据。连接器1.4.2及以上会在收到解绑响应后自动退出；旧版本需先更新才能自动退出。再次连接需使用新绑定码。测试软件和文件保留。")}</p>
            <div className="flex justify-end gap-2">
              <Button variant="outline" disabled={busy} onClick={() => setDeleting(null)}>
                {tr("取消")}</Button>
              <Button
                variant="destructive"
                disabled={busy}
                onClick={() =>
                  void action(async () => {
                    await windowsRequest(`/api/windows/devices/${deleting.id}`, { method: "DELETE", body: "{}" });
                    setDeleting(null);
                  })
                }
              >
                {tr("确认删除设备")}</Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
