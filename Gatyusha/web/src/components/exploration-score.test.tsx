import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ExplorationScore } from "./exploration-score";
import type { TaskNode } from "@/lib/types";

const preview: TaskNode = {
  id: "12",
  type: "fact",
  payload: "{}",
  priority: 5,
  state: "confirmed",
  origin: "fixture",
  ts: "2026-12-03T08:00:00Z",
  payload_summary: true,
  exploration_value: {
    score: 74,
    delta: 7,
    previous_score: 67,
    revision: "r1",
    task_id: 1,
    policy: "normal",
    branch_score: 74,
    confidence: "observed",
  },
};
test("a canvas summary cannot render incomplete score explanations while node details are loading", () => {
  assert.equal(renderToStaticMarkup(<ExplorationScore node={preview} />), "");
  const full: TaskNode = {
    ...preview,
    payload_summary: undefined,
    exploration_value: {
      ...preview.exploration_value!,
      factors: [{ label: "evidence fixture", points: 7 }],
      basis_ids: ["11"],
      branch_ids: ["10"],
      revisit_condition: "after new evidence",
    },
  };
  const html = renderToStaticMarkup(<ExplorationScore node={full} />);
  assert.match(html, /evidence fixture/);
  assert.match(html, /#11/);
  assert.match(html, /after new evidence/);
});
