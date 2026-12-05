import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Pool } from "pg";

/**
 * 极简迁移执行器：按文件名顺序应用 migrations/*.sql，以 schema_migrations
 * 表去重。B03 数据字典定型后如需回滚脚本/版本表再演进，阶段 A 先保持
 * 启动时按版本幂等应用数据库 schema。
 */
export async function runMigrations(pool: Pool): Promise<string[]> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  // 咨询锁：服务启动与测试进程可能并发执行迁移
  const lock = await pool.connect();
  try {
    await lock.query("SELECT pg_advisory_lock(hashtext('pihost_migrations'))");
    const dir = path.resolve(import.meta.dirname, "../../migrations");
    const files = readdirSync(dir)
      .filter((f) => f.endsWith(".sql"))
      .sort();
    const applied: string[] = [];
    for (const file of files) {
      const done = await pool.query("SELECT 1 FROM schema_migrations WHERE name = $1", [file]);
      if (done.rowCount && done.rowCount > 0) continue;
      const sql = readFileSync(path.join(dir, file), "utf8");
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
        await client.query("COMMIT");
        applied.push(file);
      } catch (err) {
        await client.query("ROLLBACK");
        // 并发进程先插入了同名记录 → 视为已应用
        if ((err as {code?:string;constraint?:string}).code==='23505' &&
            (err as {constraint?:string}).constraint==='schema_migrations_pkey') continue;
        throw new Error(`[migrate] ${file} 失败: ${err}`);
      } finally {
        client.release();
      }
    }
    return applied;
  } finally {
    await lock.query("SELECT pg_advisory_unlock(hashtext('pihost_migrations'))");
    lock.release();
  }
}
