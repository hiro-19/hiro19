"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";

import * as React from "react";
import AssetsPage from "@/components/global-asset-directory";
import { AssetsTab } from "@/app/(main)/function/tasks/detail/_tabs/assets-tab";
import { BusinessModelingPanel } from "@/components/business-modeling-panel";
import { AssetFingerprints } from "@/components/asset-fingerprints";
import { SettingsDisclosure } from "@/components/settings-controls";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { http } from "@/lib/api";
import type { Asset } from "@/lib/types";
type Entry = {
  method: string;
  url: string;
  observations: Asset[];
  models: {
    system_name: string;
    auth_context: string;
    operation: Record<string, unknown>;
    modeling_task_id: number;
    status: string;
  }[];
};
export function BusinessInterfaces({ taskId, modelId }: { taskId?: string; modelId?: string }) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [data, setData] = React.useState<{ items: Entry[]; total: number }>({ items: [], total: 0 }),
    [page, setPage] = React.useState(1),
    [query, setQuery] = React.useState(""),
    [error, setError] = React.useState(""),
    [chosen, setChosen] = React.useState<Entry | null>(null),
    [loading, setLoading] = React.useState(false);
  React.useEffect(() => {
    setPage(1);
    setChosen(null);
  }, [taskId, modelId, query]);
  React.useEffect(() => {
    const ctl = new AbortController();
    setLoading(true);
    const timer = setTimeout(() => {
      const q = new URLSearchParams({ q: query, page: String(page) });
      if (taskId) q.set("task_id", taskId);
      if (modelId) q.set("model_id", modelId);
      http<{ items: Entry[]; total: number }>("/business-assets/interfaces?" + q, { signal: ctl.signal })
        .then((d) => {
          if (!ctl.signal.aborted) {
            setData(d);
            setError("");
          }
        })
        .catch((e) => {
          if (!ctl.signal.aborted) setError(String(e.message));
        })
        .finally(() => {
          if (!ctl.signal.aborted) setLoading(false);
        });
    }, 200);
    return () => {
      clearTimeout(timer);
      ctl.abort();
    };
  }, [taskId, modelId, page, query]);
  return (
    <section className="business-interfaces">
      <div className="business-catalog-toolbar">
        <Input
          aria-label={tr("搜索业务接口")}
          placeholder={tr("搜索接口、业务说明或系统")}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <span>{tr("{{v0}} 个接口", {v0: data.total})}</span>
        {chosen && (
          <Button variant="ghost" size="sm" onClick={() => setChosen(null)}>
            {tr("返回目录")}</Button>
        )}
      </div>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      {!chosen ? (
        <>
          <div className="overflow-auto">
            <table className="business-catalog-table">
              <thead>
                <tr>
                  <th>{tr("接口与业务")}</th>
                  <th>{tr("识别依据")}</th>
                  <th>{tr("关联身份")}</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((e) => (
                  <tr key={e.method + " " + e.url}>
                    <td>
                      <button type="button" onClick={() => setChosen(e)}>
                        <span className="text-xs text-primary me-2">{e.method || tr("未知方法")}</span>
                        {e.url}
                      </button>
                      <small>
                        {e.models
                          .map((m) => String(m.operation.summary || m.system_name))
                          .filter((v, i, a) => a.indexOf(v) === i)
                          .join(" · ")}
                      </small>
                    </td>
                    <td>
                      {e.observations.length ? (e.models.length ? tr("观测与建模已关联") : tr("已观测")) : tr("建模定义 · 待观测")}
                    </td>
                    <td>
                      {[...new Set(e.models.map((m) => m.auth_context || tr("未指定身份")))].join(" · ") || tr("未指定身份")}
                    </td>
                  </tr>
                ))}
                {!data.items.length && (
                  <tr>
                    <td colSpan={3}>
                      {loading ? tr("正在读取接口…") : tr("尚无接口记录，发现的接口与建模定义将在这里归并。")}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          <footer className="business-catalog-toolbar">
            <span>
              {page} / {Math.max(1, Math.ceil(data.total / 50))}
            </span>
            <Button size="sm" variant="outline" disabled={page === 1 || loading} onClick={() => setPage((p) => p - 1)}>
              {tr("上一页")}</Button>
            <Button
              size="sm"
              variant="outline"
              disabled={page * 50 >= data.total || loading}
              onClick={() => setPage((p) => p + 1)}
            >
              {tr("下一页")}</Button>
          </footer>
        </>
      ) : (
        <div className="business-interface-detail">
          <h3>
            {chosen.method} {chosen.url}
          </h3>
          {chosen.models.map((m, i) => (
            <section key={i}>
              <strong>{m.system_name}</strong>
              <p>{String(m.operation.summary || m.operation.description || tr("未补充业务说明"))}</p>
              <small>
                {m.auth_context || tr("未指定身份")} {" "}{tr("· 建模 #")}{m.modeling_task_id} ·{" "}
                {m.status === "done" ? tr("已交付") : tr("建模草稿")}
              </small>
              <SettingsDisclosure title={tr("业务定义与参数")}>
                <pre>{JSON.stringify(m.operation, null, 2)}</pre>
              </SettingsDisclosure>
            </section>
          ))}
          {chosen.observations.map((a) => (
            <section key={a.id}>
              <strong>{tr("观测 #{{v0}}", {v0: a.id})}</strong>
              <p>
                {a.method} {a.url} · {a.status_code ?? tr("未记录响应状态")}
              </p>
              <p>{a.technologies?.join(" · ")}</p>
              {taskId && <AssetFingerprints taskId={Number(taskId)} assetId={a.id} />}
              <SettingsDisclosure title={tr("观测属性与来源")}>
                <pre>{JSON.stringify(a, null, 2)}</pre>
              </SettingsDisclosure>
            </section>
          ))}
        </div>
      )}
    </section>
  );
}
export function BusinessAssetsWorkspace({
  taskId,
  initialId,
  initialView = "business",
}: {
  taskId?: string;
  initialId?: string;
  initialView?: string;
}) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [view, setView] = React.useState(initialView);
  return (
    <div className="business-assets-workspace">
      <div className="settings-tabs" role="tablist" aria-label={tr("业务资产视图")}>
        {[
          ["business", "系统与业务"],
          ["interfaces", "接口目录"],
          ["resources", "域名与主机"],
        ].map(([key, label]) => (
          <button type="button" role="tab" aria-selected={view === key} key={key} onClick={() => setView(key)}>
            {tr(label)}
          </button>
        ))}
      </div>
      <div hidden={view !== "business"}>
        <BusinessModelingPanel taskId={taskId} initialId={initialId} />
      </div>
      {view === "interfaces" && <BusinessInterfaces taskId={taskId} />}
      {view === "resources" &&
        (taskId ? <AssetsTab taskId={taskId} excludeInterfaces /> : <AssetsPage embedded excludeInterfaces />)}
    </div>
  );
}
