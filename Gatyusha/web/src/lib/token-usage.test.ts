import assert from "node:assert/strict";
import { test } from "node:test";
import { summarizeTokenUsage } from "./token-usage";
test("cache hits use all input categories, including cache writes, rather than uncached input", () => {
  const actual = summarizeTokenUsage({ input: 5_300_000, cacheRead: 58_000_000, cacheWrite: 0, output: 2_100_000 });
  assert.equal(actual.cacheHitPercent, 92);
  assert.equal(actual.total, 65_400_000);
  assert.equal(summarizeTokenUsage({ input: 100, cacheRead: 700, cacheWrite: 200, output: 20 }).cacheHitPercent, 70);
  assert.equal(summarizeTokenUsage({ input: 0, cacheRead: 500, cacheWrite: 0, output: 0 }).cacheHitPercent, 100);
  assert.equal(summarizeTokenUsage({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }).cacheHitPercent, 0);
});
