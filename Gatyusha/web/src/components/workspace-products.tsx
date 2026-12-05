"use client";
import { tr, getUILocale } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";


import * as React from "react";
import { FolderOpenIcon, RefreshCwIcon, Trash2Icon } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import type { WorkspaceTaskUsage, WorkspaceCleanupPlan, WorkspaceCleanupHistory } from "@/lib/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { RecordSurface, SurfaceBody } from "@/components/workbench-layout";

export function workspaceSize(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1073741824) return `${(n / 1048576).toFixed(1)} MB`;
  return `${(n / 1073741824).toFixed(1)} GB`;
}
const statusNames: Record<string, string> = {
  get created() { return tr("待启动"); },
  get running() { return tr("运行中"); },
  get paused() { return tr("已暂停"); },
  get done() { return tr("已完成"); },
  get failed() { return tr("已停止 / 失败"); },
  get timeout() { return tr("已超时"); },
  get cancelled() { return tr("已取消"); },
  get stopped() { return tr("已停止"); },
  get unknown() { return tr("无关联任务"); },
};

export function WorkspaceProducts({
  onBrowse,
  onClean,
  revision,
}: {
  onBrowse: (path: string) => void;
  onClean: (paths: string[]) => void;
  revision: number;
}) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [data, setData] = React.useState<{
    tasks: WorkspaceTaskUsage[];
    disk_bytes: number;
    file_count: number;
    scanned_at: number;
  } | null>(null);
  const [loading, setLoading] = React.useState(true),
    [error, setError] = React.useState("");
  const [search, setSearch] = React.useState(""),
    [status, setStatus] = React.useState("all"),
    [sort, setSort] = React.useState("size");
  const [selected, setSelected] = React.useState<string[]>([]),
    [history, setHistory] = React.useState<WorkspaceCleanupHistory[] | null>(null);
  const request = React.useRef(0);
  const load = React.useCallback(() => {
    const serial = ++request.current;
    setLoading(true);
    setError("");
    api
      .workspaceTasks()
      .then((r) => {
        if (serial !== request.current) return;
        setData(r);
        setSelected([]);
      })
      .catch((e) => {
        if (serial === request.current) setError((e as Error).message);
      })
      .finally(() => {
        if (serial === request.current) setLoading(false);
      });
  }, []);
  React.useEffect(() => {
    load();
    return () => {
      request.current++;
    };
  }, [load, revision]);
  const rows = React.useMemo(() => {
    const q = search.trim().toLowerCase().replace(/^#/, "");
    return (data?.tasks ?? [])
      .filter(
        (t) =>
          (!q || t.name.toLowerCase().includes(q) || String(t.task_id).includes(q)) &&
          (status === "all" ||
            (status === "ended"
              ? ["done", "failed", "timeout", "cancelled", "stopped"].includes(t.status)
              : t.status === status)),
      )
      .sort((a, b) =>
        sort === "files"
          ? b.file_count - a.file_count
          : sort === "time"
            ? b.mtime - a.mtime
            : b.disk_bytes - a.disk_bytes,
      );
  }, [data, search, status, sort, getUILocale()]);
  const eligible = rows.filter((t) => t.cleanable && t.file_count > 0).map((t) => t.path);
  const picked = (data?.tasks ?? []).filter((t) => selected.includes(t.path) && t.cleanable);
  const historyLoad = async () => {
    try {
      setHistory((await api.workspaceCleanupHistory()).items);
    } catch (e) {
      toast.error((e as Error).message);
    }
  };
  return (
    <>
      <RecordSurface>
        <SurfaceBody className="flex flex-wrap items-center gap-x-10 gap-y-3 py-4">
          <div>
            <div className="text-xs text-muted-foreground">{tr("任务文件占用")}</div>
            <div className="mt-1 text-xl font-semibold tabular-nums">{data ? workspaceSize(data.disk_bytes) : "—"}</div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">{tr("任务目录")}</div>
            <div className="mt-1 text-xl font-semibold tabular-nums">{data?.tasks.length ?? "—"}</div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">{tr("文件数")}</div>
            <div className="mt-1 text-xl font-semibold tabular-nums">{data?.file_count.toLocaleString(getUILocale()) ?? "—"}</div>
          </div>
          <div className="ms-auto flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={historyLoad}>
              {tr("清理记录")}</Button>
            <Button variant="outline" size="sm" onClick={load} disabled={loading}>
              <RefreshCwIcon className={loading ? "animate-spin" : ""} />
              {loading ? tr("统计中…") : tr("刷新统计")}
            </Button>
          </div>
        </SurfaceBody>
      </RecordSurface>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={tr("搜索任务名称或编号")}
          aria-label={tr("搜索任务产物")}
          className="h-9 max-w-xs"
        />
        <select
          aria-label={tr("任务状态")}
          className="h-9 rounded-md border bg-background px-3 text-sm"
          value={status}
          onChange={(e) => setStatus(e.target.value)}
        >
          <option value="all">{tr("全部状态")}</option>
          <option value="ended">{tr("已结束")}</option>
          <option value="running">{tr("运行中")}</option>
          <option value="paused">{tr("已暂停")}</option>
        </select>
        <select
          aria-label={tr("排序方式")}
          className="h-9 rounded-md border bg-background px-3 text-sm"
          value={sort}
          onChange={(e) => setSort(e.target.value)}
        >
          <option value="size">{tr("占用从大到小")}</option>
          <option value="files">{tr("文件数从多到少")}</option>
          <option value="time">{tr("最近修改")}</option>
        </select>
        <Button
          className="ms-auto"
          variant="outline"
          size="sm"
          disabled={!picked.length || loading}
          onClick={() => onClean(picked.map((t) => t.path))}
        >
          <Trash2Icon />
          {tr("清理所选")}{picked.length ? `（${picked.length}）` : ""}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        {tr("统计任务目录内文件的磁盘占用，不含原始流量和共享存储。")}{data && tr(" 更新于 {{v0}}", {v0: new Date(data.scanned_at).toLocaleTimeString(getUILocale())})}
      </p>
      {error && (
        <div role="alert" className="text-sm text-destructive">
          {tr("统计失败：")}{error}{" "}
          <Button variant="link" size="sm" onClick={load}>
            {tr("重试")}</Button>
        </div>
      )}
      <RecordSurface>
        <SurfaceBody className="overflow-x-auto p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-10">
                  <Checkbox
                    aria-label={tr("选择当前列表可清理任务")}
                    disabled={!eligible.length || loading}
                    checked={eligible.length > 0 && eligible.every((p) => selected.includes(p))}
                    onCheckedChange={(checked) =>
                      setSelected((cur) =>
                        checked ? [...new Set([...cur, ...eligible])] : cur.filter((p) => !eligible.includes(p)),
                      )
                    }
                  />
                </TableHead>
                <TableHead>{tr("任务")}</TableHead>
                <TableHead>{tr("状态")}</TableHead>
                <TableHead className="text-end">{tr("占用空间")}</TableHead>
                <TableHead className="text-end">{tr("文件数")}</TableHead>
                <TableHead>{tr("最后修改")}</TableHead>
                <TableHead className="text-end">{tr("操作")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {!rows.length && (
                <TableRow>
                  <TableCell colSpan={7} className="py-12 text-center text-muted-foreground">
                    {loading ? tr("正在统计任务文件…") : error ? tr("暂时无法读取") : tr("暂无任务产物")}
                  </TableCell>
                </TableRow>
              )}
              {rows.map((t) => (
                <TableRow key={t.path}>
                  <TableCell>
                    <Checkbox
                      aria-label={tr("选择任务 {{v0}}", {v0: t.task_id})}
                      checked={selected.includes(t.path)}
                      disabled={!t.cleanable || !t.file_count || loading}
                      onCheckedChange={(checked) =>
                        setSelected((cur) => (checked ? [...cur, t.path] : cur.filter((p) => p !== t.path)))
                      }
                    />
                  </TableCell>
                  <TableCell>
                    <button
                      type="button"
                      className="max-w-sm truncate text-start text-sm hover:underline"
                      onClick={() => onBrowse(t.path)}
                    >
                      {t.name}
                    </button>
                    <div className="text-xs text-muted-foreground">#{t.task_id}</div>
                  </TableCell>
                  <TableCell>
                    <Badge variant="outline">{statusNames[t.status] ?? t.status}</Badge>
                  </TableCell>
                  <TableCell className="text-end font-mono text-xs" title={tr("文件内容大小 {{v0}}", {v0: workspaceSize(t.bytes)})}>
                    {workspaceSize(t.disk_bytes)}
                    {t.incomplete && <span title={tr("部分文件无法统计")}> *</span>}
                  </TableCell>
                  <TableCell className="text-end tabular-nums text-sm">{t.file_count.toLocaleString(getUILocale())}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    {t.mtime
                      ? new Date(t.mtime).toLocaleString(getUILocale(), { dateStyle: "short", timeStyle: "short" })
                      : "—"}
                  </TableCell>
                  <TableCell>
                    <div className="flex justify-end gap-1">
                      <Button variant="ghost" size="sm" onClick={() => onBrowse(t.path)}>
                        <FolderOpenIcon />
                        {tr("文件")}</Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={!t.cleanable || !t.file_count || loading}
                        title={t.blocked_reason || tr("预览清理清单")}
                        onClick={() => onClean([t.path])}
                      >
                        <Trash2Icon />
                        {tr("清理")}</Button>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </SurfaceBody>
      </RecordSurface>
      <Dialog
        open={history !== null}
        onOpenChange={(open) => {
          if (!open) setHistory(null);
        }}
      >
        <DialogContent className="sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>{tr("清理记录")}</DialogTitle>
            <DialogDescription>{tr("记录手动清理的范围和结果。")}</DialogDescription>
          </DialogHeader>
          <div className="max-h-[60vh] overflow-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{tr("时间")}</TableHead>
                  <TableHead>{tr("范围")}</TableHead>
                  <TableHead>{tr("操作人")}</TableHead>
                  <TableHead>{tr("结果")}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {!history?.length && (
                  <TableRow>
                    <TableCell colSpan={4} className="py-8 text-center text-muted-foreground">
                      {tr("暂无清理记录")}</TableCell>
                  </TableRow>
                )}
                {history?.map((h) => (
                  <TableRow key={h.id}>
                    <TableCell className="whitespace-nowrap text-xs">
                      {new Date(h.ts).toLocaleString(getUILocale())}
                    </TableCell>
                    <TableCell className="max-w-sm break-all font-mono text-xs">
                      {h.payload.paths?.join("、")}
                    </TableCell>
                    <TableCell className="text-xs">{h.actor}</TableCell>
                    <TableCell className="text-xs" title={h.error}>
                      {!["completed", "partial"].includes(h.state)
                        ? (tr({ running: "清理中", failed: "失败", interrupted: "已中断" }[h.state]) ?? h.state)
                        : tr("已删除 {{v0}} 个文件，释放 {{v1}}{{v2}}", {v0: h.payload.removed_files ?? 0, v1: workspaceSize(h.payload.released_bytes ?? 0), v2: h.payload.failed?.length ? "，部分失败" : ""})}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

export function WorkspaceCleanupDialog({
  plan,
  busy,
  onClose,
  onConfirm,
}: {
  plan: WorkspaceCleanupPlan | null;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [filter, setFilter] = React.useState("");
  React.useEffect(() => setFilter(""), [plan?.token]);
  const files = plan?.items.filter((i) => i.kind !== "directory") ?? [];
  const matches = files.filter((i) => i.path.toLowerCase().includes(filter.toLowerCase()));
  return (
    <Dialog
      open={!!plan}
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent className="sm:max-w-4xl" showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle>{tr("清理预览")}</DialogTitle>
          <DialogDescription>
            {tr("删除所选范围内的普通文件，保留附件和已识别的证据。未登记文件请人工核对；删除后无法恢复。")}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
          <span>
            {tr("待删除")}<strong>{plan?.removable_files ?? 0}</strong> {tr("个文件")}</span>
          <span>
            {tr("预计释放")}<strong>{workspaceSize(plan?.removable_disk_bytes ?? 0)}</strong>
          </span>
          <span>
            {tr("保留")}<strong>{plan?.protected_files ?? 0}</strong> {tr("个受保护文件")}</span>
        </div>
        <Input
          aria-label={tr("筛选预览文件")}
          placeholder={tr("筛选文件路径")}
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <div className="max-h-[45vh] overflow-auto rounded-md border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{tr("文件")}</TableHead>
                <TableHead className="text-end">{tr("大小")}</TableHead>
                <TableHead>{tr("处理")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {matches.slice(0, 500).map((i) => (
                <TableRow key={i.path}>
                  <TableCell className="max-w-xl break-all whitespace-normal font-mono text-xs">{i.path}</TableCell>
                  <TableCell className="text-end whitespace-nowrap text-xs">{workspaceSize(i.bytes)}</TableCell>
                  <TableCell
                    className={i.protected_reason ? "text-xs text-muted-foreground" : "text-xs text-destructive"}
                  >
                    {i.protected_reason ? tr("保留：{{v0}}", {v0: i.protected_reason}) : tr("删除")}
                  </TableCell>
                </TableRow>
              ))}
              {!matches.length && (
                <TableRow>
                  <TableCell colSpan={3} className="py-8 text-center text-muted-foreground">
                    {tr("没有匹配的文件")}</TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
        {matches.length > 500 && (
          <p className="text-xs text-muted-foreground">{tr("显示前 500 项，共 {{v0}} 项；可按路径筛选查看。", {v0: matches.length})}</p>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            {tr("取消")}</Button>
          <Button variant="destructive" disabled={busy || !plan?.removable_files} onClick={onConfirm}>
            {busy ? tr("清理中…") : tr("确认删除")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
