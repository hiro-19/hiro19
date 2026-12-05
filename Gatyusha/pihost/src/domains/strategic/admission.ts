import type { DB } from "./settings.ts";
import { isSpecialist, strategicSettings } from "./settings.ts";
export function validationContract(value: unknown) {
  if (value === undefined) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("validation_contract 必须是对象");
  const v = value as Record<string, unknown>,
    out: Record<string, string> = {};
  for (const key of ["surface", "action", "invariant", "identity_context"]) {
    if (typeof v[key] !== "string" || !v[key].trim() || v[key].length > 500) throw Error("验证契约字段无效：" + key);
    out[key] = v[key].normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
  }
  return out;
}
/** Called with the owning task row locked, before any specialist write. */
export async function specialistAdmission(db: DB, taskId: number, role: string, token?: string, consume = false) {
  if (!isSpecialist(role)) return;
  const cfg = await strategicSettings(db);
  const row = (
    await db.query(
      `SELECT p.*,t.status,t.paused,t.queued,t.deadline_at,s.enabled,a.enabled agent_enabled FROM task_planning_roles p JOIN tasks t ON t.id=p.task_id JOIN task_strategy_state s ON s.task_id=t.id JOIN agents a ON a.key=p.role WHERE p.task_id=$1 AND p.role=$2 FOR UPDATE OF p`,
      [taskId, role],
    )
  ).rows[0];
  if (
    !cfg.enabled ||
    !row?.enabled ||
    !row.agent_enabled ||
    row.status !== "running" ||
    row.paused ||
    row.queued ||
    row.state !== "running" ||
    !token ||
    row.token !== token ||
    new Date(row.lease_until).getTime() <= Date.now()
  )
    throw Error("专项规划租约无效或任务已暂停结束");
  if (row.deadline_at && new Date(row.deadline_at).getTime() - Date.now() < 15000)
    throw Error("任务即将收尾，停止新增规划");
  if (
    (
      await db.query(
        "SELECT 1 FROM tasks WHERE id=$1 AND execution_mode<>'continuous' AND EXISTS(SELECT 1 FROM exploration_nodes WHERE task_id=$1 AND kind='goal') AND NOT EXISTS(SELECT 1 FROM exploration_nodes WHERE task_id=$1 AND kind='goal' AND state<>'met')",
        [taskId],
      )
    ).rowCount
  )
    throw Error("目标已达成，停止新增专项意图");
  if (!consume) return;
  const n = (
    await db.query(
      "SELECT count(*) FILTER(WHERE payload->>'planning_token'=$3)::int round_n,count(*) FILTER(WHERE state IN('open','running','paused'))::int pending FROM exploration_nodes WHERE task_id=$1 AND kind='intent' AND payload->>'authored_by'=$2",
      [taskId, role, token],
    )
  ).rows[0];
  if (n.round_n >= cfg.intents_per_round || n.pending >= cfg.pending_per_role)
    throw Error("已达到本轮派单或专项待办上限");
}
