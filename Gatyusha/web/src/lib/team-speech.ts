import type { Activity } from "./types";
const graphRead = new Set([
  "strategy_context",
  "graph_overview",
  "node_detail",
  "list_nodes",
  "list_facts",
  "list_findings",
  "get_task_graph",
  "get_task_worker_trace",
]);
const graphWrite = new Set([
  "record_strategy_review",
  "save_logic_scenario",
  "record_fact",
  "report_finding",
  "add_intent",
  "update_intent",
  "set_goals",
  "set_constraints",
  "add_hint",
]);
/** Only classify an actual tool event or an explicit public speech heading. */
export function teamSpeechPhase(
  item: Pick<Activity, "kind" | "tool" | "summary">,
): { key: string; label: string } | null {
  if (item.kind === "thinking" || item.kind === "usage") return null;
  if (item.kind === "tool_use" || item.kind === "tool_result") {
    if (graphRead.has(item.tool || "")) return { key: "graph-read", label: "读图" };
    if (graphWrite.has(item.tool || ""))
      return { key: "graph-write", label: item.kind === "tool_use" ? "正在写回" : "写回返回" };
    return null;
  }
  const match = item.summary.trim().match(/^(?:#{1,4}\s*|\*\*)?(研判|读图|写回|交接)(?:\*\*)?\s*[:：]/);
  return match
    ? {
        key: ({ 研判: "decision", 读图: "graph-read", 写回: "graph-write", 交接: "handoff" } as Record<string, string>)[
          match[1]
        ]!,
        label: match[1],
      }
    : null;
}
