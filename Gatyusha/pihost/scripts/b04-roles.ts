/**
 * B04 补全冒烟：会话恢复 / 取消 / 四角色目录隔离。
 * 运行：cd pihost && GATYUSHA_CONFIG=/var/lib/gatyusha/config.json node --import tsx scripts/b04-roles.ts
 */
import { readdir } from "node:fs/promises";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { createPool } from "../src/db/pool.ts";
import { createHostedSession } from "../src/pi/session-host.ts";

const config = loadConfig();
const pool = createPool(config.database.dsn);
const results: string[] = [];
const check = (name: string, ok: boolean, detail = "") => {
  results.push(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
};

// ── 1. 四角色（chat/mainagent/planner/worker）目录隔离 + 各自落账本 ──
const roles = [
  { kind: "chat", prompt: "你是顶层对话助手。" },
  { kind: "mainagent", prompt: "你是任务主 Agent，负责与用户沟通任务进展。" },
  { kind: "planner", prompt: "你是规划器，只输出下一步意图建议。" },
  { kind: "worker", prompt: "你是执行器，只验证单个子目标。" },
];
const dirs = new Set<string>();
for (const r of roles) {
  const h = await createHostedSession(pool, config, {
    kind: r.kind,
    businessId: "role-isolation",
    systemPrompt: r.prompt,
  });
  dirs.add(h.sessionDir);
  check(`role ${r.kind} session dir`, h.sessionDir.includes(`${r.kind}-role-isolation`));
  await h.dispose();
}
check("4 roles -> 4 distinct dirs", dirs.size === 4, [...dirs].map((d) => path.basename(d)).join(", "));

// ── 2. 恢复：同 (kind,businessId) 再创建 = 续接同一会话目录，模型记得上文 ──
{
  const h1 = await createHostedSession(pool, config, {
    kind: "chat",
    businessId: "resume-test",
    systemPrompt: "你是恢复测试助手，回答务必简短。",
  });
  await h1.session.prompt("我的暗号是紫色河马456，记住它，稍后我会问你。");
  await h1.dispose();
  const before = await readdir(h1.sessionDir);
  const h2 = await createHostedSession(pool, config, {
    kind: "chat",
    businessId: "resume-test",
    systemPrompt: "你是恢复测试助手，回答务必简短。",
  });
  // SessionManager.create(dir, dir) 在同一目录=续接最新会话文件（与旧 Gatyusha session-factory 的
  // findLatestSessionFile+SessionManager.open 语义一致，由 SessionManager 目录扫描实现）
  await h2.session.prompt("我的暗号是什么？只回答暗号本身。");
  await h2.dispose();
  const ledger = await pool.query(
    `SELECT payload->'messages' AS msgs FROM business_events
     WHERE business_kind='chat' AND business_id='resume-test' AND event_type='agent_end'
     ORDER BY seq DESC LIMIT 1`
  );
  const msgs = (ledger.rows[0] as { msgs?: unknown[] })?.msgs ?? [];
  const last = JSON.stringify(msgs);
  const remembered = last.includes("紫色河马456");
  check("resume keeps prior context", remembered, `agent_end messages ${msgs.length} 条${remembered ? "，含暗号" : "，未含暗号"}`);
  check("session dir reused", h2.sessionDir === h1.sessionDir, `${before.length} files before`);
}

// ── 3. 取消：流式过程中 abort，事件账本仍完整收尾 ──
{
  const h = await createHostedSession(pool, config, {
    kind: "chat",
    businessId: "cancel-test",
    systemPrompt: "你是取消测试助手。请写一段 500 字左右的长回答。",
  });
  let promptError: unknown = null;
  const p = h.session.prompt("介绍一下网络安全的基本面。").catch((e: unknown) => {
    promptError = e;
  });
  await new Promise((r) => setTimeout(r, 2500));
  await h.dispose(); // dispose 内部 abort
  await Promise.race([p, new Promise((r) => setTimeout(r, 10_000))]);
  const cnt = await pool.query(
    "SELECT count(*) AS n FROM business_events WHERE business_kind='chat' AND business_id='cancel-test'"
  );
  const n = Number((cnt.rows[0] as { n: string }).n);
  check("cancel: ledger still captured events", n > 0, `${n} events; promptError=${String(promptError).slice(0, 60)}`);
}

console.log(results.join("\n"));
const failed = results.filter((r) => r.startsWith("FAIL")).length;
console.log(failed === 0 ? "[b04-roles] ALL PASS" : `[b04-roles] ${failed} FAILED`);
await pool.end();
process.exit(failed === 0 ? 0 : 1);
