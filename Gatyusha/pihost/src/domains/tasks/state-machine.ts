/**
 * B05 任务生命周期与允许的状态转换。
 * 任务可观察状态：created/running/paused/done/failed/timeout；paused 由独立布尔位投影。
 * 意图：open/running/blocked/exhausted/stopped/done/failed。
 */
export type TaskStatus = "created" | "running" | "paused" | "done" | "failed" | "timeout";
export type IntentStatus =
  | "open"
  | "running"
  | "blocked"
  | "exhausted"
  | "stopped"
  | "done"
  | "failed";

/** Gatyusha 可观察转移：从 → 允许到达 */
export const TASK_TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  created: ["running", "paused", "done", "failed"], // 创建即失败/秒完成也合法（launchTask 失败路径）
  running: ["paused", "done", "failed", "timeout"],
  paused: ["running", "done", "failed", "timeout"], // 恢复或暂停态终局（超时仍生效）
  done: [],
  failed: ["running"], // rerun（单条与批量重跑）
  timeout: ["running"], // rerun
};

export const INTENT_TRANSITIONS: Record<IntentStatus, readonly IntentStatus[]> = {
  open: ["running", "stopped", "blocked", "exhausted"],
  running: ["open", "done", "failed", "blocked", "exhausted", "stopped"],
  blocked: ["open", "stopped"],
  exhausted: ["open", "stopped"],
  stopped: [],
  done: [],
  failed: ["open", "stopped"], // model_error 重试：失败回 open（attempts 计数）
};

export class TransitionError extends Error {
  constructor(
    public readonly entity: "task" | "intent",
    public readonly from: string,
    public readonly to: string,
  ) {
    super(`${entity} 不允许 ${from} → ${to}`);
  }
}

export function assertTaskTransition(from: TaskStatus, to: TaskStatus): void {
  if (!TASK_TRANSITIONS[from].includes(to)) throw new TransitionError("task", from, to);
}

export function assertIntentTransition(from: IntentStatus, to: IntentStatus): void {
  if (!INTENT_TRANSITIONS[from].includes(to)) throw new TransitionError("intent", from, to);
}

/** Gatyusha normalizeHeartbeat：应用层下限 600 秒（schema 默认 300 仅是 DDL 便利值） */
export function normalizeHeartbeat(seconds: number | undefined | null): number {
  const n = Number(seconds ?? 600);
  if (!Number.isFinite(n) || n <= 0) return 600;
  return Math.max(600,n);
}
