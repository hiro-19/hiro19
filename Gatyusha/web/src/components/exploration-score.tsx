"use client";
import { tr, getUILocale } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";

import { useEffect, useState } from "react";
import type { TaskNode } from "@/lib/types";
export function ExplorationScore({ node }: { node: TaskNode }) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const value = node.exploration_value;
  const [history, setHistory] = useState<{ score: number; created_at: string }[]>([]);
  useEffect(() => {
    setHistory([]);
    if (!value || node.inherited || node.payload_summary) return;
    const ctl = new AbortController();
    fetch("/api/tasks/" + value.task_id + "/strategy/scores/" + node.id, {
      credentials: "include",
      headers:
        typeof window !== "undefined" && localStorage.getItem("gatyusha_token")
          ? { Authorization: "Bearer " + localStorage.getItem("gatyusha_token") }
          : {},
      signal: ctl.signal,
    })
      .then((r) => (r.ok ? r.json() : []))
      .then(setHistory)
      .catch(() => {});
    return () => ctl.abort();
  }, [node.id, node.inherited, node.payload_summary, value?.task_id, value?.revision]);
  if (!value || node.payload_summary || !value.factors || !value.basis_ids) return null;
  return (
    <section className="border-t pt-3 space-y-2" aria-label={tr("探索价值依据")}>
      <div className="flex items-center justify-between">
        <h4 className="text-xs font-medium">{tr("探索价值")}</h4>
        <strong className="tabular-nums text-blue-600 dark:text-blue-300">
          {value.score}/100{" "}
          {value.delta !== 0 && (
            <small>
              {value.delta > 0 ? "↑" : "↓"}
              {Math.abs(value.delta)}
            </small>
          )}
        </strong>
      </div>
      <p className="text-xs text-muted-foreground">
        {value.policy === "priority" ? tr("优先投入") : value.policy === "low_frequency" ? tr("低频回访") : tr("常规探索")} {" "}{tr("· 分支")}{" "}
        {value.branch_score} ·{" "}
        {tr((
          {
            observed: "已观察",
            inferred: "待验证",
            estimated: "估计",
            verified: "已复核",
            not_reviewed: "待复核",
            not_reproduced: "未复现",
            needs_evidence: "待补证",
          } as Record<string, string>
        )[value.confidence]) || value.confidence}
      </p>
      <dl className="text-xs space-y-1">
        {value.factors.map((f, i) => (
          <div key={i} className="flex gap-3 justify-between">
            <dt>{f.label}</dt>
            <dd className="tabular-nums">
              {f.points > 0 ? "+" : ""}
              {f.points}
            </dd>
          </div>
        ))}
      </dl>
      {!!value.basis_ids.length && (
        <p className="text-xs text-muted-foreground">{tr("依据节点：")}{value.basis_ids.map((id) => "#" + id).join("、")}</p>
      )}
      <p className="text-xs text-muted-foreground">{value.revisit_condition}</p>
      <p className="text-[11px] text-muted-foreground">{tr("分数表示探索投入价值；漏洞等级以发现及复核记录为准。")}</p>
      {history.length > 0 && (
        <div className="text-xs">
          <span className="text-muted-foreground">{tr("最近变化")}</span>
          <ol className="mt-1 space-y-1">
            {history.slice(0, 8).map((h, i) => (
              <li className="flex justify-between" key={i}>
                <span>{new Date(h.created_at).toLocaleString(getUILocale())}</span>
                <span>{h.score}</span>
              </li>
            ))}
          </ol>
        </div>
      )}
    </section>
  );
}
