"use client";
import { tr, getUILocale } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";


import { useCallback, useEffect, useRef, useState } from "react";

import { Download, FileUp, Plus, Search, Trash2 } from "lucide-react";
import { toast } from "sonner";

import { PocDetails } from "@/components/poc-details";
import { SettingsPage, SettingsPanel, SettingsRow } from "@/components/settings-layout";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { http } from "@/lib/api";

type Entry = {
  id: string;
  native_id: string;
  title: string;
  products: string[];
  cves: string[];
  kind: string;
  severity: string;
  enabled: boolean;
  version_range?: string;
};
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const severityName: Record<string, string> = {
  critical: "严重",
  high: "高危",
  medium: "中危",
  low: "低危",
  info: "信息",
  unknown: "—",
};
const empty = { type: "nuclei", name: "", product: "", cves: "", description: "", raw: "" };
function EntryLevel({ entry }: { entry: Entry }) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  if (!entry.enabled) return <Badge variant="outline">{tr("已停用")}</Badge>;
  if (entry.kind === "unparsed") return <Badge variant="outline">{tr("解析异常")}</Badge>;
  return <>{tr(severityName[entry.severity]) ?? entry.severity}</>;
}
export default function PocsPage() {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [enabled, setEnabled] = useState(true),
    [query, setQuery] = useState(""),
    [offset, setOffset] = useState(0);
  const [entries, setEntries] = useState<Entry[]>([]),
    [total, setTotal] = useState(0),
    [detail, setDetail] = useState<string | null>(null);
  const [aliases, setAliases] = useState<{ alias: string; product: string }[]>([]),
    [alias, setAlias] = useState(""),
    [product, setProduct] = useState("");
  const [busy, setBusy] = useState(false),
    [loading, setLoading] = useState(true),
    [error, setError] = useState(""),
    [_revision, setRevision] = useState(0);
  const [adding, setAdding] = useState(false),
    [form, setForm] = useState(empty);
  const file = useRef<HTMLInputElement>(null),
    sourceFile = useRef<HTMLInputElement>(null);
  const load = useCallback(async () => {
    const d = await http<{ enabled: boolean; aliases: typeof aliases }>("/pocs");
    setEnabled(d.enabled);
    setAliases(d.aliases);
  }, []);
  useEffect(() => {
    void load().catch((e) => setError(message(e)));
  }, [load]);
  useEffect(() => {
    const ctl = new AbortController();
    setLoading(true);
    const timer = setTimeout(() => {
      void http<{ items: Entry[]; total: number }>(`/pocs/entries?q=${encodeURIComponent(query)}&offset=${offset}`, {
        signal: ctl.signal,
      })
        .then((d) => {
          if (!ctl.signal.aborted) {
            setEntries(d.items);
            setTotal(d.total);
            setError("");
          }
        })
        .catch((e) => {
          if (!ctl.signal.aborted) setError(message(e));
        })
        .finally(() => {
          if (!ctl.signal.aborted) setLoading(false);
        });
    }, 150);
    return () => {
      clearTimeout(timer);
      ctl.abort();
    };
  }, [query, offset]);
  const mutate = async (action: () => Promise<unknown>, success: string) => {
    setBusy(true);
    try {
      await action();
      await load();
      setRevision((v) => v + 1);
      toast.success(success);
    } catch (e) {
      toast.error(message(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <SettingsPage
      title={tr("PoC 知识库")}
      actions={
        <>
          <Button variant="outline" size="sm" disabled={busy} onClick={() => file.current?.click()}>
            <FileUp />{tr("导入")}</Button>
          <Button
            size="sm"
            onClick={() => {
              setForm(empty);
              setAdding(true);
            }}
          >
            <Plus />{tr("新增 PoC")}</Button>
        </>
      }
    >
      <SettingsRow title={tr("向任务提供 PoC 线索")} badge={tr("立即保存")}>
        <Switch
          aria-label={tr("任务知识供给")}
          checked={enabled}
          disabled={busy}
          onCheckedChange={(value) =>
            void mutate(
              () => http("/pocs/settings", { method: "PUT", body: JSON.stringify({ enabled: value }) }),
              "设置已保存",
            )
          }
        />
      </SettingsRow>
      {error && (
        <p role="alert" className="text-destructive text-sm">
          {error}
        </p>
      )}
      <Tabs defaultValue="entries" className="settings-tabs">
        <TabsList className="settings-detail-tabs">
          <TabsTrigger value="entries">{tr("全部 PoC")}</TabsTrigger>
          <TabsTrigger value="aliases">{tr("产品映射")}</TabsTrigger>
        </TabsList>
        <TabsContent value="entries">
          <SettingsPanel>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="text-muted-foreground text-xs">
                {tr("共")}{total.toLocaleString(getUILocale())} {" "}{tr("条")}{loading ? tr(" · 加载中") : ""}
              </span>
              <div className="flex items-center gap-2">
                <div className="relative">
                  <Search className="absolute top-2.5 start-2.5 size-4 text-muted-foreground" />
                  <Input
                    className="settings-search ps-8"
                    aria-label={tr("搜索 PoC")}
                    placeholder={tr("名称、产品、CVE")}
                    value={query}
                    onChange={(e) => {
                      setQuery(e.target.value);
                      setOffset(0);
                    }}
                  />
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() =>
                    void mutate(async () => {
                      const d = await http("/pocs/library/export");
                      const url = URL.createObjectURL(new Blob([JSON.stringify(d)], { type: "application/json" }));
                      const a = document.createElement("a");
                      a.href = url;
                      a.download = "poc-library.json";
                      a.click();
                      setTimeout(() => URL.revokeObjectURL(url), 1000);
                    }, "已导出")
                  }
                >
                  <Download />
                  {tr("导出")}</Button>
              </div>
            </div>
            <div className="overflow-x-auto border-t">
              <table className="w-full text-start text-sm">
                <thead>
                  <tr>
                    <th className="px-3">{tr("名称")}</th>
                    <th className="px-3">{tr("关联产品")}</th>
                    <th className="px-3">{tr("风险参考")}</th>
                    <th className="px-3">
                      <span className="sr-only">{tr("操作")}</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {entries.map((e) => (
                    <tr key={e.id} className="border-b hover:bg-muted/40">
                      <td className="max-w-md px-3">
                        <button
                          type="button"
                          className="text-start font-medium hover:underline"
                          onClick={() => setDetail(e.id)}
                        >
                          {e.title}
                        </button>
                        <p className="mt-1 truncate text-muted-foreground text-xs" title={e.native_id}>
                          {e.cves.join(" · ")}
                        </p>
                      </td>
                      <td className="max-w-48 px-3">
                        <p className="truncate" title={e.products.join("、")}>
                          {e.products.join("、") || "—"}
                        </p>
                        {e.version_range && <p className="mt-1 text-muted-foreground text-xs">{e.version_range}</p>}
                      </td>
                      <td className="whitespace-nowrap px-3">
                        <EntryLevel entry={e} />
                      </td>
                      <td className="px-3 text-end">
                        <Button variant="ghost" size="sm" onClick={() => setDetail(e.id)}>
                          {tr("查看")}</Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {!entries.length && <div className="settings-empty">{loading ? tr("加载中…") : tr("没有匹配的 PoC")}</div>}
            </div>
            <div className="flex items-center justify-end gap-3 text-muted-foreground text-xs">
              <Button
                size="sm"
                variant="outline"
                disabled={!offset || loading}
                onClick={() => setOffset(Math.max(0, offset - 50))}
              >
                {tr("上一页")}</Button>
              <span>{Math.floor(offset / 50) + 1}</span>
              <Button
                size="sm"
                variant="outline"
                disabled={offset + 50 >= total || loading}
                onClick={() => setOffset(offset + 50)}
              >
                {tr("下一页")}</Button>
            </div>
          </SettingsPanel>
        </TabsContent>
        <TabsContent value="aliases">
          <SettingsPanel>
            <div className="flex flex-wrap gap-2">
              <Input
                className="max-w-xs"
                aria-label={tr("产品别名")}
                placeholder={tr("产品别名")}
                value={alias}
                onChange={(e) => setAlias(e.target.value)}
              />
              <Input
                className="max-w-xs"
                aria-label={tr("统一产品名")}
                placeholder={tr("统一产品名，如 tomcat")}
                value={product}
                onChange={(e) => setProduct(e.target.value)}
              />
              <Button
                disabled={busy || !alias.trim() || !product.trim()}
                onClick={() =>
                  void mutate(async () => {
                    await http("/pocs/aliases", { method: "PUT", body: JSON.stringify({ alias, product }) });
                    setAlias("");
                    setProduct("");
                  }, "映射已保存")
                }
              >
                {tr("添加映射")}</Button>
            </div>
            <div className="divide-y border-t">
              {aliases.map((a) => (
                <div key={a.alias} className="flex items-center justify-between py-3 text-sm">
                  <span>
                    {a.alias}
                    <span className="mx-3 text-muted-foreground">→</span>
                    {a.product}
                  </span>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    disabled={busy}
                    aria-label={tr("删除别名 {{v0}}", {v0: a.alias})}
                    onClick={() =>
                      void mutate(
                        () => http(`/pocs/aliases?alias=${encodeURIComponent(a.alias)}`, { method: "DELETE" }),
                        "映射已删除",
                      )
                    }
                  >
                    <Trash2 />
                  </Button>
                </div>
              ))}
            </div>
          </SettingsPanel>
        </TabsContent>
      </Tabs>
      <input
        ref={file}
        type="file"
        accept=".json,.yaml,.yml"
        className="hidden"
        aria-label={tr("导入 PoC 文件")}
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (!f) return;
          void mutate(async () => {
            if (f.size > 100 * 1024 * 1024) throw new Error("文件不能超过 100 MiB");
            const text = await f.text();
            if (/\.ya?ml$/i.test(f.name)) {
              await http("/pocs/entries", { method: "POST", body: JSON.stringify({ type: "nuclei", raw: text }) });
            } else {
              const r = await http<{ accepted: number; failed: number }>("/pocs/library/import", {
                method: "POST",
                body: JSON.stringify(JSON.parse(text)),
              });
              if (r.failed) toast.info(tr("{{v0}} 条解析异常，可在详情查看", {v0: r.failed}));
            }
            setOffset(0);
          }, "导入完成");
        }}
      />
      <Sheet
        open={detail !== null}
        onOpenChange={(open) => {
          if (!open) {
            setDetail(null);
            setRevision((v) => v + 1);
          }
        }}
      >
        <SheetContent className="settings-detail-sheet overflow-y-auto data-[side=right]:w-full data-[side=right]:sm:max-w-3xl">
          <SheetHeader>
            <SheetTitle>{tr("PoC 详情")}</SheetTitle>
          </SheetHeader>
          <div className="px-5 pb-5">{detail && <PocDetails entryId={detail} />}</div>
        </SheetContent>
      </Sheet>
      <Sheet open={adding} onOpenChange={setAdding}>
        <SheetContent className="settings-detail-sheet flex flex-col gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-3xl">
          <SheetHeader>
            <SheetTitle>{tr("新增 PoC")}</SheetTitle>
          </SheetHeader>
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 pb-5">
            <Tabs value={form.type} onValueChange={(type) => setForm((f) => ({ ...f, type }))}>
              <TabsList className="settings-detail-tabs">
                <TabsTrigger value="nuclei">{tr("Nuclei YAML")}</TabsTrigger>
                <TabsTrigger value="legacy-python">Python</TabsTrigger>
              </TabsList>
            </Tabs>
            {form.type === "legacy-python" && (
              <>
                <div className="grid gap-2">
                  <Label htmlFor="poc-name">{tr("名称")}</Label>
                  <Input
                    id="poc-name"
                    value={form.name}
                    onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                  />
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div className="grid gap-2">
                    <Label htmlFor="poc-product">{tr("关联产品")}</Label>
                    <Input
                      id="poc-product"
                      placeholder={tr("如 tomcat")}
                      value={form.product}
                      onChange={(e) => setForm((f) => ({ ...f, product: e.target.value }))}
                    />
                  </div>
                  <div className="grid gap-2">
                    <Label htmlFor="poc-cves">{tr("CVE（可选）")}</Label>
                    <Input
                      id="poc-cves"
                      value={form.cves}
                      onChange={(e) => setForm((f) => ({ ...f, cves: e.target.value }))}
                    />
                  </div>
                </div>
                <div className="grid gap-2">
                  <Label htmlFor="poc-description">{tr("说明（可选）")}</Label>
                  <Textarea
                    id="poc-description"
                    value={form.description}
                    onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
                  />
                </div>
              </>
            )}
            <div className="flex items-center justify-between">
              <Label htmlFor="poc-body">{form.type === "nuclei" ? tr("模板正文") : tr("代码正文")}</Label>
              <Button size="sm" variant="ghost" onClick={() => sourceFile.current?.click()}>
                <FileUp />
                {tr("从文件读取")}</Button>
            </div>
            <Textarea
              id="poc-body"
              className="min-h-80 font-mono text-xs"
              placeholder={form.type === "nuclei" ? tr("粘贴完整 YAML 模板，自动读取名称、产品和 CVE") : tr("粘贴 Python PoC")}
              value={form.raw}
              onChange={(e) => setForm((f) => ({ ...f, raw: e.target.value }))}
            />
            <input
              ref={sourceFile}
              type="file"
              accept={form.type === "nuclei" ? ".yaml,.yml" : ".py"}
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (f)
                  void f
                    .text()
                    .then((raw) => setForm((v) => ({ ...v, raw })))
                    .catch((e) => toast.error(message(e)));
              }}
            />
          </div>
          <div className="settings-detail-footer justify-end">
            <Button variant="outline" onClick={() => setAdding(false)}>
              {tr("取消")}</Button>
            <Button
              disabled={
                busy ||
                !form.raw.trim() ||
                (form.type === "legacy-python" && (!form.name.trim() || !form.product.trim()))
              }
              onClick={() =>
                void mutate(async () => {
                  const d = await http<{ id: string }>("/pocs/entries", { method: "POST", body: JSON.stringify(form) });
                  setAdding(false);
                  setDetail(d.id);
                }, "PoC 已添加")
              }
            >
              {busy ? tr("保存中…") : tr("保存")}
            </Button>
          </div>
        </SheetContent>
      </Sheet>
    </SettingsPage>
  );
}
