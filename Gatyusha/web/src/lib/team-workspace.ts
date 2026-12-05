import { AGENT_PRESENTATION, workerEmployeeName } from "./agent-presentation";
import type { Activity, Agent, StudioActor } from "./types";

export function teamMemberId(owner: string | number, worker: string): string {
  const slot = worker.match(/^(?:work#|worker-task\d+-)(\d+)$/);
  const role = slot ? `worker:${slot[1]}` : worker === "mainagent" ? "main" : worker;
  return `${owner}:${role}`;
}

export function teamRole(worker: string, kind = ""): string {
  if (/^(work#|worker-task)/.test(worker)) return "worker";
  if (/model/.test(`${worker} ${kind}`)) return "modeler";
  if (/report/.test(`${worker} ${kind}`)) return "reporter";
  if (/retest/.test(`${worker} ${kind}`)) return "retester";
  return AGENT_PRESENTATION[worker] ? worker : AGENT_PRESENTATION[kind] ? kind : "worker";
}

export function teamMemberName(actor: Pick<StudioActor, "source_worker" | "kind">, agents: Agent[]): string {
  const key = teamRole(actor.source_worker, actor.kind);
  const configured = agents.find((agent) => agent.key === key)?.name?.trim();
  const name = configured || AGENT_PRESENTATION[key]?.name || "专项研究员";
  const slot = actor.source_worker.match(/(?:work#|worker-task\d+-)(\d+)$/)?.[1];
  return slot
    ? !configured || configured === AGENT_PRESENTATION.worker?.name
      ? workerEmployeeName(actor.source_worker)
      : name + " · " + slot
    : name;
}

export function teamPortrait(role: string, worker = ""): number {
  const portraits: Record<string, number> = {
    mainagent: 0,
    planner: 1,
    goals: 1,
    worker: 2,
    modeler: 4,
    reporter: 5,
    retester: 3,
  };
  const slot = worker.match(/(?:work#|worker-task\d+-)(\d+)$/)?.[1];
  return slot ? 2 + ((Number(slot) - 1) % 3) : (portraits[role] ?? 2);
}

export interface TeamActivity extends Activity {
  ownerTaskId: string;
}

export function teamActivityKey(item: TeamActivity): string {
  return `${item.ownerTaskId}:${item.seq}`;
}

/** Message receipts are structured audit data; the chat shows the public handoff text. */
export function teamActivityText(detail: string, summary: string): string {
  try {
    const receipt = JSON.parse(detail);
    if (typeof receipt?.body === "string" && typeof receipt.sender === "string" && typeof receipt.recipient === "string" && receipt.id) {
      return summary || receipt.body;
    }
  } catch {}
  return detail || summary;
}

export function visibleTeamActivity(item: Activity): boolean {
  return item.kind !== "thinking" && item.kind !== "usage";
}

export function mergeTeamActivity(current: TeamActivity[], incoming: TeamActivity[], limit = 1200): TeamActivity[] {
  const rows = new Map(current.map((item) => [teamActivityKey(item), item]));
  for (const item of incoming) {
    if (visibleTeamActivity(item)) rows.set(teamActivityKey(item), item);
  }
  return [...rows.values()]
    .sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts) || a.seq - b.seq || a.ownerTaskId.localeCompare(b.ownerTaskId))
    .slice(-limit);
}
