"use client";
import { tr, getUILocale } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";

import { HelpButton } from "@/components/user-guide";
import { useState } from "react";

import { Fingerprint, RefreshCw } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { http } from "@/lib/api";

type Observation = {
  id: string;
  product: string;
  version: string;
  family: string;
  rule_id: string;
  url: string;
  method: string;
  observed_at: string;
  evidence: string;
  locations: string[];
  material_id: string;
  response_sha256: string;
  favicon_sha256?: string;
};
type Results = {
  enabled: boolean;
  orchestration?: { bootstrap_state: string; revision: string; planner_revision: string; settlement_outcome: string };
  observations: Observation[];
  jobs: { state: string; count: number; missing_count: number }[];
};
export function AssetFingerprints({ taskId, assetId }: { taskId: number; assetId: number }) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [evidenceId, setEvidenceId] = useState<string | null>(null);
  const [open, setOpen] = useState(false),
    [data, setData] = useState<Results | null>(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const load = async () => {
    setBusy(true);
    try {
      setData(await http<Results>(`/fingerprints/observations?task_id=${taskId}&asset_id=${assetId}`));
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        className="mt-1 h-6 px-0 text-muted-foreground text-xs"
        onClick={() => {
          setOpen(true);
          void load();
        }}
      >
        <Fingerprint className="size-3" />
        {tr("指纹依据")}</Button>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent className="settings-detail-sheet overflow-y-auto data-[side=right]:w-full data-[side=right]:sm:max-w-3xl">
          <SheetHeader>
            <SheetTitle>{tr("资产指纹依据")}</SheetTitle>
            <SheetDescription className="sr-only">{tr("操作与参数说明")}</SheetDescription><HelpButton topic="fingerprints" />
          </SheetHeader>
          <div className="space-y-4 p-4">
            <Button variant="outline" size="sm" disabled={busy} onClick={() => void load()}>
              <RefreshCw className="size-3" />
              {tr("刷新结果")}</Button>
            {error && (
              <p role="alert" className="text-destructive text-sm">
                {error}
              </p>
            )}
            {data && !data.enabled && (
              <p className="text-muted-foreground text-sm">{tr("当前已关闭自动识别，历史依据仍可查看。")}</p>
            )}
            {data?.orchestration && (
              <div className="space-y-1 rounded-lg border p-3 text-muted-foreground text-xs">
                <p>
                  {tr("入口采集：")}{tr((
                    {
                      pending: "等待开始",
                      running: "采集中",
                      done: "已完成",
                      partial: "部分未完成",
                      disabled: "已关闭",
                    } as Record<string, string>
                  )[data.orchestration.bootstrap_state]) ?? data.orchestration.bootstrap_state}
                </p>
                <p>
                  {tr("指纹修订")}{data.orchestration.revision} {" "}{tr("· 规划已审阅至")}{" "}{data.orchestration.planner_revision ?? "0"}
                </p>
                {data.orchestration.settlement_outcome === "timed_out" && (
                  <p>{tr("收尾等待已到上限，仍有未处理材料或未审阅结果，请结合任务记录查看缺口。")}</p>
                )}
              </div>
            )}
            {data?.jobs.some((j) => j.state === "pending" || j.state === "running") && (
              <p className="text-muted-foreground text-sm">{tr("识别正在排队或处理中。")}</p>
            )}
            {data?.jobs.some((j) => j.missing_count > 0) && (
              <p className="text-muted-foreground text-sm">{tr("部分规则缺少图标材料，尚不能判断。")}</p>
            )}
            {data?.jobs.some((j) => j.state === "failed") && (
              <p className="text-destructive text-sm">{tr("部分识别未完成，请检查指纹服务后重试。")}</p>
            )}
            {data && !data.observations.length && (
              <p className="rounded-lg border p-4 text-muted-foreground text-sm">
                {tr("暂无指纹命中。任务需要先获得入口响应；未命中不表示不存在相关产品。")}</p>
            )}
            {data?.observations.map((item) => (
              <div key={item.id} className="space-y-2 border-b py-4">
                <div className="flex flex-wrap items-center gap-2 font-medium">
                  {item.product}
                  {item.version && <span>{item.version}</span>}
                  <Badge variant="secondary">{item.family}</Badge>
                </div>
                <p className="break-all font-mono text-xs">
                  {item.method} {item.url}
                </p>
                <p className="text-muted-foreground text-xs">
                  {new Date(item.observed_at).toLocaleString(getUILocale())} · {item.locations.join("、")}
                </p>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setEvidenceId(evidenceId === item.id ? null : item.id)}
                >
                  {evidenceId === item.id ? tr("关闭证据") : tr("查看证据")}
                </Button>
                {evidenceId === item.id && (
                  <div className="mt-2 space-y-2 break-all text-muted-foreground">
                    <p>{tr("规则：")}{item.rule_id}</p>
                    <p>{tr("响应 SHA256：")}{item.response_sha256}</p>
                    {item.favicon_sha256 && <p>{tr("图标 SHA256：")}{item.favicon_sha256}</p>}
                    <p>{tr("材料：")}{item.material_id}</p>
                    <p>{item.evidence}</p>
                  </div>
                )}
              </div>
            ))}
          </div>
        </SheetContent>
      </Sheet>
    </>
  );
}
