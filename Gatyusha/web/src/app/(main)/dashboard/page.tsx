"use client";
import { tr, getUILocale } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";

import * as React from "react";
import Link from "next/link";
import { AreaChart, Area, CartesianGrid, XAxis, YAxis, Tooltip, ResponsiveContainer } from "recharts";
import { BusinessDashboard } from "./business-overview";
import { Button } from "@/components/ui/button";
import { api, http } from "@/lib/api";
import { employeeDisplayName } from "@/lib/tool-presentation";
import { summarizeTokenUsage } from "@/lib/token-usage";
import type { DashboardUsage, MeterFilters, UsageCallPage } from "@/lib/types";
import "./dashboard.css";
const fmt = (n: number) =>
  n >= 1e6 ? (n / 1e6).toFixed(2) + "M" : n >= 1000 ? (n / 1000).toFixed(1) + "K" : n.toLocaleString(getUILocale());
export default function Dashboard() {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  return <BusinessDashboard ModelUsage={ModelUsage} />;
}
function ModelUsage({ days, onUsage }: { days: number; onUsage: (usage: DashboardUsage | null) => void }) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [filters, setFilters] = React.useState<MeterFilters>({ profile: "all", source: "all", task: "" });
  const [usage, setUsage] = React.useState<DashboardUsage | null>(null),
    [calls, setCalls] = React.useState<UsageCallPage | null>(null),
    [error, setError] = React.useState(""),
    [callError, setCallError] = React.useState(""),
    [loading, setLoading] = React.useState(false),
    [date, setDate] = React.useState(""),
    [page, setPage] = React.useState(1),
    [metric, setMetric] = React.useState<"total_tokens" | "calls" | "output_tokens" | "cache_read_tokens">(
      "total_tokens",
    );
  React.useEffect(() => onUsage(usage), [usage, onUsage]);
  React.useEffect(() => {
    setPage(1);
    setDate("");
  }, [days, filters]);
  React.useEffect(() => {
    setPage(1);
  }, [date]);
  React.useEffect(() => {
    const ctl = new AbortController();
    let busy = false;
    setLoading(true);
    const load = async () => {
      if (busy || document.hidden) return;
      busy = true;
      try {
        const r = await api.usageStats(days, filters, ctl.signal);
        if (!ctl.signal.aborted) {
          setUsage(r);
          setError("");
        }
      } catch (e) {
        if (!ctl.signal.aborted) setError((e as Error).message);
      } finally {
        busy = false;
        if (!ctl.signal.aborted) setLoading(false);
      }
    };
    void load();
    const timer = setInterval(load, 15000);
    return () => {
      ctl.abort();
      clearInterval(timer);
    };
  }, [days, filters]);
  React.useEffect(() => {
    const ctl = new AbortController();
    const q = new URLSearchParams({ days: String(days), ...filters, page: String(page), page_size: "25" });
    if (date) q.set("date", date);
    setCalls(null);
    http<UsageCallPage>("/tokens/usage/calls?" + q, { signal: ctl.signal })
      .then((r) => {
        if (!ctl.signal.aborted) {
          setCalls(r);
          setCallError("");
        }
      })
      .catch((e) => {
        if (!ctl.signal.aborted) setCallError(e.message);
      });
    return () => ctl.abort();
  }, [days, filters, page, date]);
  const normalized = summarizeTokenUsage({
    input: usage?.summary.input_tokens ?? 0,
    output: usage?.summary.output_tokens ?? 0,
    cacheRead: usage?.summary.cache_read_tokens ?? 0,
    cacheWrite: usage?.summary.cache_write_tokens ?? 0,
  });
  const label = {
    total_tokens: "Token 用量",
    calls: "模型调用",
    output_tokens: "输出用量",
    cache_read_tokens: "缓存读取",
  }[metric];
  const daily = usage?.daily ?? [],
    periodStart = daily[0]?.date,
    periodEnd = daily.at(-1)?.date;
  return (
    <section className="dashboard-model-usage" id="model-usage">
      <header>
        <div>
          <h2>{tr("模型用量")}</h2>
          <p>{tr("调用账本 · 当前时间范围")}</p>
        </div>
        <span>{usage ? fmt(normalized.total) : "—"} {" "}{tr("Token")}</span>
      </header>
      <div className="analytics-filter model-filters">
        <select
          aria-label={tr("用量模型配置")}
          value={filters.profile}
          onChange={(e) => setFilters((v) => ({ ...v, profile: e.target.value }))}
        >
          <option value="all">{tr("全部模型")}</option>
          {usage?.profiles.map((p) => (
            <option key={p.key} value={p.key}>
              {p.name}
            </option>
          ))}
        </select>
        <select
          aria-label={tr("用量关联任务")}
          value={filters.task}
          onChange={(e) => setFilters((v) => ({ ...v, task: e.target.value }))}
        >
          <option value="">{tr("全部任务")}</option>
          {usage?.tasks.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
        </select>
        <select
          aria-label={tr("用量来源")}
          value={filters.source}
          onChange={(e) => setFilters((v) => ({ ...v, source: e.target.value, task: "" }))}
        >
          {[
            ["all", "全部来源"],
            ["task", "测试任务"],
            ["modeling", "业务建模"],
            ["conversation", "平台对话"],
            ["other", "其他调用"],
          ].map(([key, label]) => (
            <option key={key} value={key}>
              {tr(label)}
            </option>
          ))}
        </select>
      </div>
      <div className="dashboard-model-totals">
        <span>
          {tr("调用")}<strong>{usage ? fmt(usage.summary.calls) : "—"}</strong>
        </span>
        <span>
          {tr("输入")}<strong>{fmt(normalized.input)}</strong>
        </span>
        <span>
          {tr("输出")}<strong>{fmt(normalized.output)}</strong>
        </span>
        <span>
          {tr("缓存")}<strong>{fmt(normalized.cacheRead + normalized.cacheWrite)}</strong>
        </span>
      </div>
      {error && (
        <p role="alert" className="text-destructive">
          {error} {tr("· 已保留上次结果")}</p>
      )}
      <section className="analytics-trend">
        <header>
          <div>
            <h2>{tr("用量趋势")}</h2>
            <p>
              {periodStart} — {periodEnd} {tr("· 上海时间")}</p>
          </div>
          <select aria-label={tr("图表统计指标")} value={metric} onChange={(e) => setMetric(e.target.value as typeof metric)}>
            <option value="total_tokens">{tr("Token 用量")}</option>
            <option value="calls">{tr("调用次数")}</option>
            <option value="output_tokens">{tr("输出用量")}</option>
            <option value="cache_read_tokens">{tr("缓存读取")}</option>
          </select>
        </header>
        <div className="analytics-chart" aria-label={tr("每日用量曲线")}>
          {daily.length ? (
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart
                data={daily}
                margin={{ top: 10, right: 16, left: 0, bottom: 0 }}
                onClick={(state: any) => {
                  if (state?.activeLabel) setDate(String(state.activeLabel));
                }}
              >
                <defs>
                  <linearGradient id="usage-area" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="var(--primary)" stopOpacity={0.22} />
                    <stop offset="100%" stopColor="var(--primary)" stopOpacity={0.015} />
                  </linearGradient>
                </defs>
                <CartesianGrid vertical={false} stroke="var(--border)" strokeDasharray="3 5" />
                <XAxis
                  dataKey="date"
                  tickFormatter={(s) => String(s).slice(5)}
                  axisLine={false}
                  tickLine={false}
                  minTickGap={40}
                />
                <YAxis width={65} tickFormatter={fmt} axisLine={false} tickLine={false} />
                <Tooltip
                  labelFormatter={(s) => String(s)}
                  formatter={(v) => [Number(v).toLocaleString(getUILocale()), label]}
                  contentStyle={{ background: "var(--card)", border: "1px solid var(--border)", borderRadius: 10 }}
                />
                <Area
                  dataKey={metric}
                  type="monotone"
                  stroke="var(--primary)"
                  strokeWidth={2}
                  fill="url(#usage-area)"
                  isAnimationActive={false}
                />
              </AreaChart>
            </ResponsiveContainer>
          ) : (
            <p>{loading ? tr("正在读取调用账本…") : tr("该范围没有账本记录")}</p>
          )}
        </div>
      </section>
      <details className="analytics-details model-call-details">
        <summary>{tr("逐次调用明细")}</summary>
        <header>
          <div>
            <h2>{tr("用量明细")}{date ? " · " + date : ""}</h2>
            <p>{tr("逐次调用记录")}</p>
          </div>
          <span>
            {calls?.total ?? "—"} {" "}{tr("次调用")}{" "}
            {date && (
              <button type="button" onClick={() => setDate("")}>
                {tr("清除")}{date} {tr("筛选")}</button>
            )}
          </span>
        </header>
        {callError && <p role="alert">{callError}</p>}
        <div className="overflow-auto">
          <table>
            <thead>
              <tr>
                {["时间", "任务与员工", "配置与模型", "用量", "结果"].map((h) => (
                  <th key={h}>{tr(h)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {calls?.items.map((c) => (
                <tr key={c.id}>
                  <td>{new Date(c.ts).toLocaleString(getUILocale(), { timeZone: "Asia/Shanghai", hour12: false })}</td>
                  <td>
                    {c.task_id ? (
                      <Link href={"/function/tasks/detail/?id=" + c.task_id}>
                        {c.task_name || tr("任务 #") + c.task_id}
                      </Link>
                    ) : (
                      tr("独立会话")
                    )}
                    <small>{employeeDisplayName(c.worker || "")}</small>
                  </td>
                  <td>
                    {c.profile_name}
                    <small>{c.model}</small>
                  </td>
                  <td>
                    {fmt(c.total_tokens)}
                    <small>
                      {tr("输入")}{fmt(c.input_tokens)} {" "}{tr("· 输出")}{" "}{fmt(c.output_tokens)} {" "}{tr("· 缓存")}{" "}
                      {fmt(c.cache_read_tokens + c.cache_write_tokens)}
                    </small>
                  </td>
                  <td data-error={c.status === "error"}>{c.status === "error" ? tr("调用异常") : tr("已记录")}</td>
                </tr>
              ))}
              {!calls?.items.length && (
                <tr>
                  <td colSpan={5}>{calls ? tr("所选范围没有调用记录") : tr("正在读取明细…")}</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <footer>
          <span>{tr("第 {{v0}} 页", {v0: page})}</span>
          <Button size="sm" variant="outline" disabled={!calls || page <= 1} onClick={() => setPage((p) => p - 1)}>
            {tr("上一页")}</Button>
          <Button
            size="sm"
            variant="outline"
            disabled={!calls || page * 25 >= calls.total}
            onClick={() => setPage((p) => p + 1)}
          >
            {tr("下一页")}</Button>
        </footer>
      </details>
    </section>
  );
}
