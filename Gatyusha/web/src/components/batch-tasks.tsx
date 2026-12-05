"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";

import {FreescopeFields} from "@/components/freescope-fields";
import type {FreescopeOptions} from "@/lib/types";
import { HelpButton } from "@/components/user-guide";
import {NetworkModePicker,type NetworkChoice} from "@/components/network-mode";

import * as React from "react";

import Link from "next/link";

import { LayersIcon, Loader2Icon, PlusIcon } from "lucide-react";
import { toast } from "sonner";

import { TaskLLMProfileChain } from "@/components/task-llm-profile-chain";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { api, http } from "@/lib/api";
import type { LLMProfile } from "@/lib/types";

type Preview = {
  items: { line: number; target: string }[];
  errors: { line: number; error: string }[];
  duplicates: { line: number }[];
};
type Batch = {
  id: string;
  name: string;
  total: number;
  waiting: number;
  running: number;
  paused_tasks: number;
  done: number;
  failed: number;
  paused: boolean;
};
type Child = {
  id: number;
  target_input: string;
  batch_position: number;
  status: string;
  queued: boolean;
  paused: boolean;
  findings: number;
  stopped_reason: string;
};
type Detail = { batch: Batch; tasks: Child[] };
const actions = [
  ["pause_queue", "暂停排队"],
  ["pause_all", "全部暂停"],
  ["resume", "继续批次"],
  ["cancel_waiting", "取消等待"],
  ["stop_all", "全部停止"],
] as const;
const childStatus = (t: Child) =>
  ({ done: "已完成", failed: "已停止", timeout: "已超时" })[t.status] ??
  (t.paused ? "已暂停" : t.queued ? "排队中" : "运行中");

