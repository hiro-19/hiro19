"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";


import * as React from "react";
import { useTaskSectionActive } from "@/components/team-workspace/task-section";

import { CheckIcon, CopyIcon, DownloadIcon, FileTextIcon } from "lucide-react";
import { toast } from "sonner";

import { DocumentView } from "@/components/document-view";
import { Button } from "@/components/ui/button";
import { RecordSurface, SurfaceBody, SurfaceHeader, SurfaceTitle } from "@/components/workbench-layout";
import { api } from "@/lib/api";
import { copyText } from "@/lib/utils";

export function ReportTab({ taskId }: { taskId: string }) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const visible = useTaskSectionActive();
  const [report, setReport] = React.useState<string>("");
  const [loading, setLoading] = React.useState(true);
  const [copied, setCopied] = React.useState(false);
  const [error, setError] = React.useState("");

  React.useEffect(() => { setReport(""); setLoading(true); }, [taskId]);
  React.useEffect(() => {
    if (!visible) return;
    let active = true;
    const load = () => api.report(taskId)
      .then((text) => {
        if (active) { setReport(text); setError(""); }
      })
      .catch((e) => {
        if (active) setError((e as Error).message || tr("报告加载失败"));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    void load();
    const timer = setInterval(load, 10000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [taskId, visible]);

  async function copy() {
    if (!report) return;
    const ok = await copyText(report);
    if (ok) {
      setCopied(true);
      toast.success(tr("已复制 Markdown"));
      setTimeout(() => setCopied(false), 1500);
    } else {
      toast.error(tr("复制失败，请手动选择文本复制"));
    }
  }

  let content: React.ReactNode;
  if (loading) {
    content = (
      <div className="flex flex-col items-center justify-center gap-2 rounded-md border border-dashed py-16 text-muted-foreground text-sm">
        <FileTextIcon className="size-8 opacity-40" />
        {tr("加载中…")}</div>
    );
  } else if (report) {
    content = (
      <DocumentView text={report} />
    );
  } else {
    content = (
      <div className="flex flex-col items-center justify-center gap-2 rounded-md border border-dashed py-16 text-muted-foreground text-sm">
        <FileTextIcon className="size-8 opacity-40" />
        {error || tr("暂无报告")}
      </div>
    );
  }

  return (
    <RecordSurface className="task-report-workspace">
      <SurfaceHeader className="flex-row items-center justify-between">
        <SurfaceTitle className="flex items-center gap-2 text-sm">
          <FileTextIcon className="size-4" /> {tr("任务报告")}</SurfaceTitle>
        <div className="flex gap-2">
          {report && <Button size="sm" variant="outline" onClick={() => {
            const url = URL.createObjectURL(new Blob([report], {type: "text/markdown;charset=utf-8"}));
            const link = document.createElement("a"); link.href = url; link.download = `task-${taskId}-report.md`; link.click();
            window.setTimeout(() => URL.revokeObjectURL(url), 1000);
          }}><DownloadIcon /> {" "}{tr("导出")}</Button>}
          {report && (
            <Button size="sm" variant="outline" onClick={copy}>
              {copied ? <CheckIcon /> : <CopyIcon />} {tr("复制")}</Button>
          )}
        </div>
      </SurfaceHeader>
      <SurfaceBody>{content}</SurfaceBody>
    </RecordSurface>
  );
}
