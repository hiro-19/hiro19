"use client";
import { tr, getUILocale } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";

import { FindingVerificationPanel } from "@/components/finding-verification-panel";

import * as React from "react";

import Link from "next/link";

import { ArrowLeftIcon, ArrowUpRightIcon, ShieldAlertIcon } from "lucide-react";
import { toast } from "sonner";

import { FindingReportPanel } from "@/components/finding-report-panel";
import { CopyButton } from "@/components/copy-button";
import { FindingRetestPanel } from "@/components/finding-retest-panel";
import { FindingTrafficPanel } from "@/components/finding-traffic-panel";
import { DocumentView } from "@/components/document-view";
import { StatusBadge } from "@/components/status-badge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { RecordSurface, SurfaceBody, SurfaceHeader, SurfaceTitle } from "@/components/workbench-layout";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger } from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { SidebarTrigger } from "@/components/ui/sidebar";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { api } from "@/lib/api";
import { statusMeta } from "@/lib/status";
import type { Finding, FindingStatus, Severity } from "@/lib/types";

import { FindingLineageView } from "@/app/(main)/function/findings/detail/lineage";

const SEVERITIES: Severity[] = ["critical", "high", "medium", "low"];
const FINDING_STATUSES: FindingStatus[] = [
  "pending",
  "in_progress",
  "confirmed",
  "resolved",
  "fixed",
  "false_positive",
  "ignored",
  "duplicate",
  "risk_accepted",
];

function fmtTime(ts: string) {
  return new Date(ts).toLocaleString(getUILocale());
}

// FieldRow is one label/value line in the right-hand status panel.
function FieldRow({ label, children }: { label: string; children: React.ReactNode }) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  return (
    <div className="flex min-w-0 items-start justify-between gap-3 border-b border-border/60 py-3">
      <span className="shrink-0 pt-0.5 text-xs text-muted-foreground">{label}</span>
      <div className="flex min-w-0 flex-col items-end gap-1 text-end text-sm">{children}</div>
    </div>
  );
}

