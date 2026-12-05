import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Pool } from "pg";
import { loadConfig } from "../src/config.ts";
import { runMigrations } from "../src/db/migrate.ts";
import { AuthService } from "../src/auth/service.ts";
import { TeamMessages } from "../src/domains/studio/messages.ts";
import { routeRequest } from "../src/api/server.ts";

test("human goals/constraints round trip, remain task-scoped, audit edits and preserve paused/terminal tasks", async () => {
  const config = loadConfig();
  assert.match(new URL(config.database.dsn).pathname, /test/i);
  const schema = "objectives_" + process.pid + "_" + Date.now(),
    admin = new Pool({ connectionString: config.database.dsn });
  await admin.query("CREATE SCHEMA " + schema);
  const pool = new Pool({ connectionString: config.database.dsn, options: "-c search_path=" + schema }),
    dir = await mkdtemp(path.join(tmpdir(), "gatyusha-objectives-"));
  const notifications: number[] = [],
    handoffs: unknown[][] = [];
  const team = new TeamMessages(pool, (...args) => {
    handoffs.push(args);
  });
  const auth = new AuthService(pool, path.join(dir, "jwt.key"));
  const server = createServer(
    (req, res) =>
      void routeRequest(req, res, {
        pool,
        auth,
        config,
        taskEngine: {
          notify: (id: number) => notifications.push(id),
          notifyHints: (id: number) => notifications.push(id),
          team,
        },
      } as any),
  );
  try {
    await runMigrations(pool);
    const signed = await auth.init("fixture-objectives-password");
    assert.ok(signed.ok);
    if (!signed.ok) return;
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = "http://127.0.0.1:" + (server.address() as any).port;
    async function call(route: string, method = "GET", body?: unknown, token = true) {
      const res = await fetch(base + route, {
        method,
        headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + signed.token } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as any };
    }
    const makeTask = async (name: string) => {
      const eid = (await pool.query("INSERT INTO explorations(goal) VALUES('fixture goal') RETURNING id")).rows[0].id;
      return Number(
        (
          await pool.query(
            "INSERT INTO tasks(name,goal,exploration_id,status,paused) VALUES($1,'fixture goal',$2,'paused',true) RETURNING id",
            [name, eid],
          )
        ).rows[0].id,
      );
    };
    const id = await makeTask("editable task"),
      other = await makeTask("other task"),
      root = "/api/tasks/" + id;
    assert.equal((await call(root + "/goals", "GET", undefined, false)).status, 401);
    const con = await call(root + "/constraints", "POST", { text: "only authorized.example", kind: "allow" });
    assert.equal(con.status, 200);
    assert.equal(con.body.kind, "allow");
    assert.equal(typeof con.body.id, "string");
    const edited = await call(root + "/constraints/" + con.body.id, "PATCH", { text: "deny writes", kind: "deny" });
    assert.equal(edited.status, 200);
    assert.equal(edited.body.text, "deny writes");
    assert.equal(edited.body.kind, "deny");
    assert.deepEqual(
      (await call(root + "/constraints")).body.constraints.map((c: any) => [c.text, c.kind]),
      [["deny writes", "deny"]],
    );
    assert.equal(
      (
        await call("/api/tasks/" + other + "/constraints/" + con.body.id, "PATCH", {
          text: "wrong task",
          kind: "allow",
        })
      ).status,
      404,
    );
    assert.equal((await call(root + "/constraints", "POST", { text: "bad", kind: "typo" })).status, 400);
    const made = await call(root + "/goals", "POST", { text: "initial objective", vulnclass: "authz" });
    assert.equal(made.status, 200);
    const gid = made.body.id;
    assert.equal(made.body.text, "initial objective");
    assert.equal(made.body.vulnclass, "authz");
    assert.equal(made.body.state, "open");
    await pool.query(
      'UPDATE exploration_nodes SET state=\'met\',payload=payload||\'{"resolution":{"outcome":"blocked"}}\'::jsonb WHERE id=$1',
      [gid],
    );
    const eid = (await pool.query("SELECT exploration_id FROM tasks WHERE id=$1", [id])).rows[0].exploration_id;
    const fact = (
      await pool.query(
        "INSERT INTO exploration_nodes(task_id,exploration_id,kind,title,payload,state) VALUES($1,$2,'fact','evidence','{}','confirmed') RETURNING id",
        [id, eid],
      )
    ).rows[0].id;
    await pool.query("INSERT INTO exploration_edges(exploration_id,src_id,dst_id,rel) VALUES($1,$2,$3,'proves')", [
      eid,
      fact,
      gid,
    ]);
    const unchanged = await call(root + "/goals/" + gid, "PATCH", { text: "initial objective", vulnclass: "authz" });
    assert.equal(unchanged.body.state, "met");
    assert.equal(
      (await pool.query("SELECT 1 FROM exploration_edges WHERE dst_id=$1 AND rel='proves'", [gid])).rowCount,
      1,
    );
    const goal = await call(root + "/goals/" + gid, "PATCH", { text: "revised objective", vulnclass: "logic" });
    assert.equal(goal.status, 200);
    assert.equal(goal.body.text, "revised objective");
    assert.equal(goal.body.state, "open");
    assert.equal(goal.body.resolution, undefined);
    assert.equal(
      (await pool.query("SELECT 1 FROM exploration_edges WHERE dst_id=$1 AND rel='proves'", [gid])).rowCount,
      0,
    );
    assert.equal((await call(root + "/goals")).body.goals[0].vulnclass, "logic");
    assert.equal((await call("/api/tasks/" + other + "/goals/" + gid, "DELETE")).status, 404);
    assert.equal((await call(root + "/goals/" + gid, "PATCH", { text: "  " })).status, 400);
    assert.equal((await pool.query("SELECT status FROM tasks WHERE id=$1", [id])).rows[0].status, "paused");
    await pool.query("UPDATE tasks SET status='done',paused=false WHERE id=$1", [id]);
    assert.equal((await call(root + "/goals/" + gid, "PATCH", { text: "later clarification" })).status, 200);
    assert.equal((await pool.query("SELECT status FROM tasks WHERE id=$1", [id])).rows[0].status, "done");
    assert.equal((await call(root + "/goals/" + gid, "DELETE")).status, 200);
    assert.equal((await call(root + "/constraints/" + con.body.id, "DELETE")).status, 200);
    assert.equal((await call(root + "/constraints")).body.constraints.length, 0);
    assert.equal((await call(root + "/goals")).body.goals.length, 0);
    assert.ok(
      Number(
        (
          await pool.query(
            "SELECT count(*) FROM business_events WHERE business_id=$1 AND event_type IN ('goal_updated','constraint_updated')",
            [String(id)],
          )
        ).rows[0].count,
      ) >= 3,
    );
    assert.ok(notifications.length >= 6);
    await pool.query("UPDATE tasks SET archived=true WHERE id=$1", [id]);
    assert.equal((await call(root + "/goals", "POST", { text: "archived change" })).status, 409);
    await pool.query("UPDATE tasks SET archived=false WHERE id=$1", [id]);
    const sent = await call(root + "/team-messages", "POST", { recipient: "planner", message: "human clarification" });
    assert.equal(sent.status, 202);
    assert.equal(sent.body.delivery, "recorded");
    assert.equal(sent.body.queued, true);
    const saved = (await pool.query("SELECT sender,recipient,body FROM team_messages WHERE id=$1", [sent.body.id]))
      .rows[0];
    assert.deepEqual(saved, { sender: "user", recipient: "planner", body: "human clarification" });
    assert.equal(handoffs.length, 1);
    assert.equal(
      (await call(root + "/team-messages", "POST", { recipient: "worker", message: "missing intent" })).status,
      400,
    );
    assert.equal(
      (await call(root + "/team-messages", "POST", { recipient: "reporter", message: "not silently routed" })).status,
      400,
    );
    assert.equal(
      (await call(root + "/team-messages", "POST", { recipient: "worker", intent_id: 999999, message: "wrong intent" }))
        .status,
      400,
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await pool.end();
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
    await rm(dir, { recursive: true, force: true });
  }
});
