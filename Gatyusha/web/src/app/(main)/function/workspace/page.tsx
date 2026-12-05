"use client";
import { tr, getUILocale } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";

import {TaskResourceProducts} from "@/components/task-resource-products";

import * as React from "react";
import { WorkspaceCleanupDialog, workspaceSize } from "@/components/workspace-products";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Checkbox } from "@/components/ui/checkbox";

import {
  DownloadIcon,
  FileIcon,
  FolderIcon,
  FolderPlusIcon,
  HardDriveIcon,
  RefreshCwIcon,
  SaveIcon,
  Trash2Icon,
  UploadIcon,
  XIcon,
} from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { RecordSurface, SurfaceBody } from "@/components/workbench-layout";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { WorkspaceHeader } from "@/components/workspace-header";
import { api } from "@/lib/api";
import type { WorkspaceEntry, WorkspaceFile, WorkspaceCleanupPlan } from "@/lib/types";
import { cn } from "@/lib/utils";

function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(1)} GB`;
}
function fmtTime(ms: number): string {
  return new Date(ms).toLocaleString(getUILocale(), {
    year: "2-digit",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

type EditState = {
  file: WorkspaceFile;
  content: string;
  dirty: boolean;
  saving: boolean;
};

export default function WorkspacePage() {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [view, setView] = React.useState("tasks");
  const [revision, setRevision] = React.useState(0);
  const [selected, setSelected] = React.useState<string[]>([]);
  const [plan, setPlan] = React.useState<WorkspaceCleanupPlan | null>(null);
  const [preparing, setPreparing] = React.useState(false),
    [cleaning, setCleaning] = React.useState(false);
  const cleanupRequest = React.useRef(0);
  const [path, setPath] = React.useState("");
  const [entries, setEntries] = React.useState<WorkspaceEntry[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [edit, setEdit] = React.useState<EditState | null>(null);
  const [mkdirOpen, setMkdirOpen] = React.useState(false);
  const [mkdirName, setMkdirName] = React.useState("");
  const uploadRef = React.useRef<HTMLInputElement>(null);

  const fileRequest = React.useRef(0);
  const listRequest = React.useRef(0);
  const [opening, setOpening] = React.useState(false);
  const closePreview = () => {
    if (edit?.saving || (edit?.dirty && !window.confirm(tr("放弃未保存的文件修改？")))) return;
    fileRequest.current++;
    setOpening(false);
    setEdit(null);
  };

  const load = React.useCallback((p: string) => {
    const serial = ++listRequest.current;
    setLoading(true);
    setSelected([]);
    api
      .workspaceList(p)
      .then((r) => {
        if (serial !== listRequest.current) return;
        setEntries(r.entries);
        setPath(r.path);
      })
      .catch((e) => {
        if (serial === listRequest.current) toast.error(tr("读取目录失败：{{v0}}", {v0: (e as Error).message}));
      })
      .finally(() => {
        if (serial === listRequest.current) setLoading(false);
      });
  }, []);

  React.useEffect(() => {
    const query = new URLSearchParams(window.location.search),
      requested = query.get("path");
    if (requested) {
      setView("files");
      load(requested);
    } else load("");
  }, [load]);

  const crumbs = React.useMemo(() => {
    const parts = path ? path.split("/") : [];
    const acc: { name: string; path: string }[] = [{ name: "工作空间", path: "" }];
    let cur = "";
    for (const part of parts) {
      cur = cur ? `${cur}/${part}` : part;
      acc.push({ name: part, path: cur });
    }
    return acc;
  }, [path, getUILocale()]);

  const openFile = (e: WorkspaceEntry) => {
    if (edit?.saving || (edit?.dirty && !window.confirm(tr("放弃未保存的文件修改并打开其他文件？")))) return;
    const request = ++fileRequest.current;
    setOpening(true);
    api
      .workspaceRead(e.path)
      .then((f) => {
        if (request === fileRequest.current)
          setEdit({ file: f, content: f.content ?? "", dirty: false, saving: false });
      })
      .catch((err) => {
        if (request === fileRequest.current) toast.error(tr("打开文件失败：{{v0}}", {v0: (err as Error).message}));
      })
      .finally(() => {
        if (request === fileRequest.current) setOpening(false);
      });
  };

  const saveFile = () => {
    if (!edit) return;
    setEdit({ ...edit, saving: true });
    api
      .workspaceWrite(edit.file.path, edit.content)
      .then(() => {
        toast.success(tr("已保存"));
        setEdit((cur) => (cur ? { ...cur, dirty: false, saving: false } : cur));
        load(path);
      })
      .catch((err) => {
        toast.error(tr("保存失败：{{v0}}", {v0: (err as Error).message}));
        setEdit((cur) => (cur ? { ...cur, saving: false } : cur));
      });
  };

  const prepareCleanup = async (paths: string[]) => {
    const request = ++cleanupRequest.current;
    setPreparing(true);
    try {
      const next = await api.workspaceCleanupPreview(paths);
      if (request === cleanupRequest.current) setPlan(next);
    } catch (e) {
      if (request === cleanupRequest.current) toast.error((e as Error).message);
    } finally {
      if (request === cleanupRequest.current) setPreparing(false);
    }
  };
  const executeCleanup = async () => {
    if (!plan) return;
    setCleaning(true);
    try {
      const result = await api.workspaceCleanup(plan.token);
      setPlan(null);
      setEdit(null);
      setRevision((n) => n + 1);
      setSelected([]);
      if (result.failed.length)
        toast.error(tr("已删除 {{v0}} 个文件，部分失败：{{v1}}", {v0: result.removed_files, v1: result.failed[0].error}));
      else toast.success(tr("已删除 {{v0}} 个文件，释放 {{v1}}", {v0: result.removed_files, v1: workspaceSize(result.released_bytes)}));
      if (view === "files") {
        const query = new URLSearchParams(window.location.search);
        query.delete("path");
        window.history.replaceState(null, "", window.location.pathname + (query.size ? "?" + query.toString() : ""));
        load("");
      }
    } catch (e) {
      toast.error((e as Error).message);
      setPlan(null);
    } finally {
      setCleaning(false);
    }
  };
  const browse = (target: string) => {
    setView("files");
    setEdit(null);
    load(target);
    const query = new URLSearchParams(window.location.search);
    query.set("path", target);
    window.history.replaceState(null, "", window.location.pathname + "?" + query.toString());
  };
  const del = (e: WorkspaceEntry) => {
    void prepareCleanup([e.path]);
  };

  const doUpload = (files: FileList | null) => {
    if (!files || files.length === 0) return;
    api
      .workspaceUpload(path, Array.from(files))
      .then((r) => {
        toast.success(tr("已上传 {{v0}} 个文件", {v0: r.uploaded}));
        load(path);
      })
      .catch((err) => toast.error(tr("上传失败：{{v0}}", {v0: (err as Error).message})))
      .finally(() => {
        if (uploadRef.current) uploadRef.current.value = "";
      });
  };

  const doMkdir = () => {
    const name = mkdirName.trim();
    if (!name) return;
    const target = path ? `${path}/${name}` : name;
    api
      .workspaceMkdir(target)
      .then(() => {
        toast.success(tr("已创建目录"));
        setMkdirOpen(false);
        setMkdirName("");
        load(path);
      })
      .catch((err) => toast.error(tr("创建失败：{{v0}}", {v0: (err as Error).message})));
  };

  return (
    <div className="flex flex-col gap-4">
      <WorkspaceHeader title={tr("工作空间")} compact />
      <Tabs value={view} onValueChange={setView}>
        <TabsList>
          <TabsTrigger value="tasks">{tr("任务产物")}</TabsTrigger>
          <TabsTrigger value="files">{tr("文件浏览")}</TabsTrigger>
        </TabsList>
      </Tabs>
      {preparing && (
        <div role="status" className="text-sm text-muted-foreground">
          {tr("正在生成清理预览…")}</div>
      )}
      {view === "tasks" && (
        <TaskResourceProducts
          revision={revision}
          onBrowse={browse}
        />
      )}
      {view === "files" && (
        <>
          {/* 头部：面包屑 + 操作 */}
          <div className="workspace-toolbar flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-1 text-sm">
              <HardDriveIcon className="text-muted-foreground me-1 size-4 shrink-0" />
              {crumbs.map((c, i) => (
                <React.Fragment key={c.path}>
                  {i > 0 && <span className="text-muted-foreground">/</span>}
                  <button
                    type="button"
                    onClick={() => load(c.path)}
                    className={cn(
                      "max-w-[160px] truncate rounded px-1.5 py-0.5 hover:bg-accent",
                      i === crumbs.length - 1 ? "text-foreground font-medium" : "text-muted-foreground",
                    )}
                  >
                    {c.name}
                  </button>
                </React.Fragment>
              ))}
            </div>
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={!selected.length || preparing || cleaning}
                onClick={() => prepareCleanup(selected)}
              >
                <Trash2Icon />
                {tr("清理所选")}{selected.length ? `（${selected.length}）` : ""}
              </Button>
              <Button variant="outline" size="sm" onClick={() => setMkdirOpen(true)}>
                <FolderPlusIcon /> {tr("新建文件夹")}</Button>
              <Button variant="outline" size="sm" onClick={() => uploadRef.current?.click()}>
                <UploadIcon /> {tr("上传")}</Button>
              <Button variant="ghost" size="icon" className="size-8" onClick={() => load(path)} title={tr("刷新")}>
                <RefreshCwIcon className={cn("size-4", loading && "animate-spin")} />
              </Button>
              <input
                ref={uploadRef}
                type="file"
                multiple
                className="hidden"
                onChange={(e) => doUpload(e.target.files)}
              />
            </div>
          </div>

          <div className="workspace-file-layout">
            <RecordSurface className="workspace-file-list">
              <SurfaceBody className="p-0">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-10">
                        <Checkbox
                          aria-label={tr("选择当前目录文件")}
                          disabled={loading || !entries.length}
                          checked={entries.length > 0 && entries.every((e) => selected.includes(e.path))}
                          onCheckedChange={(checked) => setSelected(checked ? entries.map((e) => e.path) : [])}
                        />
                      </TableHead>
                      <TableHead>{tr("名称")}</TableHead>
                      <TableHead className="w-28 text-end">{tr("大小")}</TableHead>
                      <TableHead className="w-40">{tr("修改时间")}</TableHead>
                      <TableHead className="w-24 text-end">{tr("操作")}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {entries.length === 0 && (
                      <TableRow>
                        <TableCell colSpan={5} className="text-muted-foreground py-10 text-center text-sm">
                          {loading ? tr("加载中…") : tr("空目录")}
                        </TableCell>
                      </TableRow>
                    )}
                    {entries.map((e) => (
                      <TableRow key={e.path} data-selected={edit?.file.path === e.path}>
                        <TableCell>
                          <Checkbox
                            aria-label={tr("选择 {{v0}}", {v0: e.name})}
                            checked={selected.includes(e.path)}
                            onCheckedChange={(checked) =>
                              setSelected((cur) => (checked ? [...cur, e.path] : cur.filter((p) => p !== e.path)))
                            }
                          />
                        </TableCell>
                        <TableCell>
                          <button
                            type="button"
                            onClick={() => (e.dir ? load(e.path) : openFile(e))}
                            className="flex items-center gap-2 text-start hover:underline"
                          >
                            {e.dir ? (
                              <FolderIcon className="size-4 shrink-0 text-blue-500" />
                            ) : (
                              <FileIcon className="text-muted-foreground size-4 shrink-0" />
                            )}
                            <span className="truncate font-mono text-sm">{e.name}</span>
                          </button>
                        </TableCell>
                        <TableCell className="text-muted-foreground text-end font-mono text-xs">
                          {e.dir ? "—" : fmtSize(e.size)}
                        </TableCell>
                        <TableCell className="text-muted-foreground text-xs">{fmtTime(e.mtime)}</TableCell>
                        <TableCell>
                          <div className="flex items-center justify-end gap-1">
                            {!e.dir && (
                              <Button
                                variant="ghost"
                                size="icon"
                                className="size-7"
                                title={tr("下载")}
                                onClick={() =>
                                  api
                                    .workspaceDownload(e.path)
                                    .catch((err) => toast.error(tr("下载失败：{{v0}}", {v0: (err as Error).message})))
                                }
                              >
                                <DownloadIcon className="size-3.5" />
                              </Button>
                            )}
                            <Button
                              variant="ghost"
                              size="icon"
                              className="text-destructive size-7"
                              title={tr("预览清理")}
                              disabled={preparing || cleaning}
                              onClick={() => del(e)}
                            >
                              <Trash2Icon className="size-3.5" />
                            </Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </SurfaceBody>
            </RecordSurface>

            {/* 文件查看 / 编辑 */}
            <aside className="workspace-file-preview" aria-label={tr("文件预览与编辑")}>
              {opening && <div className="border-b px-4 py-2 text-xs text-muted-foreground">{tr("正在打开文件…")}</div>}
              {edit ? (
                <>
                  <header className="flex flex-wrap items-center justify-between gap-2 border-b p-4">
                    <h2 className="flex min-w-0 flex-1 items-center gap-2 truncate font-mono text-sm">
                      <FileIcon className="size-4 shrink-0" />
                      <span className="truncate" title={edit.file.path}>
                        {edit.file.path}
                      </span>
                    </h2>
                    <span className="text-muted-foreground text-xs">{fmtSize(edit.file.size)}</span>
                    <Button size="icon-sm" variant="ghost" aria-label={tr("关闭文件预览")} onClick={closePreview}>
                      <XIcon />
                    </Button>
                  </header>

                  {edit.file.binary || edit.file.too_large ? (
                    <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
                      <p className="text-muted-foreground text-sm">
                        {edit.file.too_large ? tr("文件过大，不支持在线预览/编辑。") : tr("二进制文件，不支持在线预览/编辑。")}
                      </p>
                      <Button variant="outline" onClick={() => api.workspaceDownload(edit.file.path)}>
                        <DownloadIcon /> {tr("下载文件")}</Button>
                    </div>
                  ) : (
                    <>
                      <div className="min-h-0 flex-1 p-3">
                        <Textarea
                          disabled={opening || edit.saving}
                          value={edit.content}
                          onChange={(ev) => setEdit({ ...edit, content: ev.target.value, dirty: true })}
                          spellCheck={false}
                          className="h-full min-h-[50vh] resize-none font-mono text-xs leading-relaxed"
                        />
                      </div>
                      <footer className="flex flex-wrap items-center justify-between gap-2 border-t p-3">
                        <span className="text-muted-foreground text-xs">{edit.dirty ? tr("未保存的修改") : tr("已同步")}</span>
                        <div className="flex gap-2">
                          <Button variant="outline" onClick={() => api.workspaceDownload(edit.file.path)}>
                            <DownloadIcon /> {tr("下载")}</Button>
                          <Button onClick={saveFile} disabled={!edit.dirty || edit.saving || opening}>
                            <SaveIcon /> {edit.saving ? tr("保存中…") : tr("保存")}
                          </Button>
                        </div>
                      </footer>
                    </>
                  )}
                </>
              ) : (
                <div className="workspace-preview-empty">
                  <FileIcon className="size-7" />
                  <p>{tr("选择文件查看内容")}</p>
                  <span>{tr("支持文本编辑、上传与下载")}</span>
                </div>
              )}
            </aside>
          </div>
        </>
      )}
      <WorkspaceCleanupDialog
        plan={plan}
        busy={cleaning}
        onClose={() => setPlan(null)}
        onConfirm={() => void executeCleanup()}
      />
      {/* 新建文件夹 */}
      <Dialog open={mkdirOpen} onOpenChange={setMkdirOpen}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>{tr("新建文件夹")}</DialogTitle>
          </DialogHeader>
          <Input
            autoFocus
            value={mkdirName}
            onChange={(e) => setMkdirName(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && doMkdir()}
            placeholder={tr("文件夹名称")}
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setMkdirOpen(false)}>
              {tr("取消")}</Button>
            <Button onClick={doMkdir} disabled={!mkdirName.trim()}>
              {tr("创建")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
