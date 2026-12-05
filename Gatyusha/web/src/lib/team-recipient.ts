import { AGENT_PRESENTATION } from "./agent-presentation";
import { teamMemberName } from "./team-workspace";
import type { Agent, StudioActor } from "./types";

export interface TeamRecipient {
  id: string;
  label: string;
  taskId: string;
  role: string;
  mode: "consult" | "handoff";
  intentId?: string;
}
export function teamRecipients(taskId: string, members: StudioActor[], agents: Agent[]): TeamRecipient[] {
  const result: TeamRecipient[] = [];
  for (const role of ["mainagent", "business_logic", "counter_planner"]) {
    const agent = agents.find((a) => a.key === role);
    if (!agent?.enabled) continue;
    result.push({
      id: "role:" + role,
      label: agent.name || AGENT_PRESENTATION[role]?.name || role,
      taskId,
      role,
      mode: "consult",
    });
  }
  if (agents.some((a) => a.key === "planner" && a.enabled))
    result.push({
      id: "role:planner",
      label: agents.find((a) => a.key === "planner")!.name,
      taskId,
      role: "planner",
      mode: "handoff",
    });
  if (agents.some((a) => a.key === "worker" && a.enabled))
    for (const member of members) {
      if (
        String(member.owner_task_id) !== taskId ||
        !member.intent_id ||
        !member.live ||
        !/^work#|^worker-task/.test(member.source_worker)
      )
        continue;
      const id = "intent:" + member.intent_id;
      if (result.some((r) => r.id === id)) continue;
      result.push({
        id,
        label: teamMemberName(member, agents),
        taskId,
        role: "worker",
        mode: "handoff",
        intentId: member.intent_id,
      });
    }
  return result;
}
/** Only an explicit leading mention selects a destination; body text is never rewritten. */
export function addressedMessage(input: string, selected: TeamRecipient | undefined, options: TeamRecipient[]) {
  const text = input.trim();
  if (!text.startsWith("@")) return { recipient: selected, text };
  const matches = options
    .flatMap((target) =>
      [...new Set([target.label, ...(target.role === "worker" ? [] : [target.role])])].flatMap((name) => {
        const prefix = "@" + name;
        return text.startsWith(prefix) && (text.length === prefix.length || /\s/.test(text[prefix.length]!))
          ? [{ target, prefix }]
          : [];
      }),
    )
    .sort((a, b) => b.prefix.length - a.prefix.length);
  const match = matches[0];
  if (!match) return null;
  if (matches.some((m) => m.prefix.length === match.prefix.length && m.target.id !== match.target.id)) return null;
  return { recipient: match.target, text: text.slice(match.prefix.length).trim() };
}
