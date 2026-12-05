"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";

import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { windowsPost, windowsRequest, windowsUUID } from "@/lib/windows";
import { WindowsVideo } from "./windows-video";
export function WindowsWorkspace({ taskId }: { taskId: string | number }) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [view, setView] = useState<any>(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const alive = useRef(true);
  const refresh = useCallback(async () => {
    try {
      const v = await windowsRequest(`/api/tasks/${taskId}/windows`);
      if (alive.current) setView(v);
    } catch (e) {
      if (alive.current) setError(String(e));
    }
  }, [taskId]);
  useEffect(() => {
    alive.current = true;
    void refresh();
    const timer = setInterval(() => void refresh(), 2000);
    return () => {
      alive.current = false;
      clearInterval(timer);
    };
  }, [refresh]);
  const environment = view?.environments?.find((e: any) => ["running", "paused", "recovering"].includes(e.state)),
    h = view?.handoff,
    canControl =
      h?.state === "active" &&
      h.execution_drained &&
      environment?.control_owner === "human" &&
      String(environment.control_revision) === String(environment.confirmed_revision);
  const action = async (fn: () => Promise<unknown>) => {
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
  const handoff = (type: string) =>
    action(() =>
      windowsPost(`/api/tasks/${taskId}/windows/handoff`, {
        action: type,
        ...(type === "start" ? { idempotency_key: windowsUUID() } : { revision: h.revision }),
      }),
    );
  return (
    <div className="space-y-4 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-medium">{tr("Windows桌面")}</h3>
        <span className="text-sm text-muted-foreground">
          {environment?.device_name ?? tr("尚未申请环境")} · {environment?.state ?? tr("等待任务使用")}{environment?.device_state ? ` · ${environment.device_state}` : ""}
        </span>
        {environment && (
          <Button
            disabled={busy || ["pausing", "active", "resuming"].includes(h?.state)}
            onClick={() => void handoff("start")}
          >
            {tr("人工接管")}</Button>
        )}
        {h?.state === "pausing" && (
          <>
            <span className="text-sm">{h.last_error?tr("控制权确认未完成：{{v0}}", {v0: h.last_error}):h.waiting_operations?.length?tr("等待Windows{{v0}}结束", {v0: h.waiting_operations[0].kind==='exec'?'诊断命令':h.waiting_operations[0].kind==='package.install'?'安装操作':'当前操作'}):(h.waiting_actions?.length?tr("等待当前Worker或模型请求结束"):tr("正在确认桌面控制权"))} {" "}{tr("· 已等待")}{Math.floor((h.elapsed_ms??0)/1000)}{tr("秒")}</span>
            {!h.operation_id && !h.execution_drained && (
              <Button variant="outline" disabled={busy} onClick={() => void handoff("cancel")}>
                {tr("取消接管")}</Button>
            )}
          </>
        )}
        {h?.state === "active" && (
          <Button disabled={busy || !canControl} onClick={() => void handoff("complete")}>
            {tr("交还桌面，继续任务")}</Button>
        )}
        {h?.state === "resuming" && <span className="text-sm">{h.last_error?tr("交还确认未完成：{{v0}}", {v0: h.last_error}):tr("等待连接器确认交还")}</span>}
        {["pausing","resuming"].includes(h?.state)&&h.last_error&&<Button variant="outline" disabled={busy} onClick={()=>void handoff("retry")}>{tr("重试控制权确认")}</Button>}
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {!view?.used && (
        <p className="text-sm text-muted-foreground">
          {tr("此任务尚未准备Windows样本。Worker可导入当前任务已下载的安装包，再申请默认Windows设备。")}</p>
      )}
      {environment && (
        <>
          <p className="text-sm text-muted-foreground">
            {canControl
              ? tr("已暂停整个任务，可以操作鼠标键盘。")
              : tr("当前仅查看画面。人工接管会等待已开始的动作结束，再暂停Planner、Worker及任务相关的独占建模。")}
          </p>
          <WindowsVideo deviceId={environment.device_id} />
        </>
      )}
      {view?.environments?.filter((e:any)=>e.state!=='ended').map(
        (e: any) =>
          e.installation_candidates?.length > 0 && (
            <div key={e.id} className="space-y-2 rounded border p-3">
              <h4 className="text-sm font-medium">{tr("安装归属待核对")}</h4>
              <p className="text-sm text-muted-foreground">
                {tr("以下为图形安装器运行后新增的安装记录。登记用于后续启动与测试，应用卸载由用户自行操作。")}</p>
              {e.installation_candidates.map((item: any) => (
                <div key={item.key} className="flex flex-wrap items-center gap-3 text-sm">
                  <span>
                    {item.name} · {item.publisher} · {item.location}
                  </span>
                  <Button
                    variant="outline"
                    disabled={busy || (!canControl && e.state !== "quarantined")}
                    onClick={() =>
                      void action(() =>
                        windowsPost(`/api/tasks/${taskId}/windows/installations`, {
                          keys: [item.key],
                          idempotency_key: windowsUUID(),
                        }),
                      )
                    }
                  >
                    {tr("确认此安装属于任务")}</Button>
                  <Button variant="outline" disabled={busy||(!canControl&&e.state!=="quarantined")} onClick={()=>void action(()=>windowsPost(`/api/tasks/${taskId}/windows/installations`,{keys:[],ignore_keys:[item.key],idempotency_key:windowsUUID()}))}>{tr("不登记此安装")}</Button>

                </div>
              ))}
            </div>
          ),
      )}
      {view?.environments?.filter((e:any)=>e.state!=='ended').map((e:any)=>e.installation_review_required&&!e.installation_candidates?.length&&<div key={e.id} className="space-y-2 rounded border p-3 text-sm"><p>{tr("图形安装器没有可登记的安装记录。核对仅用于后续测试，不影响结束或删除任务。")}</p><Button variant="outline" disabled={busy||(!canControl&&e.state!=="quarantined")} onClick={()=>void action(()=>windowsPost(`/api/tasks/${taskId}/windows/installations`,{keys:[],idempotency_key:windowsUUID()}))}>{tr("确认没有需要登记的安装")}</Button></div>)}
      <p className="text-sm text-muted-foreground">{tr("Windows任务结束或删除后，软件和文件保留，卸载由用户自行操作。")}</p>
      <div className="space-y-2">
        <h4 className="text-sm font-medium">{tr("最近操作")}</h4>
        {view?.environments
          ?.filter((e: any) => ["quarantined","stopping","cleaning"].includes(e.state))
          .map((e: any) => (
            <div key={e.id} className="rounded border p-3 text-sm">
              <p>{tr("正在交还Windows桌面控制权")}</p>
              <p className="my-2 text-muted-foreground">{tr("安装的软件和Windows文件会保留，用户可在设备管理自行处理卸载。")}</p>
              <Button
                className="ms-3"
                variant="outline"
                disabled={busy}
                onClick={() => void action(() => windowsPost(`/api/windows/environments/${e.id}/release`, {}))}
              >
                {tr("重试交还桌面")}</Button>
            </div>
          ))}
        {view?.operations?.slice(0, 15).map((op: any) => (
          <div key={op.id} className="flex gap-4 border-b py-2 text-sm">
            <span>{op.kind}</span>
            <span>{op.state}</span>
            <span className="text-destructive">{op.error_code}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
