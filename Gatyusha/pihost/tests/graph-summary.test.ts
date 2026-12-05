import assert from "node:assert/strict";
import { test } from "node:test";
import { summarizeGraph } from "../src/domains/exploration/graph-summary.ts";

test("canvas projection clips long fields, tolerates legacy payloads and leaves complete records unchanged", () => {
  const original = {
    score_revision: "r1",
    nodes: [
      {
        id: "1",
        state: "confirmed",
        inherited: true,
        source_task_id: "7",
        finding_path: true,
        payload: JSON.stringify({ summary: "x".repeat(5000), evidence: "complete evidence", member_ids: [1, 2, 3] }),
        exploration_value: { score: 74, revision: "r1", factors: [{ label: "proof", points: 7 }] },
      },
      ...["null", "[]", "42", "invalid"].map((payload, index) => ({ id: String(index + 2), state: "open", payload })),
    ],
    edges: [{ src: "1", dst: "2", rel: "yields" }],
  };
  const before = JSON.stringify(original),
    projected = summarizeGraph(original),
    payload = JSON.parse(projected.nodes[0].payload);
  assert.equal(JSON.stringify(original), before);
  assert.equal(projected.nodes[0].payload_summary, true);
  assert.equal(payload.summary.length, 601);
  assert.equal(payload.evidence, undefined);
  assert.deepEqual(payload.member_ids, [1, 2, 3]);
  assert.equal(projected.nodes[0].exploration_value!.score, 74);
  assert.equal(projected.nodes[0].finding_path, true);
  assert.equal(projected.nodes[0].source_task_id, "7");
  assert.deepEqual(
    projected.nodes.slice(1).map((node) => JSON.parse(node.payload)),
    [{}, {}, {}, {}],
  );
  assert.deepEqual(projected.edges, original.edges);
});
