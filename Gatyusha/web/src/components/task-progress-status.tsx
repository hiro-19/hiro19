"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";


import * as React from "react";
import type { Task } from "@/lib/types";

export function TaskProgressStatus({ task, compact = false }: { task: Task; compact?: boolean }) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  if (["done", "failed", "timeout"].includes(task.status)) return null;
  const paused = task.paused || task.status === "paused",
    queued = task.queued,
    waiting = task.progress?.phase === "planning_retry_wait";
  const message = paused
    ? "任务已暂停"
    : queued
      ? "任务已受理，正在等待执行条件"
      : task.progress?.message || "任务已启动，正在准备执行";
  const updated = task.progress?.updated_at ? new Date(task.progress.updated_at).getTime() : NaN;
  const elapsed = Number.isFinite(updated) ? Math.max(0, Math.floor((now - updated) / 1000)) : 0;
  const nextAttempt = task.progress?.next_attempt_at ? new Date(task.progress.next_attempt_at).getTime() : NaN;
  const remaining = Number.isFinite(nextAttempt) ? Math.max(0, Math.ceil((nextAttempt - now) / 1000)) : null;
  return (
    <div
      className={compact ? "task-progress-status task-progress-compact" : "task-progress-status"}
      role="status"
      data-phase={paused ? "paused" : queued ? "queued" : (task.progress?.phase ?? "starting")}
    >
      <span className={`stream-status-track ${paused || queued || waiting ? "stream-status-track-idle" : ""}`} aria-hidden="true">
        <span />
      </span>
      <span className={compact ? "min-w-0 truncate" : "min-w-0 break-words"} title={message}>{message}</span>
      {!paused && !queued && (waiting || elapsed >= 5) && (
        <span className="ms-auto shrink-0 text-xs text-muted-foreground" aria-hidden="true">
          {waiting && remaining !== null
            ? remaining > 0 ? tr("下轮复盘 {{v0}}s", {v0: remaining}) : tr("下轮复盘即将开始")
            : tr("当前阶段 {{v0}}", {v0: elapsed < 60 ? `${elapsed}s` : `${Math.floor(elapsed / 60)}m ${elapsed % 60}s`})}
        </span>
      )}
    </div>
  );
}
