/** Canvas projection only. Evidence and complete payloads remain available through node details. */
const fields = new Set([
  "summary",
  "text",
  "name",
  "title",
  "description",
  "hypothesis",
  "confidence",
  "severity",
  "vulnclass",
  "objective_type",
  "branch_key",
  "scenario_id",
  "test_key",
  "url",
  "method",
  "status",
  "action",
  "role",
  "worker",
  "agent_key",
  "outcome",
  "resolution",
  "member_ids",
  "fact_ids",
  "intent_ids",
]);
function compact(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return value.length > 600 ? value.slice(0, 600) + "…" : value;
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (depth > 2) return undefined;
  if (Array.isArray(value))
    return value
      .slice(0, 2000)
      .filter((item) => typeof item === "number" || typeof item === "string")
      .map((item) => compact(item, depth + 1));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => ["facts", "intents", "outcome", "reason", "ts", "evidence_id"].includes(key))
        .map(([key, item]) => [key, compact(item, depth + 1)]),
    );
  return undefined;
}
export function summarizeGraph<T extends { nodes: any[]; edges: any[]; score_revision?: string }>(graph: T) {
  return {
    score_revision: graph.score_revision,
    view: "summary" as const,
    nodes: graph.nodes.map((node) => {
      let payload: Record<string, unknown> = {};
      try {
        const parsed = typeof node.payload === "string" ? JSON.parse(node.payload) : node.payload;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) payload = parsed;
      } catch {}
      const minimal = Object.fromEntries(
        Object.entries(payload)
          .filter(([key]) => fields.has(key))
          .map(([key, value]) => [key, compact(value)]),
      );
      const score = node.exploration_value;
      return {
        ...node,
        payload: JSON.stringify(minimal),
        payload_summary: true,
        ...(score
          ? {
              exploration_value: {
                score: score.score,
                previous_score: score.previous_score,
                delta: score.delta,
                policy: score.policy,
                confidence: score.confidence,
                revision: score.revision,
                task_id: score.task_id,
                branch_score: score.branch_score,
              },
            }
          : {}),
      };
    }),
    edges: graph.edges.map((edge) => {
      const score = edge.exploration_value;
      return { ...edge, ...(score ? { exploration_value: { score: score.score, revision: score.revision } } : {}) };
    }),
  };
}
