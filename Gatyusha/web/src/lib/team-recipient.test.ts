import assert from "node:assert/strict";
import { test } from "node:test";
import { teamRecipients, addressedMessage } from "./team-recipient";
import { teamActivityText } from "./team-workspace";
import type { Agent, StudioActor } from "./types";
const agents = ["mainagent", "business_logic", "counter_planner", "planner", "worker", "reporter"].map((key) => ({
  key,
  name: key,
  enabled: true,
})) as Agent[];
test("mentions use stable role/intent destinations, excluding unrelated and historical workers", () => {
  const members = [
    { owner_task_id: 10, source_worker: "work#2", intent_id: "55", live: true },
    { owner_task_id: 11, source_worker: "work#1", intent_id: "56", live: true },
    { owner_task_id: 10, source_worker: "work#3", intent_id: "57", live: false },
  ] as StudioActor[];
  const options = teamRecipients("10", members, agents);
  assert.deepEqual(
    options.map((r) => r.id),
    ["role:mainagent", "role:business_logic", "role:counter_planner", "role:planner", "intent:55"],
  );
  assert.equal(options.at(-1)?.intentId, "55");
  assert.equal(options.at(-1)?.mode, "handoff");
  assert.equal(options[1].mode, "consult");
  assert.ok(
    !teamRecipients(
      "10",
      members,
      agents.map((a) => ({ ...a, enabled: false })),
    ).length,
  );
});
test("handoff receipts display public text instead of the internal JSON record", () => {
  assert.equal(
    teamActivityText(
      JSON.stringify({ id: "1", sender: "user", recipient: "planner", body: "clarify" }),
      "交接：@规划师 clarify",
    ),
    "交接：@规划师 clarify",
  );
  assert.equal(teamActivityText('{"evidence":"keep original"}', "summary"), '{"evidence":"keep original"}');
});
test("typed leading mentions really route; unknown or ambiguous recipients never fall back silently", () => {
  const options = teamRecipients("10", [], agents);
  assert.equal(addressedMessage("@business_logic\nreview this", undefined, options)?.recipient?.role, "business_logic");
  assert.equal(addressedMessage("@planner clarify scope", undefined, options)?.recipient?.mode, "handoff");
  assert.equal(addressedMessage("@unknown hello", undefined, options), null);
  assert.equal(addressedMessage("email a@b.example", options[0], options)?.text, "email a@b.example");
  assert.equal(addressedMessage("@business_logic\nreview this", options[0], options)?.text, "review this");
  const same = options.slice(0, 2).map((o) => ({ ...o, label: "同名岗位" }));
  assert.equal(addressedMessage("@同名岗位 hi", undefined, same), null);
});
