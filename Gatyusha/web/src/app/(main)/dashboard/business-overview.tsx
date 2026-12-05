"use client";
import { tr, getUILocale } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";

import * as React from "react";
import Link from "next/link";
import { AreaChart, Area, CartesianGrid, XAxis, YAxis, Tooltip, ResponsiveContainer } from "recharts";
import { WorkspaceHeader } from "@/components/workspace-header";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/status-badge";
import { api, http } from "@/lib/api";
import type { DashboardActivity, DashboardUsage } from "@/lib/types";

const stateLabels: Record<string, string> = {
  get running() { return tr("执行中"); },
  get queued() { return tr("排队中"); },
  get paused() { return tr("已暂停"); },
  get created() { return tr("待启动"); },
  get done() { return tr("已完成"); },
  get failed() { return tr("失败"); },
  get timeout() { return tr("已超时"); },
  get archived() { return tr("已归档"); },
};
const stateOrder = ["running", "queued", "paused", "created", "done", "failed", "timeout", "archived"];
const fmt = (n: number) =>
  n >= 1e6 ? (n / 1e6).toFixed(2) + "M" : n >= 1000 ? (n / 1000).toFixed(1) + "K" : n.toLocaleString(getUILocale());

export function BusinessDashboard({
  ModelUsage,
}: {
  ModelUsage: React.ComponentType<{ days: number; onUsage: (usage: DashboardUsage | null) => void }>;
}) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [days, setDays] = React.useState(90),
    [date, setDate] = React.useState(""),
    [page, setPage] = React.useState(1);
  const [data, setData] = React.useState<DashboardActivity | null>(null),
    [error, setError] = React.useState("");
  const [usage, setUsage] = React.useState<DashboardUsage | null>(null),
    [pending, setPending] = React.useState(0);
  const [busy, setBusy] = React.useState(false);
  React.useEffect(() => {
    const ctl = new AbortController();
    let working = false;
    const load = async () => {
      if (working || document.hidden) return;
      working = true;
      setBusy(true);
      try {
        const q = new URLSearchParams({ days: String(days), page: String(page) });
        if (date) q.set("date", date);
        const next = await http<DashboardActivity>("/dashboard/activity?" + q, { signal: ctl.signal });
        if (!ctl.signal.aborted) {
          setData(next);
          setError("");
        }
      } catch (e) {
        if (!ctl.signal.aborted) setError((e as Error).message);
      } finally {
        working = false;
        if (!ctl.signal.aborted) setBusy(false);
      }
    };
    void load();
    const timer = setInterval(load, 15000);
    return () => {
      ctl.abort();
      clearInterval(timer);
    };
  }, [days, date, page]);
  React.useEffect(() => {
    let alive = true;
    const load = () =>
      void api
        .interceptPending()
        .then((v) => {
          if (alive) setPending(v.length);
        })
        .catch(() => {});
    load();
    const timer = setInterval(load, 15000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, []);
  const selectDay = (value: string) => {
    setDate(value);
    setPage(1);
  };
  const counts = new Map(data?.states.map((s) => [s.state, s.count]) ?? []);
  const daily = data?.daily ?? [],
    peak = Math.max(1, ...daily.map((d) => d.findings));
  const blanks = daily[0] ? (new Date(daily[0].date + "T00:00:00Z").getUTCDay() + 6) % 7 : 0;
  const detailReady = data?.findings.date === date && data?.findings.page === page && !busy;
  return (
    <div className="usage-dashboard business-dashboard">
      <WorkspaceHeader
        title={tr("仪表盘")}
        compact
        actions={
          <Button asChild size="sm">
            <Link href="/function/tasks/">{tr("发起任务")}</Link>
          </Button>
        }
      />
      <div className="analytics-filter dashboard-periods" aria-label={tr("仪表盘时间范围")}>
        <div>
          {[7, 30, 90, 365, 0].map((n) => (
            <button
              type="button"
              key={n}
              aria-pressed={days === n}
              onClick={() => {
                setDays(n);
                selectDay("");
              }}
            >
              {n ? n + tr(" 天") : tr("全部")}
            </button>
          ))}
        </div>
        <span>{tr("上海时间")}</span>
      </div>
      {error && (
        <p role="alert" className="text-destructive">
          {error} {tr("· 已保留上次结果")}</p>
      )}
      <div className="analytics-summary dashboard-overview-summary">
        <Link href="/function/tasks/">
          <span>{tr("测试任务")}</span>
          <strong data-testid="tasks-total">{data?.summary.tasks.total ?? "—"}</strong>
          <small>
            {tr("本期新增")}{data?.summary.tasks.created ?? "—"} {" "}{tr("· 完成")}{" "}{data?.summary.tasks.completed ?? "—"}
          </small>
        </Link>
        <Link href="/function/tasks/">
          <span>{tr("正在执行")}</span>
          <strong>{data ? (counts.get("running") ?? 0) : "—"}</strong>
          <small>
            {tr("排队")}{counts.get("queued") ?? 0} {" "}{tr("· 暂停")}{" "}{counts.get("paused") ?? 0}
          </small>
        </Link>
        <Link href="/function/findings/">
          <span>{tr("本期发现")}</span>
          <strong data-testid="findings-total">{data?.summary.findings.total ?? "—"}</strong>
          <small>{tr("严重及高危")}{" "}{data?.summary.findings.high_risk ?? "—"}</small>
        </Link>
        <a href="#model-usage">
          <span>{tr("模型调用")}</span>
          <strong>{usage ? fmt(usage.summary.calls) : "—"}</strong>
          <small>{usage ? fmt(usage.summary.total_tokens) : "—"} {" "}{tr("Token · 当前模型筛选")}</small>
        </a>
      </div>
      {pending > 0 && (
        <Link className="analytics-attention" href="/system/intercept/approvals/">
          {pending} {tr("项操作等待确认 →")}</Link>
      )}
      <div className="dashboard-business-grid">
        <section className="analytics-trend findings-trend">
          <header>
            <div>
              <h2>{tr("发现趋势")}</h2>
              <p>
                {data?.period.start} — {data?.period.end}
              </p>
            </div>
            <div className="dashboard-chart-legend">
              <span>{tr("新增发现")}</span>
              <span>{tr("严重及高危")}</span>
            </div>
          </header>
          <div className="analytics-chart" aria-label={tr("每日发现数量曲线")}>
            {daily.length ? (
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart
                  data={daily}
                  margin={{ top: 10, right: 16, left: 0, bottom: 0 }}
                  onClick={(state: any) => {
                    if (state?.activeLabel) selectDay(String(state.activeLabel));
                  }}
                >
                  <defs>
                    <linearGradient id="findings-area" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="var(--primary)" stopOpacity={0.2} />
                      <stop offset="100%" stopColor="var(--primary)" stopOpacity={0.01} />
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
                  <YAxis width={36} allowDecimals={false} axisLine={false} tickLine={false} />
                  <Tooltip
                    labelFormatter={(s) => String(s)}
                    formatter={(v, name) => [
                      Number(v).toLocaleString(getUILocale()),
                      name === "findings" ? "新增发现" : "严重及高危",
                    ]}
                    contentStyle={{ background: "var(--card)", border: "1px solid var(--border)", borderRadius: 10 }}
                  />
                  <Area
                    dataKey="findings"
                    type="linear"
                    stroke="var(--primary)"
                    strokeWidth={2}
                    fill="url(#findings-area)"
                    isAnimationActive={false}
                  />
                  <Area
                    dataKey="high_risk"
                    type="linear"
                    stroke="var(--destructive)"
                    strokeWidth={1.5}
                    strokeDasharray="4 3"
                    fill="transparent"
                    isAnimationActive={false}
                  />
                </AreaChart>
              </ResponsiveContainer>
            ) : (
              <p>{tr("正在读取发现记录…")}</p>
            )}
          </div>
          <div className="dashboard-outcomes">
            <span>
              {tr("严重")}<strong>{data?.summary.findings.critical ?? 0}</strong>
            </span>
            <span>
              {tr("高危")}<strong>{data?.summary.findings.high ?? 0}</strong>
            </span>
            <span>
              {tr("中危")}<strong>{data?.summary.findings.medium ?? 0}</strong>
            </span>
            <span>
              {tr("低危")}<strong>{data?.summary.findings.low ?? 0}</strong>
            </span>
          </div>
        </section>
        <section className="dashboard-task-monitor">
          <header>
            <div>
              <h2>{tr("任务进展")}</h2>
              <p>{tr("当前状态 · 不含业务建模任务")}</p>
            </div>
            <Link href="/function/tasks/">{tr("查看任务 →")}</Link>
          </header>
          <div className="dashboard-state-list">
            {stateOrder
              .filter((key) => counts.has(key))
              .map((key) => (
                <div key={key}>
                  <span>{stateLabels[key]}</span>
                  <div>
                    <i
                      style={{
                        width: (100 * (counts.get(key) ?? 0)) / Math.max(1, data?.summary.tasks.total ?? 1) + "%",
                      }}
                    />
                  </div>
                  <strong>{counts.get(key)}</strong>
                </div>
              ))}
          </div>
          <div className="dashboard-recent-tasks">
            {data?.recent_tasks.map((t) => (
              <Link key={t.id} href={"/function/tasks/detail/?id=" + t.id}>
                <span>{t.name}</span>
                <small>{stateLabels[t.state] || t.state}</small>
              </Link>
            ))}
            {data && !data.recent_tasks.length && <p>{tr("暂无测试任务")}</p>}
          </div>
        </section>
      </div>
      <section className="analytics-heat findings-heat">
        <header>
          <div>
            <h2>{tr("发现日历")}</h2>
            <p>{tr("每日新增入库数量 · 点击日期查看发现")}</p>
          </div>
          {date && (
            <button type="button" onClick={() => selectDay("")}>
              {tr("清除")}{date} {tr("筛选")}</button>
          )}
        </header>
        <div className="usage-calendar" role="group" aria-label={tr("每日发现数量热力图")}>
          {Array.from({ length: blanks }, (_, i) => (
            <span key={"blank" + i} />
          ))}
          {daily.map((d) => (
            <button
              type="button"
              className="usage-day"
              key={d.date}
              aria-pressed={date === d.date}
              data-count={d.findings}
              data-level={d.findings === 0 ? 0 : Math.min(4, Math.ceil((d.findings / peak) * 4))}
              aria-label={d.date + tr(" · 新增发现 ") + d.findings + tr(" · 高风险 ") + d.high_risk}
              title={d.date + tr(" · 新增发现 ") + d.findings + tr(" · 高风险 ") + d.high_risk}
              onClick={() => selectDay(date === d.date ? "" : d.date)}
            />
          ))}
        </div>
        <footer>
          <span>{data?.period.start}</span>
          <span className="calendar-end">{data?.period.end}</span>
          <span>{tr("少")}</span>
          {[0, 1, 2, 3, 4].map((n) => (
            <i className="usage-day" key={n} data-level={n} />
          ))}
          <span>{tr("多")}</span>
        </footer>
      </section>
      <section className="analytics-details dashboard-findings">
        <header>
          <div>
            <h2>{tr("发现明细")}{date ? " · " + date : ""}</h2>
            <p>{tr("按首次入库时间统计")}</p>
          </div>
          <span>{tr("{{v0}} 项发现", {v0: detailReady ? data.findings.total : "—"})}</span>
        </header>
        <div className="overflow-auto">
          <table>
            <thead>
              <tr>
                {["发现", "风险", "所属任务", "发现时间"].map((t) => (
                  <th key={t}>{tr(t)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {detailReady &&
                data.findings.items.map((f) => (
                  <tr key={f.id}>
                    <td>
                      <Link href={"/function/findings/detail/?id=" + f.id}>{f.title}</Link>
                    </td>
                    <td>
                      <StatusBadge domain="severity" value={f.severity} />
                    </td>
                    <td>
                      {f.task_id ? (
                        <Link href={"/function/tasks/detail/?id=" + f.task_id}>
                          {f.task_name || tr("任务 #") + f.task_id}
                        </Link>
                      ) : (
                        tr("未关联任务")
                      )}
                    </td>
                    <td>
                      {new Date(f.created_at).toLocaleString(getUILocale(), { timeZone: "Asia/Shanghai", hour12: false })}
                    </td>
                  </tr>
                ))}
              {(!detailReady || !data.findings.items.length) && (
                <tr>
                  <td colSpan={4}>{detailReady ? tr("所选范围暂无发现") : tr("正在读取发现…")}</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <footer>
          <span>{tr("第 {{v0}} 页", {v0: page})}</span>
          <Button
            size="sm"
            variant="outline"
            disabled={!detailReady || page <= 1}
            onClick={() => setPage((p) => p - 1)}
          >
            {tr("上一页")}</Button>
          <Button
            size="sm"
            variant="outline"
            disabled={!detailReady || page * 10 >= data.findings.total}
            onClick={() => setPage((p) => p + 1)}
          >
            {tr("下一页")}</Button>
        </footer>
      </section>
      <ModelUsage days={days} onUsage={setUsage} />
    </div>
  );
}