export function BatchTasks({ onChanged }: { onChanged: () => unknown }) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [open, setOpen] = React.useState(false),
    [manage, setManage] = React.useState(false);
  const [targets, setTargets] = React.useState(""),
    [requirements, setRequirements] = React.useState(""),
    [minutes, setMinutes] = React.useState("30");
  const [profiles, setProfiles] = React.useState<LLMProfile[]>([]),
    [chain, setChain] = React.useState<string[]>([]);
  const [preview, setPreview] = React.useState<Preview | null>(null),
    [previewError, setPreviewError] = React.useState(""),
    [loading, setLoading] = React.useState(false),
    [saving, setSaving] = React.useState(false);
  const [batches, setBatches] = React.useState<Batch[]>([]),
    [selected, setSelected] = React.useState(""),
    [detail, setDetail] = React.useState<Detail | null>(null),
    [listError, setListError] = React.useState(""),
    [busy, setBusy] = React.useState(""),
    [confirm, setConfirm] = React.useState("");
  const [freescope,setFreescope]=React.useState(false);
  const [freescopeOptions,setFreescopeOptions]=React.useState<FreescopeOptions>({});
  const [network,setNetwork]=React.useState<NetworkChoice>({});
  const id = React.useRef({ key: "", value: "" }),
    form = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    if (!open) return;
    let live = true;
    setLoading(true);
    Promise.all([http<{ timeout_seconds: number }>("/task-batches/options"), api.llmProfiles()])
      .then(([options, all]) => {
        if (live) {
          setMinutes(String(options.timeout_seconds / 60));
          setProfiles(all);
        }
      })
      .catch((e) => toast.error((e as Error).message))
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [open]);
  React.useEffect(() => {
    setPreview(null);
    setPreviewError("");
    if (!open || !targets.trim()) return;
    const abort = new AbortController();
    const timer = setTimeout(() => {
      http<Preview>("/task-batches/preview", {
        method: "POST",
        body: JSON.stringify({ targets }),
        signal: abort.signal,
      })
        .then(setPreview)
        .catch((e) => {
          if (!abort.signal.aborted) setPreviewError((e as Error).message);
        });
    }, 300);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [targets, open]);
  const refresh = React.useCallback(
    async (signal?: AbortSignal) => {
      try {
        const list = await http<{ items: Batch[] }>("/task-batches", { signal });
        setBatches(list.items);
        if (selected) setDetail(await http<Detail>(`/task-batches/${selected}`, { signal }));
        setListError("");
      } catch (e) {
        if (!signal?.aborted) setListError((e as Error).message);
      }
    },
    [selected],
  );
  React.useEffect(() => {
    if (!manage) return;
    const abort = new AbortController();
    void refresh(abort.signal);
    const timer = setInterval(() => void refresh(abort.signal), 4000);
    return () => {
      abort.abort();
      clearInterval(timer);
    };
  }, [manage, refresh]);
  async function create() {
    const seconds = Number(minutes) * 60;
    if (!Number.isSafeInteger(seconds) || seconds < 60 || seconds > 86400) {
      toast.error(tr("单任务超时为 1–1440 分钟，精确到秒"));
      return;
    }
    if (!preview?.items.length || preview.errors.length) return;
    const formKey = JSON.stringify({ targets, requirements, minutes, chain, network,freescope,freescopeOptions });
    if (id.current.key !== formKey) id.current = { key: formKey, value: crypto.randomUUID() };
    setSaving(true);
    try {
      const result = await http<{ id: string; total: number }>("/task-batches", {
        method: "POST",
        body: JSON.stringify({
          targets,
          ...network,freescope,freescope_options:freescopeOptions,
          requirements,
          timeout_seconds: seconds,
          llm_profile_ids: chain.map(Number),
          idempotency_key: id.current.value,
        }),
      });
      toast.success(tr("已加入 {{v0}} 个任务", {v0: result.total}));
      id.current={key:'',value:''};
      setOpen(false);
      setFreescope(false);setFreescopeOptions({});
      setTargets("");
      setRequirements("");
      setSelected(result.id);
      setManage(true);
      onChanged();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setSaving(false);
    }
  }
  async function control(action: string) {
    setBusy(action);
    try {
      const result = await http<{ items: { ok: boolean; error?: string }[] }>(`/task-batches/${selected}/control`, {
        method: "POST",
        body: JSON.stringify({ action }),
      });
      const errors = result.items.filter((i) => !i.ok);
      if (errors.length) toast.error(tr("{{v0}} 个任务未更新：{{v1}}", {v0: errors.length, v1: errors[0].error ?? "状态已变化"}));
      else toast.success(tr("已更新批次"));
      await refresh();
      onChanged();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy("");
    }
  }
  return (
    <>
      <Button size="sm" variant="outline" onClick={() => setManage(true)}>
        <LayersIcon />
        {tr("批次")}</Button>
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        <PlusIcon />
        {tr("批量新建")}</Button>
      <Sheet
        open={open}
        onOpenChange={(v) => {
          if (!saving) setOpen(v);
        }}
      >
        <SheetContent className="flex h-full w-full! max-w-none! flex-col gap-0 overflow-hidden p-0 sm:w-[48rem]! sm:max-w-[48rem]!" ref={form}>
          <SheetHeader className="border-b px-6 py-5">
            <SheetTitle>{tr("批量新建任务")}</SheetTitle>
            <SheetDescription className="sr-only">{tr("操作与参数说明")}</SheetDescription><HelpButton topic="tasks" />
          </SheetHeader>
          <div className="flex-1 space-y-6 overflow-y-auto px-6 py-4">
            <div className="grid gap-2">
              <Label htmlFor="batch-targets">{tr("目标")}</Label>
              <Textarea
                id="batch-targets"
                className="min-h-52 font-mono text-sm"
                placeholder={"example.com\n192.0.2.10\nhttps://example.net/app"}
                value={targets}
                maxLength={1024 * 1024}
                disabled={saving}
                onChange={(e) => setTargets(e.target.value)}
              />
              <div role="status" className="text-muted-foreground text-sm">
                {preview
                  ? tr("{{v0}} 个有效目标 · {{v1}} 个重复 · {{v2}} 个无效", {v0: preview.items.length, v1: preview.duplicates.length, v2: preview.errors.length})
                  : targets.trim()
                    ? tr("正在校验…")
                    : tr("支持域名、IP 和 HTTP / HTTPS URL。")}
                {previewError && <span className="text-destructive">{previewError}</span>}
              </div>
              {!!preview?.errors.length && (
                <div className="max-h-32 overflow-y-auto rounded-md border border-destructive/30 p-3 text-destructive text-sm">
                  {preview.errors.map((e) => (
                    <p key={e.line}>
                      {tr("第")}{e.line} {" "}{tr("行：")}{e.error}
                    </p>
                  ))}
                </div>
              )}
            </div>
            <div className="grid gap-2">
              <Label htmlFor="batch-timeout">{tr("单任务超时（分钟）")}</Label>
              <Input
                id="batch-timeout"
                className="w-40"
                type="number"
                min={1}
                max={1440}
                step="any"
                value={minutes}
                disabled={loading || saving}
                onChange={(e) => setMinutes(e.target.value)}
              />

            </div>
            <div className="grid gap-3">
              <Label htmlFor="batch-model">{tr("模型配置")}</Label>
              <FreescopeFields enabled={freescope} options={freescopeOptions} onEnabled={setFreescope} onOptions={setFreescopeOptions}/>
              <NetworkModePicker value={network} onChange={setNetwork}/>
              <TaskLLMProfileChain
                profiles={profiles}
                value={chain}
                onValueChange={setChain}
                inputId="batch-model"
                disabled={loading || saving}
                portalContainer={form}
              />
            </div>
            <div className="grid gap-2">
              <Label htmlFor="batch-requirements">{tr("补充要求（可选）")}</Label>
              <Textarea
                id="batch-requirements"
                maxLength={8000}
                value={requirements}
                disabled={saving}
                onChange={(e) => setRequirements(e.target.value)}
                placeholder={tr("所有任务共用的测试要求")}
              />
            </div>
            <div className="rounded-lg border bg-muted/30 p-4 text-sm leading-6">
              <p className="font-medium">{tr("持续挖掘 · 每任务 1 个 Worker")}</p>

            </div>
          </div>
          <SheetFooter className="border-t sm:flex-row">
            <Button variant="outline" disabled={saving} onClick={() => setOpen(false)}>
              {tr("取消")}</Button>
            <Button disabled={saving || loading || !preview?.items.length || !!preview.errors.length} onClick={create}>
              {saving && <Loader2Icon className="animate-spin" />}{tr("创建")}{" "}{preview?.items.length ?? 0} {tr("个任务")}</Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>
      <Sheet open={manage} onOpenChange={setManage}>
        <SheetContent className="flex h-full w-full! max-w-none! flex-col gap-0 overflow-hidden p-0 sm:w-[48rem]! sm:max-w-[48rem]!">
          <SheetHeader className="border-b px-6 py-5">
            <SheetTitle>{tr("任务批次")}</SheetTitle>
            <SheetDescription className="sr-only">{tr("操作与参数说明")}</SheetDescription><HelpButton topic="tasks" />
          </SheetHeader>
          <div className="flex-1 overflow-y-auto px-6 py-4">
            {listError && (
              <p role="alert" className="mb-4 text-destructive text-sm">
                {listError}
              </p>
            )}
            {!selected ? (
              <div className="grid gap-3">
                {!batches.length && <p className="py-12 text-center text-muted-foreground text-sm">{tr("暂无批次")}</p>}
                {batches.map((b) => (
                  <button
                    type="button"
                    key={b.id}
                    className="rounded-lg border p-4 text-start hover:bg-muted/40"
                    onClick={() => {
                      setDetail(null);
                      setSelected(b.id);
                    }}
                  >
                    <div className="flex justify-between gap-2">
                      <span className="font-medium">{b.name}</span>
                      {b.paused && <Badge variant="secondary">{tr("已暂停派发")}</Badge>}
                    </div>
                    <p className="mt-2 text-muted-foreground text-sm">
                      {tr("共")}{b.total} {" "}{tr("· 运行")}{" "}{b.running} {" "}{tr("· 等待")}{" "}{b.waiting} {" "}{tr("· 暂停")}{" "}{b.paused_tasks} {" "}{tr("· 完成")}{" "}{b.done} {tr("· 停止/超时")}{b.failed}
                    </p>
                  </button>
                ))}
              </div>
            ) : (
              <>
                <Button
                  variant="ghost"
                  size="sm"
                  className="mb-3"
                  onClick={() => {
                    setSelected("");
                    setDetail(null);
                  }}
                >
                  {tr("返回批次列表")}</Button>
                {detail ? (
                  <>
                    <div className="mb-4 flex items-center justify-between gap-3">
                      <h3 className="font-medium">{detail.batch.name}</h3>
                      {detail.batch.paused && <Badge variant="secondary">{tr("已暂停派发")}</Badge>}
                    </div>
                    <div className="mb-4 flex flex-wrap gap-2">
                      {actions.map(([action, label]) => (
                        <Button
                          key={action}
                          size="sm"
                          variant="outline"
                          disabled={!!busy}
                          onClick={() => {
                            if (action === "stop_all" || action === "cancel_waiting") setConfirm(action);
                            else void control(action);
                          }}
                        >
                          {busy === action && <Loader2Icon className="animate-spin" />}
                          {tr(label)}
                        </Button>
                      ))}
                    </div>
                    <div className="overflow-hidden rounded-lg border">
                      <table className="w-full text-sm">
                        <thead className="bg-muted/40 text-muted-foreground">
                          <tr>
                            <th className="p-3 text-start">{tr("目标")}</th>
                            <th className="p-3 text-start">{tr("状态")}</th>
                            <th className="p-3 text-end">{tr("发现")}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {detail.tasks.map((t) => (
                            <tr key={t.id} className="border-t">
                              <td className="max-w-80 break-all p-3">
                                <span className="me-2 text-muted-foreground tabular-nums">{t.batch_position}</span>
                                <Link className="hover:underline" href={`/function/tasks/detail?id=${t.id}`}>
                                  {t.target_input}
                                </Link>
                              </td>
                              <td className="whitespace-nowrap p-3" title={t.stopped_reason}>
                                {childStatus(t)}
                              </td>
                              <td className="p-3 text-end tabular-nums">{t.findings}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </>
                ) : (
                  <p className="py-8 text-center text-muted-foreground">{tr("正在加载…")}</p>
                )}
              </>
            )}
          </div>
        </SheetContent>
      </Sheet>
      <AlertDialog
        open={!!confirm}
        onOpenChange={(v) => {
          if (!v) setConfirm("");
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirm === "stop_all" ? tr("停止整个批次？") : tr("取消等待中的任务？")}</AlertDialogTitle>
            <AlertDialogDescription>
              {confirm === "stop_all"
                ? tr("停止运行中的任务并取消排队，已保存的发现和证据会保留。")
                : tr("取消尚未开始的任务，运行中的任务继续执行。")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{tr("返回")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                void control(confirm);
                setConfirm("");
              }}
            >
              {tr("确认")}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
