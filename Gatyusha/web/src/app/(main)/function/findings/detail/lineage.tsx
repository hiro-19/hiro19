"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";


import * as React from "react";

import { ExplorationGraph } from "@/components/exploration-graph";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import type { Edge, TaskNode } from "@/lib/types";

// FindingLineageView renders the exploration sub-graph from the task's initial
// node down to this finding's node — the same 攻击链路图 canvas as the task graph,
// scoped to just this finding's lineage.
export function FindingLineageView({ findingId }: { findingId: string }) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [nodes, setNodes] = React.useState<TaskNode[]>([]);
  const [edges, setEdges] = React.useState<Edge[]>([]);
  const [loaded, setLoaded] = React.useState(false);
  const [error, setError] = React.useState("");
  const [_retry, setRetry] = React.useState(0);

  React.useEffect(() => {
    let alive = true;
    setLoaded(false);
    setNodes([]);
    setEdges([]);
    setError("");
    api
      .findingLineage(findingId)
      .then((g) => {
        if (!alive) return;
        setNodes(g.nodes ?? []);
        setEdges(g.edges ?? []);
      })
      .catch((e: unknown) => {
        if (alive) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (alive) setLoaded(true);
      });
    return () => {
      alive = false;
    };
  }, [findingId, _retry]);

  if (error)
    return (
      <div role="alert" className="flex items-center gap-3 p-6 text-sm">
        <span className="text-destructive">{tr("链路加载失败：")}{error}</span>
        <Button size="sm" variant="outline" onClick={() => setRetry((v) => v + 1)}>
          {tr("重试")}</Button>
      </div>
    );

  if (loaded && nodes.length === 0) {
    return <p className="p-6 text-muted-foreground text-sm">{tr("该发现没有可用的探索节点记录，无法还原执行路径。")}</p>;
  }

  return (
    <ExplorationGraph
      key={findingId}
      nodes={nodes}
      edges={edges}
      fitInitialView
      className="h-[68vh]"
      emptyHint={loaded ? "无链路" : "加载中…"}
    />
  );
}
