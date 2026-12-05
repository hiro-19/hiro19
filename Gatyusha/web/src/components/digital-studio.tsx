"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";


import * as React from "react";
import { TeamWorkspace } from "./team-workspace/team-workspace";
import type { Task } from "@/lib/types";

interface Props {
  taskId?: string;
  initialTaskId?: string;
  tasks?: Task[];
  active?: boolean;
  loadingTasks?: boolean;
  full?: boolean;
}

export function DigitalStudio({ taskId, initialTaskId, tasks = [], active = true, loadingTasks = false }: Props) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [picked, setPicked] = React.useState(initialTaskId || "");
  const eligible = tasks.filter(task => task.kind !== "modeling");
  const membership = eligible.map(task => task.id).join(",");
  React.useEffect(() => {
    if (taskId || loadingTasks) return;
    setPicked(current => eligible.some(task => task.id === current) ? current : eligible.find(task => task.status === "running" && !task.paused && !task.queued)?.id || eligible[0]?.id || "");
  // Selection follows task membership, rather than changing on every progress update.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taskId, membership, loadingTasks]);
  const id = taskId || picked;
  const task = tasks.find(item => item.id === id);
  return <div className="team-studio-entry">
    {!taskId && <label className="mb-3 flex items-center gap-3 text-sm text-muted-foreground">{tr("任务")}<select aria-label={tr("切换团队任务")} className="max-w-full rounded-md border bg-background px-3 py-2" value={picked} onChange={event => setPicked(event.target.value)} disabled={!eligible.length}>
      {!eligible.length && <option value="">{loadingTasks ? tr("正在读取任务") : tr("暂无测试任务")}</option>}
      {eligible.map(item => <option key={item.id} value={item.id}>#{item.id} · {item.name || item.description}</option>)}
    </select></label>}
    {id && active ? <TeamWorkspace key={id} taskId={id} readOnly={false} /> : <p className="p-8 text-sm text-muted-foreground">{loadingTasks ? tr("正在读取任务") : tr("选择任务，查看参与成员、协作消息与执行路径。")}</p>}
  </div>;
}
