"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Search } from "lucide-react";
import { toast } from "sonner";
import { http } from "@/lib/api";
import { experienceStates, type ExperienceEntry, type ExperienceGroup, type ExperienceGroupPage, type ExperienceSourcePage } from "@/lib/experience";
import { SettingsPage, SettingsPanel, SettingsRow } from "@/components/settings-layout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";

export default function ExperiencesPage() {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [settings, setSettings] = useState<{ enabled: boolean; retrieval_limit: number } | null>(null);
  const [query, setQuery] = useState(""),
    [state, setState] = useState(""),
    [offset, setOffset] = useState(0);
  const [items, setItems] = useState<ExperienceGroup[]>([]),
    [total, setTotal] = useState(0),
    [sourceTotal, setSourceTotal] = useState(0),
    [detail, setDetail] = useState<ExperienceGroup | null>(null);
  const [sourceOffset, setSourceOffset] = useState(0),
    [sourceRevision, setSourceRevision] = useState(0),
    [sourcePage, setSourcePage] = useState<(ExperienceSourcePage & { groupId: string; offset: number }) | null>(null),
    [sourceLoading, setSourceLoading] = useState(false),
    [sourceError, setSourceError] = useState("");
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [revision, setRevision] = useState(0),
    [loading, setLoading] = useState(true);
  useEffect(() => {
    http<typeof settings>("/experiences/settings")
      .then(setSettings)
      .catch((e) => setError(String(e)));
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    const timer = setTimeout(() => {
      void http<ExperienceGroupPage>(
        `/experiences?grouped=1&q=${encodeURIComponent(query)}&state=${state}&offset=${offset}`,
        { signal: controller.signal },
      )
        .then((value) => {
          if (!controller.signal.aborted) {
            if (offset > 0 && offset >= value.total) {
              setOffset(Math.max(0, Math.ceil(value.total / 30) - 1) * 30);
              return;
            }
            setItems(value.items);
            setTotal(value.total);
            setSourceTotal(value.source_total);
            setError("");
          }
        })
        .catch((e) => {
          if (!controller.signal.aborted) setError(e instanceof Error ? e.message : String(e));
        })
        .finally(() => {
          if (!controller.signal.aborted) setLoading(false);
        });
    }, 150);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [query, state, offset, revision]);
  useEffect(() => {
    setDetail((current) => current ? items.find((entry) => entry.group_id === current.group_id) ?? current : null);
  }, [items]);
  useEffect(() => {
    if (!detail) return;
    const controller = new AbortController();
    const groupId = detail.group_id;
    setSourceLoading(true);
    setSourceError("");
    void http<ExperienceSourcePage>(`/experiences/${detail.id}/sources?offset=${sourceOffset}`, { signal: controller.signal })
      .then((value) => {
        if (controller.signal.aborted) return;
        if (sourceOffset > 0 && sourceOffset >= value.total) {
          setSourceOffset(Math.max(0, Math.ceil(value.total / 30) - 1) * 30);
          return;
        }
        setSourcePage({ ...value, groupId, offset: sourceOffset });
      })
      .catch((e) => {
        if (!controller.signal.aborted) setSourceError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => { if (!controller.signal.aborted) setSourceLoading(false); });
    return () => controller.abort();
  }, [detail?.group_id, detail?.id, sourceOffset, sourceRevision]);
  const currentSources = sourcePage?.groupId === detail?.group_id && sourcePage?.offset === sourceOffset ? sourcePage : null;
  const openDetail = (entry: ExperienceGroup) => {
    setSourceOffset(0);
    setSourcePage(null);
    setSourceError("");
    setDetail(entry);
  };
  const configure = useCallback(async (value: { enabled: boolean; retrieval_limit: number }) => {
    setBusy(true);
    try {
      const result = await http<typeof value>("/experiences/settings", { method: "PUT", body: JSON.stringify(value) });
      setSettings(result);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, []);
  const toggle = async (entry: ExperienceEntry) => {
    setBusy(true);
    try {
      await http(`/experiences/${entry.id}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled: entry.state === "disabled" }),
      });
      setRevision((v) => v + 1);
      setSourceRevision((v) => v + 1);
      toast.success(entry.state === "disabled" ? tr("已启用") : tr("已停用"));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <SettingsPage title={tr("经验库")}>
      <SettingsPanel>
        <SettingsRow title={tr("跨任务经验")} badge={tr("立即保存")} description={tr("复用经过验证的方法，并保留来源与使用反馈。")}>
          <Switch
            aria-label={tr("跨任务经验")}
            checked={settings?.enabled ?? false}
            disabled={!settings || busy}
            onCheckedChange={(enabled) => settings && void configure({ ...settings, enabled })}
          />
        </SettingsRow>
        <SettingsRow title={tr("单次检索上限")} badge={tr("立即保存")} description={tr("按不同方法计数，同一方法的多条来源只占一个名额。")}>
          <select
            aria-label={tr("单次检索上限")}
            className="h-8 rounded-md border bg-background px-2 text-sm"
            value={settings?.retrieval_limit ?? 3}
            disabled={!settings || busy}
            onChange={(e) => settings && void configure({ ...settings, retrieval_limit: Number(e.target.value) })}
          >
            {[1, 2, 3, 4, 5].map((n) => (
              <option key={n} value={n}>
                {n} {tr("条")}</option>
            ))}
          </select>
        </SettingsRow>
      </SettingsPanel>
      <div className="flex flex-wrap items-center gap-3 py-4">
        <div className="relative min-w-52 flex-1">
          <Search className="absolute start-3 top-2.5 size-4 text-muted-foreground" />
          <Input
            aria-label={tr("搜索经验")}
            placeholder={tr("搜索方法或标签")}
            className="ps-9"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setOffset(0);
            }}
          />
        </div>
        <select
          aria-label={tr("经验状态")}
          className="h-9 rounded-md border bg-background px-2 text-sm"
          value={state}
          onChange={(e) => {
            setState(e.target.value);
            setOffset(0);
          }}
        >
          <option value="">{tr("全部状态")}</option>
          {Object.entries(experienceStates).map(([key, label]) => (
            <option value={key} key={key}>
              {tr(label)}
            </option>
          ))}
        </select>
        <span className="text-xs text-muted-foreground">{tr("{{v0}} 个方法 · {{v1}} 条来源记录", {v0: total, v1: sourceTotal})}</span>
      </div>
      <p className="pb-3 text-xs text-muted-foreground">{tr("内容相同的方法合并展示，所有来源记录保留。")}{" "}{tr("列表来源数按当前筛选统计；详情展示全部来源。")}</p>
      {error && (
        <p role="alert" className="py-3 text-sm text-destructive">
          {error}
        </p>
      )}
      <div className="overflow-x-auto">
        <table className="w-full text-start text-sm">
          <thead className="border-b text-xs text-muted-foreground">
            <tr>
              <th className="py-3 font-normal">{tr("方法")}</th>
              <th className="px-3 font-normal">{tr("状态")}</th>
              <th className="px-3 font-normal">{tr("范围")}</th>
            </tr>
          </thead>
          <tbody>
            {items.map((e) => (
              <tr key={e.group_id} className="border-b border-border/50 hover:bg-muted/30">
                <td className="max-w-xl py-4 [overflow-wrap:anywhere]">
                  <button className="text-start font-medium hover:underline" onClick={() => openDetail(e)}>
                    {e.title}
                  </button>
                  <div className="mt-1 text-xs text-muted-foreground">{e.tags.slice(0, 5).join(" · ")}</div>
                  <div className="mt-1 text-xs text-muted-foreground">{tr("{{v0}} 条来源 · {{v1}} 个任务", {v0: e.source_count, v1: e.source_task_count})}</div>
                </td>
                <td className="px-3 py-4">
                  <div className="flex flex-wrap gap-1">
                    {Object.entries(experienceStates).map(([key, label]) => {
                      const count = e.state_counts[key as ExperienceEntry["state"]] ?? 0;
                      return count ? <Badge key={key} variant="outline">{tr(label)} {count}</Badge> : null;
                    })}
                  </div>
                </td>
                <td className="whitespace-nowrap px-3 text-muted-foreground">
                  {e.scope === "general" ? tr("通用方法") : tr("同一应用")}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {!items.length && (
          <p className="py-12 text-center text-sm text-muted-foreground">
            {loading ? tr("正在加载") : tr("暂无经验，已独立验证的方法将在任务结束后整理。")}
          </p>
        )}
      </div>
      <div className="flex justify-end gap-2 py-4">
        <Button
          size="sm"
          variant="outline"
          disabled={offset === 0 || loading}
          onClick={() => setOffset((v) => Math.max(0, v - 30))}
        >
          {tr("上一页")}</Button>
        <Button
          size="sm"
          variant="outline"
          disabled={offset + 30 >= total || loading}
          onClick={() => setOffset((v) => v + 30)}
        >
          {tr("下一页")}</Button>
      </div>
      <Sheet
        open={!!detail}
        onOpenChange={(open) => {
          if (!open) { setDetail(null); setSourcePage(null); setSourceError(""); }
        }}
      >
        <SheetContent className="min-w-0 overflow-y-auto sm:max-w-xl [overflow-wrap:anywhere]">
          <SheetHeader>
            <SheetTitle>{detail?.title ?? tr("经验详情")}</SheetTitle>
          </SheetHeader>
          {detail && (
            <div className="space-y-6 px-4 pb-6 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="outline">{detail.scope === "general" ? tr("通用方法") : tr("同一应用")}</Badge>
                <span className="text-muted-foreground">{currentSources ? tr("{{v0}} 条来源", {v0: currentSources.total}) : tr("正在加载")}</span>
              </div>
              <div>
                <h3 className="mb-2 font-medium">{tr("适用前提")}</h3>
                <p className="text-muted-foreground">{detail.prerequisites}</p>
              </div>
              <div>
                <h3 className="mb-2 font-medium">{tr("验证方法")}</h3>
                <ol className="list-decimal space-y-3 ps-5 text-muted-foreground">
                  {detail.steps.map((step, index) => (
                    <li key={index}>{step}</li>
                  ))}
                </ol>
              </div>
              <div>
                <h3 className="mb-2 font-medium">{tr("成功条件")}</h3>
                <p className="text-muted-foreground">{detail.success_condition}</p>
              </div>
              <div>
                <h3 className="mb-2 font-medium">{tr("失败边界")}</h3>
                <p className="text-muted-foreground">{detail.failure_condition}</p>
              </div>
              <section className="space-y-3 border-t pt-4" aria-label={tr("全部来源")}>
                <h3 className="font-medium">{tr("全部来源")}</h3>
                <p className="text-xs text-muted-foreground">{tr("来源状态与启停分别管理，不会更改同组其他记录。")}</p>
                {sourceError && (
                  <div role="alert" className="space-y-2 text-sm text-destructive">
                    <p>{tr("来源加载失败，请重试。")}</p>
                    <Button variant="outline" size="sm" onClick={() => setSourceRevision((value) => value + 1)}>{tr("重试")}</Button>
                  </div>
                )}
                {sourceLoading ? <p role="status" className="text-xs text-muted-foreground">{tr("正在加载")}</p> : !sourceError && currentSources && (
                  <>
                    {currentSources.items.map((entry) => (
                      <article key={entry.id} className="space-y-2 rounded-lg border p-3" aria-label={tr("来源记录 #{{v0}}", {v0: entry.id})}>
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-xs text-muted-foreground">#{entry.id}</span>
                          <Badge variant="outline">{tr(experienceStates[entry.state])}</Badge>
                          <Button size="sm" variant="outline" className="ms-auto" disabled={busy} onClick={() => void toggle(entry)}>
                            {entry.state === "disabled" ? tr("启用") : tr("停用")}
                          </Button>
                        </div>
                        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
                          <Link href={`/function/tasks/detail/?id=${entry.source_task_id}`} className="hover:underline">{tr("来源任务 #")}{entry.source_task_id}</Link>
                          {entry.source_finding_id && <Link href={`/function/findings/detail/?id=${entry.source_finding_id}`} className="hover:underline">{tr("发现 #")}{entry.source_finding_id}</Link>}
                        </div>
                        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
                          <span>{tr("经验版本 {{v0}}", {v0: entry.revision})}</span>
                          {entry.source_version != null && <span>{tr("发现证据版本 {{v0}}", {v0: entry.source_version})}</span>}
                        </div>
                        <p className="text-xs text-muted-foreground">{tr("采用 {{v0}} 次 · 验证有效 {{v1}} 次", {v0: entry.adopted, v1: entry.helpful})}</p>
                        {entry.validation_note && entry.state !== "ready" && <p className="text-xs text-muted-foreground">{entry.validation_note}</p>}
                      </article>
                    ))}
                    {!currentSources.items.length && <p className="text-xs text-muted-foreground">{tr("暂无来源记录")}</p>}
                  </>
                )}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs text-muted-foreground">{currentSources && tr("{{v0}}–{{v1}} / {{v2}} 条来源", {v0: currentSources.total ? sourceOffset + 1 : 0, v1: sourceOffset + currentSources.items.length, v2: currentSources.total})}</span>
                  <div className="flex gap-2">
                    <Button size="sm" variant="outline" disabled={sourceOffset === 0 || sourceLoading || !!sourceError} onClick={() => setSourceOffset((value) => Math.max(0, value - 30))}>{tr("上一页")}</Button>
                    <Button size="sm" variant="outline" disabled={!currentSources || sourceOffset + 30 >= currentSources.total || sourceLoading || !!sourceError} onClick={() => setSourceOffset((value) => value + 30)}>{tr("下一页")}</Button>
                  </div>
                </div>
              </section>
            </div>
          )}
        </SheetContent>
      </Sheet>
    </SettingsPage>
  );
}
