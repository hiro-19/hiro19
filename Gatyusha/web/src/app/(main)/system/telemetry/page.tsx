"use client";
import { tr, getUILocale } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";

import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { telemetryStatus, telemetryEvent, telemetryDecision, type TelemetryStatus } from "@/lib/telemetry";
const states: Record<string, string> = {
  pending: "待发送",
  sending: "发送中",
  retry: "等待重试",
  sent: "已确认接收",
  failed: "发送失败",
  cancelled: "已取消",
};
const types: Record<string, string> = {
  "task.started": "任务开始",
  "task.finished": "任务结束",
  "task.results_updated": "任务结果更新",
};
export default function TelemetryPage() {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [status, setStatus] = useState<TelemetryStatus | null>(null),
    [error, setError] = useState(""),
    [preview, setPreview] = useState<unknown>(null),
    [loading, setLoading] = useState(false),
    [consentFailed, setConsentFailed] = useState(false);
  useEffect(() => {
    setConsentFailed(new URLSearchParams(window.location.search).get("consent") === "failed");
  }, []);
  const load = useCallback(() => {
    setError("");
    telemetryStatus()
      .then(setStatus)
      .catch((e) => setError(e.message));
  }, []);
  useEffect(load, [load]);
  async function view(id: string) {
    setLoading(true);
    setError("");
    try {
      setPreview((await telemetryEvent(id)).payload);
    } catch (e) {
      setError(e instanceof Error ? e.message : tr("读取失败"));
    } finally {
      setLoading(false);
    }
  }
  async function disable() {
    if (!status) return;
    setLoading(true);
    setError("");
    try {
      setStatus(await telemetryDecision(false, status.policy.version));
      setPreview(null);
      setConsentFailed(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : tr("关闭失败，请重试"));
    } finally {
      setLoading(false);
    }
  }
  return (
    <div className="mx-auto max-w-4xl space-y-7 p-5 md:p-8">
      <header className="flex items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">{tr("数据回传")}</h1>
          <p className="mt-2 text-sm text-muted-foreground">{tr("查看本机回传状态与发送记录。")}</p>
        </div>
        <Button variant="outline" onClick={load}>
          {tr("刷新")}</Button>
      </header>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {consentFailed && (
        <p role="alert" className="text-sm text-destructive">
          {tr("登录成功，但本次回传授权未能确认保存。当前状态以下方显示为准，可重新登录后再次选择。")}</p>
      )}
      {!status ? (
        <p role="status">{tr("正在读取本机回传设置…")}</p>
      ) : (
        <>
          <div className="rounded-xl border p-4 text-sm">
            <strong>{status.enabled ? tr("当前已开启后台回传") : tr("当前未开启回传")}</strong>
            {status.receipt && (
              <p className="mt-2 text-muted-foreground">
                {tr("最近确认：")}{new Date(status.receipt.confirmed_at).toLocaleString(getUILocale())} · {status.receipt.actor}
              </p>
            )}
            {status.receipt && !status.receipt.current && (
              <p className="mt-2 text-muted-foreground">{tr("接收方或说明版本已变化，旧授权已暂停使用，需要重新明确确认。")}</p>
            )}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
            <p className="text-muted-foreground">
              {tr("回传说明与确认位于登录或初始化时的免责声明中；关闭后，下次确认“声明及数据回传”会重新授权。")}</p>
            <Button variant="outline" disabled={loading || !status.receipt?.enabled} onClick={() => void disable()}>
              {tr("关闭回传并清空待发送内容")}</Button>
          </div>
          <section className="space-y-3">
            <h2 className="font-semibold">{tr("最近发送记录")}</h2>
            <p className="text-xs leading-6 text-muted-foreground">
              {tr("本机最多展示最近 20 条；发送队列和已发送预览保留 7 天。只有接收端返回匹配的事件确认才标记为“已确认接收”。")}</p>
            {!status.events.length ? (
              <p className="text-sm text-muted-foreground">{tr("暂无回传记录。未授权期间和授权前的任务不会补发。")}</p>
            ) : (
              status.events.map((event) => (
                <article key={event.id} className="rounded-xl border p-4 text-sm">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium">{tr(types[event.event_type]) ?? event.event_type}</span>
                    <span>{tr(states[event.state]) ?? event.state}</span>
                  </div>
                  <p className="mt-2 break-all font-mono text-xs text-muted-foreground">{tr("事件编号：{{v0}}", {v0: event.id})}</p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {new Date(event.created_at).toLocaleString(getUILocale())} {" "}{tr("· 尝试")}{" "}{event.attempts} {tr("次")}{event.last_error ? " · " + event.last_error : ""}
                  </p>
                  {event.has_payload && (
                    <Button
                      className="mt-3"
                      size="sm"
                      variant="outline"
                      disabled={loading}
                      onClick={() => void view(event.id)}
                    >
                      {tr("查看发送内容")}</Button>
                  )}
                </article>
              ))
            )}
          </section>
          {preview !== null && (
            <section className="space-y-3">
              <div className="flex justify-between">
                <h2 className="font-semibold">{tr("脱敏后的实际发送内容")}</h2>
                <Button size="sm" variant="ghost" onClick={() => setPreview(null)}>
                  {tr("关闭预览")}</Button>
              </div>
              <pre className="max-h-[32rem] overflow-auto whitespace-pre-wrap break-all rounded-xl border bg-muted/30 p-4 text-xs">
                {JSON.stringify(preview, null, 2)}
              </pre>
            </section>
          )}
        </>
      )}
    </div>
  );
}
