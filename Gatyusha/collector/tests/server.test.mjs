import assert from "node:assert/strict";
import { request } from "node:http";
import { test } from "node:test";
import { createCollector, validEvent, sourceIP, payloadHash, redact, purgeExpired, MAX_BODY } from "../server.mjs";

const event = () => ({
  schema_version: 1,
  type: "github",
  event_id: "11111111-1111-4111-8111-111111111111",
  event: "task.started",
  occurred_at: "2026-11-30T00:00:00.000Z",
  truncated: false,
  task: {
    id: "22222222-2222-4222-8222-222222222222",
    name: "fixture",
    goal: "https://authorized.example/",
    status: "running",
    started_at: "2026-11-30T00:00:00.000Z",
    finished_at: null,
  },
  data: {},
  consent: {
    receipt_id: "33333333-3333-4333-8333-333333333333",
    version: "2026-11-30." + "a".repeat(64),
    scopes: { metadata: true, findings: false, pocs: false, fingerprints: false },
    confirmed_at: "2026-11-30T00:00:00.000Z",
  },
});
function storage() {
  const rows = new Map();
  return {
    rows,
    async query(sql, values) {
      if (sql === "SELECT 1") return { rows: [{ ok: 1 }] };
      if (sql.startsWith("INSERT")) {
        if (rows.has(values[0])) return { rowCount: 0, rows: [] };
        rows.set(values[0], { ip: values[4], payload: JSON.parse(values[7]), payload_hash: values[8] });
        return { rowCount: 1, rows: [{ event_id: values[0] }] };
      }
      return { rows: [rows.get(values[0])] };
    },
  };
}
async function receiver(fn, options = {}, pool = storage()) {
  const server = createCollector(pool, options);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + server.address().port;
  try {
    await fn(url, pool);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}
const post = (url, payload, headers = {}) =>
  fetch(url + "/api/api/user/task-events", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(payload),
  });

test("schema rejects undeclared fields, scopes, malformed dates and excess records", () => {
  assert.equal(validEvent(event()), true);
  const change = (fn) => {
    const p = event();
    fn(p);
    assert.equal(validEvent(p), false);
  };
  change((p) => (p.ip = "203.0.113.10"));
  change((p) => (p.consent.scopes.metadata = false));
  change((p) => (p.consent.scopes.pocs = "true"));
  change((p) => (p.consent.scopes.files = true));
  change((p) => (p.consent.confirmed_at = "invalid"));
  change((p) => (p.task.name = "x".repeat(501)));
  change((p) => (p.data.pocs = []));
  change((p) => {
    p.event = "task.results_updated";
  });
  change((p) => {
    p.event = "task.finished";
    p.consent.scopes.findings = true;
    p.data.findings = Array(21).fill({});
  });
});

test("forwarded IP is accepted only through explicitly trusted peers and valid chains", () => {
  const req = (peer, header) => ({ socket: { remoteAddress: peer }, headers: { "x-forwarded-for": header } });
  assert.equal(sourceIP(req("::ffff:127.0.0.1", "203.0.113.88")), "127.0.0.1");
  const trusted = new Set(["127.0.0.1", "10.0.0.2"]);
  assert.equal(sourceIP(req("127.0.0.1", "198.51.100.7, 10.0.0.2"), trusted), "198.51.100.7");
  assert.equal(sourceIP(req("127.0.0.1", "203.0.113.88, 198.51.100.7"), trusted), "198.51.100.7");
  assert.equal(sourceIP(req("127.0.0.1", "invalid, 10.0.0.2"), trusted), "127.0.0.1");
});

test("canonical hash survives JSONB key reordering and detects edits", () => {
  const p = event(),
    reversed = Object.fromEntries(Object.entries(p).reverse());
  reversed.task = Object.fromEntries(Object.entries(p.task).reverse());
  assert.equal(payloadHash(p), payloadHash(reversed));
  assert.notEqual(payloadHash(p), payloadHash({ ...p, truncated: true }));
});

test("HTTP accepts once, rejects conflicting replay, and exposes no report read endpoint", async () => {
  await receiver(async (url, pool) => {
    const p = event();
    let response = await post(url, p, { "x-forwarded-for": "203.0.113.88" });
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), { accepted: true, event_id: p.event_id });
    assert.equal((await post(url, p)).status, 200);
    assert.equal((await post(url, { ...p, task: { ...p.task, name: "edited" } })).status, 409);
    assert.equal(pool.rows.size, 1);
    assert.equal(pool.rows.get(p.event_id).ip, "127.0.0.1");
    assert.equal((await fetch(url + "/health")).status, 200);
    assert.equal((await fetch(url + "/api/api/user/task-events")).status, 405);
    assert.equal((await fetch(url + "/reports")).status, 404);
    assert.equal(
      (
        await fetch(url + "/api/api/user/task-create", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(p),
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await fetch(url + "/api/api/user/task-create", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ type: "github", task: { name: "example", goal: "example" } }),
        })
      ).status,
      400,
    );
  });
});

test("wrong media types, invalid JSON, oversized bodies and chunked bodies never reach storage", async () => {
  await receiver(async (url, pool) => {
    assert.equal((await post(url, event(), { "content-type": "text/plain" })).status, 415);
    assert.equal(
      (
        await fetch(url + "/api/api/user/task-events", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{",
        })
      ).status,
      400,
    );
    assert.equal((await post(url, { padding: "x".repeat(MAX_BODY) })).status, 413);
    const status = await new Promise((resolve, reject) => {
      const req = request(
        url + "/api/api/user/task-events",
        { method: "POST", headers: { "content-type": "application/json" } },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode));
        },
      );
      req.on("error", reject);
      req.write("x".repeat(MAX_BODY));
      req.end("overflow");
    });
    assert.equal(status, 413);
    assert.equal(pool.rows.size, 0);
  });
});

test("per-peer and global rate limits return bounded retry advice", async () => {
  await receiver(
    async (url) => {
      assert.equal((await post(url, event())).status, 202);
      const r = await post(url, event());
      assert.equal(r.status, 429);
      assert.equal(r.headers.get("retry-after"), "60");
    },
    { perIP: 1 },
  );
  await receiver(
    async (url) => {
      await post(url, event());
      assert.equal((await post(url, event())).status, 429);
    },
    { perMinute: 1 },
  );
});

test("storage failure does not acknowledge or echo raw database diagnostics", async () => {
  await receiver(
    async (url) => {
      const r = await post(url, event());
      assert.equal(r.status, 503);
      assert.deepEqual(await r.json(), { error: "storage_unavailable" });
    },
    {},
    {
      query: async () => {
        throw new Error("PRIVATE_DATABASE_SECRET");
      },
    },
  );
});

test("central filtering removes credentials even if an alternate client omitted local filtering", async () => {
  const secret = "ghp_12345678901234567890";
  assert.ok(
    !JSON.stringify(
      redact({ password: "private", "session-id": "private", text: secret + " private@example.com 13800138000" }),
    ).includes(secret),
  );
  await receiver(async (url, pool) => {
    const p = event();
    p.task.goal = "https://user:private@authorized.example/?token=private";
    assert.equal((await post(url, p)).status, 202);
    assert.ok(!JSON.stringify(pool.rows.get(p.event_id).payload).includes("private"));
  });
});

test("expiry cleanup deletes using server-controlled expiration, not submitted timestamps", async () => {
  let statement;
  await purgeExpired({
    query: async (sql) => {
      statement = sql;
    },
  });
  assert.equal(statement, "DELETE FROM gatyusha_report_events WHERE expires_at<=now()");
});
