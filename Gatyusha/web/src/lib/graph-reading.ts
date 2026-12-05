import type { TaskNode, Edge } from "./types";
export function graphNodeText(n: TaskNode) {
  try {
    const p = JSON.parse(n.payload || "{}");
    return String(p.summary || p.text || p.name || p.description || n.id);
  } catch {
    return n.payload || n.id;
  }
}
export function directionRoots(nodes: TaskNode[], edges: Edge[]) {
  const goals = nodes.filter((n) => n.type === "goal" && n.state !== "deleted");
  if (goals.length) return goals;
  const spawned = new Set(edges.filter((e) => e.rel === "spawns").map((e) => e.dst));
  const intents = nodes.filter((n) => n.type === "intent" && !spawned.has(n.id) && n.state !== "deleted");
  const remaining = nodes.filter((n) => n.type === "intent");
  return intents.length ? intents : remaining.length ? remaining : nodes.filter((n) => n.state !== "deleted");
}
export function graphNeighborhood(nodes: TaskNode[], edges: Edge[], root: string, mode: "direction" | "detail") {
  const available = new Set(nodes.map((n) => n.id)),
    ids = new Set([root]);
  const up = new Map<string, string[]>(),
    down = new Map<string, string[]>();
  for (const e of edges) {
    if (e.rel === "covers") continue;
    up.set(e.dst, [...(up.get(e.dst) || []), e.src]);
    down.set(e.src, [...(down.get(e.src) || []), e.dst]);
  }
  const walk = (map: Map<string, string[]>, start: string, depth: number) => {
    let todo: [string, number][] = [[start, 0]];
    const visited = new Set<string>();
    while (todo.length) {
      const [id, d] = todo.shift()!;
      if (visited.has(id)) continue;
      visited.add(id);
      if (available.has(id)) ids.add(id);
      if (d < depth) for (const child of map.get(id) || []) todo.push([child, d + 1]);
    }
  };
  walk(up, root, Number.MAX_SAFE_INTEGER);
  walk(down, root, mode === "direction" ? Number.MAX_SAFE_INTEGER : 2);
  return { nodes: nodes.filter((n) => ids.has(n.id)), edges: edges.filter((e) => ids.has(e.src) && ids.has(e.dst)) };
}