export function FindingDetail({
  id,
  contextTaskId = "",
  embedded = false,
  refreshKey,
  onUpdated,
}: {
  id: string;
  contextTaskId?: string;
  embedded?: boolean;
  refreshKey?: string;
  onUpdated?: (finding: Finding) => void;
}) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [finding, setFinding] = React.useState<Finding | null>(null);
  const [loaded, setLoaded] = React.useState(false);
  const [tab, setTab] = React.useState("overview");

  const load = React.useCallback(() => {
    if (!id) {
      setLoaded(true);
      return;
    }
    api
      .getFinding(id, contextTaskId || undefined)
      .then((f) => setFinding(f))
      .catch(() => setFinding(null))
      .finally(() => setLoaded(true));
  }, [contextTaskId, id]);
  React.useEffect(() => {
    load();
  }, [load, refreshKey]);

  const changeSeverity = React.useCallback(
    async (next: Severity) => {
      if (!finding || finding.inherited || next === finding.severity) return;
      const prev = finding.severity;
      setFinding({ ...finding, severity: next });
      try {
        const updated = await api.setFindingSeverity(id, next);
        setFinding(updated);
        onUpdated?.(updated);
        toast.success(tr("严重等级已改为「{{v0}}」", {v0: statusMeta("severity", next).label}));
      } catch (e) {
        setFinding((cur) => (cur ? { ...cur, severity: prev } : cur));
        toast.error(tr("更新失败：") + (e as Error).message);
      }
    },
    [finding, id, onUpdated],
  );

  const changeStatus = React.useCallback(
    async (next: FindingStatus) => {
      if (!finding || finding.inherited || next === finding.status) return;
      const prev = finding.status;
      setFinding({ ...finding, status: next });
      try {
        const updated = await api.setFindingStatus(id, next);
        setFinding(updated);
        onUpdated?.(updated);
        toast.success(tr("处理状态已改为「{{v0}}」", {v0: statusMeta("finding", next).label}));
      } catch (e) {
        setFinding((cur) => (cur ? { ...cur, status: prev } : cur));
        toast.error(tr("更新失败：") + (e as Error).message);
      }
    },
    [finding, id, onUpdated],
  );

  if (!finding) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-10 text-center">
        <p className="text-muted-foreground">{loaded ? tr("未找到发现 {{v0}}", {v0: id}) : tr("加载中…")}</p>
        {loaded && (
          <Button asChild variant="outline">
            <Link href="/function/findings">
              <ArrowLeftIcon /> {tr("返回发现列表")}</Link>
          </Button>
        )}
      </div>
    );
  }

  const title = finding.name || finding.vulnclass || "未分类";

  return (
    <Tabs value={tab} onValueChange={setTab} className="finding-details-tabs flex min-w-0 flex-1 flex-col gap-0">
      <header className="sticky top-0 z-10 flex shrink-0 flex-col gap-3 border-b bg-background/95 px-4 py-4 backdrop-blur lg:px-5">
        <div className="flex flex-wrap items-start gap-2">
          {!embedded && (
            <>
              <SidebarTrigger />
              <Button asChild variant="ghost" size="icon-sm">
                <Link href="/function/findings">
                  <ArrowLeftIcon />
                </Link>
              </Button>
            </>
          )}
          <StatusBadge domain="severity" value={finding.severity} dot />
          <h1 className="min-w-0 flex-1 text-base font-semibold leading-relaxed">{title}</h1>
          <code className="text-xs text-muted-foreground">#{finding.id}</code>
        </div>
        {finding.inherited && (
          <p className="text-xs text-muted-foreground">{tr("来源任务 #")}{finding.source_task_id} {" "}{tr("· 只读")}</p>
        )}
        <TabsList>
          <TabsTrigger value="overview">{tr("概览")}</TabsTrigger>
          <TabsTrigger value="evidence">{tr("证据")}</TabsTrigger>
          <TabsTrigger value="lineage">{tr("发现路径")}</TabsTrigger>
          <TabsTrigger value="review">{tr("复核")}</TabsTrigger>
          <TabsTrigger value="report">{tr("报告")}</TabsTrigger>
        </TabsList>
      </header>
      <div className="min-w-0 flex-1 p-4 lg:p-5">
        <TabsContent value="overview" className="mt-0">
          <p className="finding-overview-summary">{finding.summary || tr("暂无摘要")}</p>
          <div className="finding-properties">
            {/* 严重等级 */}
            <FieldRow label={tr("严重等级")}>
              {finding.inherited ? (
                <StatusBadge domain="severity" value={finding.severity} dot />
              ) : (
                <Select value={finding.severity} onValueChange={(v) => changeSeverity(v as Severity)}>
                  <SelectTrigger size="sm" className="h-7 w-auto border-none px-1 shadow-none focus-visible:ring-0">
                    <StatusBadge domain="severity" value={finding.severity} dot />
                  </SelectTrigger>
                  <SelectContent position="popper" align="end">
                    <SelectGroup>
                      {SEVERITIES.map((sv) => (
                        <SelectItem key={sv} value={sv}>
                          {statusMeta("severity", sv).label}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              )}
            </FieldRow>

            {/* 处理状态 */}
            <FieldRow label={tr("处理状态")}>
              {finding.inherited ? (
                <StatusBadge domain="finding" value={finding.status} dot />
              ) : (
                <Select value={finding.status} onValueChange={(v) => changeStatus(v as FindingStatus)}>
                  <SelectTrigger size="sm" className="h-7 w-auto border-none px-1 shadow-none focus-visible:ring-0">
                    <StatusBadge domain="finding" value={finding.status} dot />
                  </SelectTrigger>
                  <SelectContent position="popper" align="end">
                    <SelectGroup>
                      {FINDING_STATUSES.map((st) => (
                        <SelectItem key={st} value={st}>
                          {statusMeta("finding", st).label}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              )}
            </FieldRow>

            {/* 漏洞类型 */}
            <FieldRow label={tr("漏洞类型")}>
              {finding.vulnclass ? (
                <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">{finding.vulnclass}</code>
              ) : (
                <span className="text-muted-foreground">—</span>
              )}
            </FieldRow>

            {/* 涉及资产 */}
            <FieldRow label={tr("涉及资产")}>
              {finding.assets && finding.assets.length > 0 ? (
                <div className="flex flex-wrap justify-end gap-1">
                  {finding.assets.map((a) => (
                    <code
                      key={a.id}
                      className="max-w-[16rem] truncate rounded bg-muted px-1.5 py-0.5 font-mono text-xs"
                      title={`${a.type} · ${a.label}`}
                    >
                      {a.label}
                    </code>
                  ))}
                </div>
              ) : (
                <span className="text-muted-foreground">—</span>
              )}
            </FieldRow>

            {/* 所属任务 */}
            <FieldRow label={tr("所属任务")}>
              {finding.task_id ? (
                <Link
                  href={`/function/tasks/detail?id=${finding.task_id}`}
                  className="inline-flex max-w-[16rem] items-center gap-1 text-primary hover:underline"
                  title={finding.task_description}
                >
                  <span className="truncate">{finding.task_description || `#${finding.task_id}`}</span>
                  <ArrowUpRightIcon className="size-3 shrink-0" />
                </Link>
              ) : (
                <span className="text-muted-foreground">{tr("—（任务已删除）")}</span>
              )}
            </FieldRow>

            {/* 发现时间 */}
            <FieldRow label={tr("发现时间")}>
              <span className="tabular-nums">{fmtTime(finding.ts)}</span>
            </FieldRow>
          </div>
        </TabsContent>
        <TabsContent value="evidence" className="mt-0 space-y-5">
          <RecordSurface>
            <SurfaceHeader>
              <SurfaceTitle>{tr("证据与复现")}</SurfaceTitle>
            </SurfaceHeader>
            <SurfaceBody>
              {finding.evidence ? (
                <pre className="max-h-[60vh] overflow-auto whitespace-pre-wrap break-words rounded-lg bg-muted p-4 text-xs leading-relaxed">
                  {finding.evidence}
                </pre>
              ) : (
                <p className="text-sm text-muted-foreground">{tr("尚无证据正文")}</p>
              )}
            </SurfaceBody>
          </RecordSurface>
          <FindingTrafficPanel
            key={id}
            findingId={id}
            contextTask={contextTaskId || undefined}
            readOnly={finding.inherited}
            onChanged={load}
          />
        </TabsContent>
        <TabsContent value="lineage" className="mt-0">
          <FindingLineageView findingId={finding.id} />
        </TabsContent>
        <TabsContent value="review" className="mt-0 space-y-5">
          <FindingVerificationPanel findingId={id} />
          <FindingRetestPanel key={id} findingId={id} readOnly={finding.inherited} onCompleted={load} />
        </TabsContent>
        <TabsContent value="report" className="mt-0">
          <FindingReportPanel key={id} finding={finding} onUpdated={load} />
        </TabsContent>
      </div>
    </Tabs>
  );
}
