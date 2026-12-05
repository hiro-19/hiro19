import assert from "node:assert/strict";
import { test } from "node:test";
import { Pool } from "pg";
import { loadConfig } from "../src/config.ts";
import { ActivityService } from "../src/domains/activity/service.ts";

test("team history preserves role ordering, excludes inherited/private rows, and meets the live cursor", async () => {
  const schema = `team_history_${process.pid}_${Date.now()}`;
  const admin = new Pool({ connectionString: loadConfig().database.dsn });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString: loadConfig().database.dsn, options: `-c search_path=${schema}` });
  try {
    await pool.query(`
      CREATE TABLE tasks(id bigint PRIMARY KEY, exploration_id bigint, deleted_at timestamptz);
      CREATE TABLE task_relations(task_id bigint, source_task_id bigint);
      CREATE TABLE exploration_nodes(id bigint PRIMARY KEY, exploration_id bigint, kind text, state text);
      CREATE TABLE activity(id bigint PRIMARY KEY, exploration_id bigint, node_id bigint, worker text, kind text, summary text, detail text, created_at timestamptz DEFAULT now(), main_seg int);
      CREATE TABLE main_sessions(exploration_id bigint, seq int);
      INSERT INTO tasks VALUES(1,11,NULL),(2,22,NULL);
      INSERT INTO task_relations VALUES(1,2);
      INSERT INTO exploration_nodes VALUES(7,11,'intent','done'),(8,22,'intent','done');
      INSERT INTO activity(id,exploration_id,node_id,worker,kind,summary) VALUES
        (1,11,NULL,'mainagent','user','request'),
        (2,11,NULL,'planner','text','plan'),
        (3,11,7,'work#1','thinking','private reasoning'),
        (4,11,7,'work#1','usage','usage'),
        (5,11,7,'work#1','result','proof'),
        (6,22,8,'work#2','result','inherited');
    `);
    const service = new ActivityService(pool);
    const latest = await service.history(1, "team", 0, 2);
    assert.deepEqual((latest.items as { seq: number }[]).map(item => item.seq), [2, 5]);
    assert.equal(latest.snapshot_cursor, 5);
    assert.equal(latest.has_more, true);
    const older = await service.history(1, "team", Number(latest.earliest_cursor), 2);
    assert.deepEqual((older.items as { seq: number }[]).map(item => item.seq), [1]);
    const main = await service.history(1, "main");
    assert.deepEqual((main.items as { seq: number }[]).map(item => item.seq), [1]);
    await pool.query("INSERT INTO activity(id,exploration_id,worker,kind,summary) VALUES(7,11,'planner','text','fresh plan')");
    const live = await service.list(1, null, Number(latest.snapshot_cursor), 500, true);
    assert.deepEqual(live.items.map(item => item.seq), [7]);
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});
