"use client";
import { tr, getUILocale } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";

import * as React from "react";
import Link from "next/link";
import { X, ArrowUpRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { SettingsDisclosure } from "@/components/settings-controls";
import { AssetFingerprints } from "@/components/asset-fingerprints";
import type { Asset } from "@/lib/types";
export function assetDisplayName(asset: Asset) {
  const firstText = (items: (string | undefined)[]) => items.find((value) => !!value?.trim());
  if (asset.type === "service") {
    const host = firstText([asset.ip, asset.domain]);
    const address = host
      ? [host, asset.port].filter((value) => value !== undefined && value !== "").join(":")
      : undefined;
    return firstText([asset.url, address, asset.service_name]) ?? "服务 #" + asset.id;
  }
  return (
    firstText([asset.url, asset.domain, asset.root_domain, asset.app_name, asset.ip, asset.service_name]) ??
    "资产 #" + asset.id
  );
}
export function AssetReview({
  rows,
  taskId,
  selected,
  onToggle,
  onToggleAll,
  renderAction,
  footer,
  loading = false,
}: {
  rows: Asset[];
  taskId?: string;
  selected?: Set<number>;
  onToggle?: (id: number) => void;
  onToggleAll?: (ids: number[]) => void;
  renderAction?: (asset: Asset) => React.ReactNode;
  footer?: React.ReactNode;
  loading?: boolean;
}) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [chosen, setChosen] = React.useState<number | null>(null);
  const asset = rows.find((row) => row.id === chosen);
  React.useEffect(() => {
    if (chosen !== null && !rows.some((row) => row.id === chosen)) setChosen(null);
  }, [rows, chosen]);
  const isHttp = asset && (asset.type === "endpoint" || asset.service_type === "http");
  return (
    <div className={"asset-review" + (asset ? " is-inspecting" : "")}>
      <div className="asset-review-list">
        <div className="overflow-x-auto rounded-xl border bg-card">
          <Table className="asset-summary-table">
            <TableHeader>
              <TableRow>
                {selected && (
                  <TableHead className="w-10">
                    <Checkbox
                      aria-label={tr("选择本页资产")}
                      checked={rows.length > 0 && rows.every((row) => selected.has(row.id))}
                      onCheckedChange={() => onToggleAll?.(rows.map((row) => row.id))}
                    />
                  </TableHead>
                )}
                <TableHead>{tr("资产对象")}</TableHead>
                <TableHead className="w-48" data-asset-secondary>
                  {tr("识别信息")}</TableHead>
                <TableHead className="w-32" data-asset-secondary>
                  {tr("最近发现")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => (
                <TableRow key={row.id} className={row.id === chosen ? "bg-accent" : ""}>
                  {selected && (
                    <TableCell>
                      <Checkbox
                        checked={selected.has(row.id)}
                        aria-label={tr("选择资产 ") + row.id}
                        onCheckedChange={() => onToggle?.(row.id)}
                      />
                    </TableCell>
                  )}
                  <TableCell>
                    <button type="button" className="asset-object-button" onClick={() => setChosen(row.id)}>
                      {row.method && <span className="me-2 text-xs text-primary">{row.method}</span>}
                      {assetDisplayName(row)}
                    </button>
                    <p className="finding-object">
                      {row.page_title || row.app_description || row.service_name || row.root_domain || row.type}
                    </p>
                  </TableCell>
                  <TableCell data-asset-secondary className="text-xs text-muted-foreground">
                    {row.technologies?.slice(0, 2).join(" · ") || row.service_type || row.record_type || "—"}
                    {row.status_code !== undefined && <span className="ms-2">{row.status_code}</span>}
                  </TableCell>
                  <TableCell data-asset-secondary className="text-xs text-muted-foreground">
                    {row.last_seen
                      ? new Date(row.last_seen).toLocaleString(getUILocale(), {
                          month: "2-digit",
                          day: "2-digit",
                          hour: "2-digit",
                          minute: "2-digit",
                        })
                      : "—"}
                  </TableCell>
                </TableRow>
              ))}
              {!rows.length && (
                <TableRow>
                  <TableCell colSpan={selected ? 4 : 3} className="py-12 text-center text-muted-foreground">
                    {loading ? tr("正在读取资产…") : tr("没有匹配的资产")}
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
        {footer}
      </div>
      {asset && (
        <aside className="asset-review-detail" aria-label={tr("资产详情")}>
          <header className="finding-inspector-toolbar">
            <strong>{tr("资产详情")}</strong>
            {renderAction?.(asset)}
            <Button size="icon-sm" variant="ghost" aria-label={tr("关闭资产详情")} onClick={() => setChosen(null)}>
              <X />
            </Button>
          </header>
          <div className="p-5 space-y-5">
            <h2 className="text-base font-semibold break-all">{assetDisplayName(asset)}</h2>
            <div className="grid gap-3 text-sm">
              {asset.page_title && <p>{asset.page_title}</p>}
              {asset.service_type && (
                <p>
                  <span className="text-muted-foreground me-3">{tr("服务")}</span>
                  {asset.service_type}
                </p>
              )}
              {asset.technologies?.length ? (
                <p>
                  <span className="text-muted-foreground me-3">{tr("技术识别")}</span>
                  {asset.technologies.join(" · ")}
                </p>
              ) : null}
              {asset.status_code !== undefined && (
                <p>
                  <span className="text-muted-foreground me-3">{tr("响应状态")}</span>
                  {asset.status_code}
                </p>
              )}
              {asset.task_source_summary && <p className="text-muted-foreground">{asset.task_source_summary}</p>}
            </div>
            <dl className="asset-property-list">
              {[
                ["根域名", asset.root_domain],
                ["IP 地址", asset.ip],
                ["端口", asset.port],
                ["绑定域名", asset.bound_domains?.join(" · ")],
                ["开放端口", asset.open_ports?.join(" · ")],
                ["DNS 记录", asset.record_type],
                ["记录值", Array.isArray(asset.record_value) ? asset.record_value.join(" · ") : asset.record_value],
                ["备案", asset.icp || asset.app_icp],
                ["应用标识", asset.bundle_id],
                ["分类", asset.category],
                ["来源", asset.task_source],
                ["最近发现", asset.last_seen ? new Date(asset.last_seen).toLocaleString(getUILocale()) : undefined],
              ]
                .filter(([, v]) => v !== undefined && v !== null && v !== "")
                .map(([name, value]) => (
                  <div key={name}>
                    <dt>{name}</dt>
                    <dd>{value}</dd>
                  </div>
                ))}
            </dl>
            {taskId && isHttp && <AssetFingerprints key={asset.id} taskId={Number(taskId)} assetId={asset.id} />}
            {!taskId && asset.task_ids?.length > 0 && (
              <div className="flex flex-wrap gap-2">
                <span className="text-xs text-muted-foreground">{tr("关联任务")}</span>
                {asset.task_ids.map((id) => (
                  <Link
                    className="inline-flex items-center gap-1 text-xs text-primary"
                    href={"/function/tasks/detail/?id=" + id + "&tab=assets"}
                    key={id}
                  >
                    #{id}
                    <ArrowUpRight className="size-3" />
                  </Link>
                ))}
              </div>
            )}
            {asset.params?.length ? (
              <SettingsDisclosure title={tr("接口参数 · ") + asset.params.length}>
                <pre className="overflow-auto whitespace-pre-wrap text-xs">{JSON.stringify(asset.params, null, 2)}</pre>
              </SettingsDisclosure>
            ) : null}
            <SettingsDisclosure title={tr("完整属性与来源")}>
              <pre className="max-h-[60vh] overflow-auto whitespace-pre-wrap break-words text-xs">
                {JSON.stringify(asset, null, 2)}
              </pre>
            </SettingsDisclosure>
          </div>
        </aside>
      )}
    </div>
  );
}
