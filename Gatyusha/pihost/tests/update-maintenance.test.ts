import assert from "node:assert/strict";
import { test } from "node:test";
import { UpdateMaintenance } from "../src/updates/maintenance.ts";
import { compareVersions } from "../src/updates/service.ts";

test("stable releases compare numerically and do not upgrade development or malformed versions", () => {
  assert.equal(compareVersions("v0.10.0", "0.2.9"), 1);
  assert.equal(compareVersions("v0.2.0", "0.2.0"), 0);
  assert.equal(compareVersions("0.2.0", "v0.2.1"), -1);
  for (const value of ["dev", "0.02.0", "1.0.0-beta", "1.0", "https://example.com", "999999999999999999999.0.0"])
    assert.equal(compareVersions(value, "0.2.0"), null);
});
test("sessions and requests finish before an atomic update admission barrier is acquired", async () => {
  const gate = new UpdateMaintenance();
  const session = gate.acquire("session"),
    request = gate.acquire("request");
  assert.equal(await gate.prepare("job", async () => true), false);
  session();
  session();
  assert.equal(await gate.prepare("job", async () => true), false);
  request();
  assert.equal(await gate.prepare("job", async () => false), false);
  let allow!: (value: boolean) => void;
  const checking = gate.prepare(
    "job",
    () =>
      new Promise((r) => {
        allow = r;
      }),
  );
  assert.throws(() => gate.acquire("session"), /版本切换/);
  assert.throws(() => gate.acquire("request"), /版本切换/);
  allow(true);
  assert.equal(await checking, true);
  assert.equal(gate.blocked(), true);
});
test("a new process stays read-only during cutover, and a cancelled or completed job releases it", async () => {
  let state = { id: "job", phase: "restarting", updated_at: Date.now() / 1000 };
  const gate = new UpdateMaintenance(() => state);
  assert.equal(gate.blocked(), true);
  state = { ...state, phase: "waiting" };
  assert.equal(gate.blocked(), false);
  assert.equal(await gate.prepare("job", async () => true), true);
  state = { ...state, phase: "cancelled" };
  assert.equal(gate.blocked(), false);
  state = { ...state, phase: "restoring" };
  assert.equal(gate.blocked(), true);
  state = { ...state, phase: "rolled_back" };
  assert.equal(gate.blocked(), false);
});
