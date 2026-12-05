import assert from "node:assert/strict";
import { test } from "node:test";
import { BoundedDetails } from "./bounded-details";
import { createFrameBatch } from "./frame-batch";
import { mergeSessionBatch } from "./session-batch";
import type { Activity } from "./types";

test("detail cache coalesces requests, retries failures and evicts by byte and entry budgets", async () => {
  const cache = new BoundedDetails(20, 2);
  let calls = 0;
  const load = async () => {
    calls++;
    return "12345";
  };
  assert.deepEqual(await Promise.all([cache.get("a", load), cache.get("a", load)]), ["12345", "12345"]);
  assert.equal(calls, 1);
  await cache.get("b", load);
  await cache.get("a", load);
  await cache.get("c", load);
  await cache.get("a", load);
  assert.equal(calls, 3);
  await cache.get("b", load);
  assert.equal(calls, 4, "least recently used entry was evicted");
  let retries = 0;
  await assert.rejects(
    cache.get("failed", async () => {
      retries++;
      throw Error("offline");
    }),
  );
  assert.equal(
    await cache.get("failed", async () => {
      retries++;
      return "ok";
    }),
    "ok",
  );
  assert.equal(retries, 2);
  await cache.get("oversized", async () => "x".repeat(30));
  await cache.get("oversized", async () => {
    calls++;
    return "x".repeat(30);
  });
  assert.equal(calls, 5, "an oversized result is returned but not retained");
});

test("stream batches retain every event, bound a burst and drain without animation frames", async () => {
  const seen: number[][] = [];
  const batch = createFrameBatch<number>((items) => seen.push(items), 3);
  batch.push(1);
  batch.push(2);
  assert.equal(seen.length, 0);
  batch.push(3);
  assert.deepEqual(seen, [[1, 2, 3]]);
  batch.push(4);
  batch.push(5);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(seen, [
    [1, 2, 3],
    [4, 5],
  ]);
  batch.push(6);
  batch.close();
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(seen.flat(), [1, 2, 3, 4, 5]);
});

const activity = (seq: number, worker = "main", kind: Activity["kind"] = "text"): Activity => ({
  seq,
  worker,
  kind,
  summary: String(seq),
  ts: "2026-12-03T08:00:00Z",
});
const empty = () => ({
  items: [] as Activity[],
  loaded: true,
  loading: false,
  hasMore: false,
  earliestSeq: 0,
  unread: 0,
  lastTs: "",
});
test("batched sessions merge ordering and replay, preserve older history while reading and retain cold-session receipts", () => {
  const a = activity(1),
    previous = {
      main: { ...empty(), items: [a, activity(2), activity(3)], earliestSeq: 1 },
      cold: { ...empty(), loaded: false },
    };
  const next = mergeSessionBatch(
    previous,
    [
      activity(5),
      activity(4),
      activity(4),
      activity(6, "cold", "thinking"),
      activity(7, "cold", "usage"),
      activity(8, "cold", "result"),
    ],
    (item) => item.worker,
    empty,
    "main",
    false,
    3,
  );
  assert.deepEqual(
    next.main.items.map((item) => item.seq),
    [1, 2, 3, 4, 5],
  );
  assert.equal(next.main.items[0], a);
  assert.deepEqual(
    previous.main.items.map((item) => item.seq),
    [1, 2, 3],
  );
  assert.deepEqual(
    next.cold.items.map((item) => item.seq),
    [7, 8],
  );
  assert.equal(next.cold.loaded, false);
  const following = mergeSessionBatch(next, [activity(6)], (item) => item.worker, empty, "main", true, 3);
  assert.deepEqual(
    following.main.items.map((item) => item.seq),
    [4, 5, 6],
  );
  assert.equal(following.main.earliestSeq, 4);
  assert.equal(following.main.hasMore, true);
});
