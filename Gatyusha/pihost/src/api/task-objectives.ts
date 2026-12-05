import type { IncomingMessage, ServerResponse } from "node:http";
import type { AppContext } from "./server.ts";
import { readObject } from "./json-body.ts";

const fail = (status: number, message: string) => Object.assign(new Error(message), { status });
const goalDTO = (r: Record<string, any>) => ({
  id: String(r.id),
  text: r.payload?.text ?? r.title,
  vulnclass: r.payload?.vulnclass ?? "",
  state: r.state,
  origin: r.origin,
  ts: r.created_at,
  ...(r.payload?.objective_type ? { objective_type: r.payload.objective_type } : {}),
  ...(r.payload?.resolution ? { resolution: r.payload.resolution } : {}),
});
const constraintDTO = (r: Record<string, any>) => ({
  id: String(r.id),
  text: r.text,
  kind: r.kind,
  origin: r.origin,
  source: {kind:r.source_kind??'legacy',reference:r.source_reference??'',quote:r.source_quote??''},
  ts: r.created_at,
});

/** Human edits are task-scoped and audited. Editing never resumes paused or terminal work. */
export async function routeTaskObjectives(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: AppContext,
  json: (res: ServerResponse, status: number, value: unknown) => void,
): Promise<boolean> {
  const match = /^\/api\/tasks\/([1-9]\d*)\/(goals|constraints)(?:\/([1-9]\d*))?$/.exec(url.pathname);
  if (!match) return false;
  const taskId = Number(match[1]),
    kind = match[2]!,
    id = match[3] ? Number(match[3]) : undefined,
    method = req.method;
  if (!Number.isSafeInteger(taskId) || (id !== undefined && !Number.isSafeInteger(id))) {
    json(res, 400, { error: "无效编号" });
    return true;
  }
  if (!(id === undefined ? ["GET", "POST"] : ["PATCH", "DELETE"]).includes(method ?? "")) {
    json(res, 405, { error: "不支持的操作" });
    return true;
  }
  let body: Record<string, any> = {};
  if (method === "POST" || method === "PATCH") {
    try {
      body = await readObject(req);
    } catch {
      json(res, 400, { error: "无效请求内容" });
      return true;
    }
    if (typeof body.text !== "string" || !body.text.trim() || body.text.length > 10000) {
      json(res, 400, { error: "text 须为1至10000字" });
      return true;
    }
    if (kind === "constraints" && !["allow", "deny"].includes(body.kind)) {
      json(res, 400, { error: "kind 必须为 allow 或 deny" });
      return true;
    }
    if (
      kind === "goals" &&
      body.vulnclass !== undefined &&
      (typeof body.vulnclass !== "string" || body.vulnclass.length > 200)
    ) {
      json(res, 400, { error: "无效漏洞类别" });
      return true;
    }
  }
  const db = await ctx.pool.connect();
  let changed = false;
  try {
    await db.query("BEGIN");
    const task = (
      await db.query("SELECT exploration_id,archived FROM tasks WHERE id=$1 AND deleted_at IS NULL FOR NO KEY UPDATE", [
        taskId,
      ])
    ).rows[0];
    if (!task) throw fail(404, "任务不存在");
    const goal = kind === "goals",
      table = goal ? "exploration_nodes" : "task_constraints",
      scope = goal ? " AND kind='goal'" : "";
    if (method === "GET") {
      const rows = (await db.query(`SELECT * FROM ${table} WHERE task_id=$1${scope} ORDER BY id`, [taskId])).rows;
      await db.query("COMMIT");
      json(res, 200, { [kind]: rows.map((row) => (goal ? goalDTO(row) : constraintDTO(row))) });
      return true;
    }
    if (task.archived) throw fail(409, "归档任务为只读");
    if (!task.exploration_id) throw fail(409, "任务探索图未初始化");
    const before =
      id === undefined
        ? null
        : (await db.query(`SELECT * FROM ${table} WHERE task_id=$1 AND id=$2${scope} FOR UPDATE`, [taskId, id]))
            .rows[0];
    if (id !== undefined && !before) throw fail(404, goal ? "目标不存在于本任务" : "约束不存在于本任务");
    let after: Record<string, any> | null = null;
    if (method === "DELETE") {
      if (goal) await db.query("DELETE FROM exploration_edges WHERE src_id=$1 OR dst_id=$1", [id]);
      await db.query(`DELETE FROM ${table} WHERE task_id=$1 AND id=$2${scope}`, [taskId, id]);
    } else {
      const text = body.text.trim();
      if (goal) {
        if (
          before &&
          text === (before.payload?.text ?? before.title) &&
          (body.vulnclass?.trim() ?? "") === (before.payload?.vulnclass ?? "")
        ) {
          await db.query("COMMIT");
          json(res, 200, goalDTO(before));
          return true;
        }
        const payload = { ...(before?.payload ?? {}), text, vulnclass: body.vulnclass?.trim() ?? "" };
        delete payload.resolution;
        if (method === "POST") {
          after = (
            await db.query(
              "INSERT INTO exploration_nodes(task_id,exploration_id,kind,title,payload,state,origin) VALUES($1,$2,'goal',$3,$4,'open','human') RETURNING *",
              [taskId, task.exploration_id, text, JSON.stringify(payload)],
            )
          ).rows[0];
        } else {
          // Old proof links refer to the old goal, not to the newly edited statement.
          await db.query("DELETE FROM exploration_edges WHERE dst_id=$1 AND rel IN('proves','resolves')", [id]);
          after = (
            await db.query(
              "UPDATE exploration_nodes SET title=$3,payload=$4,state='open',content_version=content_version+1,updated_at=now() WHERE task_id=$1 AND id=$2 RETURNING *",
              [taskId, id, text, JSON.stringify(payload)],
            )
          ).rows[0];
        }
        await db.query(
          "UPDATE explorations e SET status='open',updated_at=now() FROM tasks t WHERE t.id=$1 AND t.exploration_id=e.id AND t.status IN('created','running') AND NOT t.paused AND NOT t.queued AND e.status IN('achieved','exhausted')",
          [taskId],
        );
      } else if (method === "POST") {
        after = (
          await db.query(
            "INSERT INTO task_constraints(task_id,exploration_id,kind,text,origin,source_kind,source_reference,source_quote) VALUES($1,$2,$3,$4,'human','user','manual',$4) RETURNING *",
            [taskId, task.exploration_id, body.kind, text],
          )
        ).rows[0];
      } else
        after = (
          await db.query("UPDATE task_constraints SET text=$3,kind=$4,origin='human',source_kind='user',source_reference='manual',source_quote=$3,updated_at=now() WHERE task_id=$1 AND id=$2 RETURNING *", [
            taskId,
            id,
            text,
            body.kind,
          ])
        ).rows[0];
    }
    const dto = goal ? goalDTO : constraintDTO;
    await db.query(
      "INSERT INTO business_events(business_kind,business_id,event_type,payload) VALUES('task',$1,$2,$3)",
      [
        String(taskId),
        (goal ? "goal" : "constraint") +
          "_" +
          { POST: "created", PATCH: "updated", DELETE: "deleted" }[method as "POST" | "PATCH" | "DELETE"],
        JSON.stringify({ before: before ? dto(before) : null, after: after ? dto(after) : null }),
      ],
    );
    if (goal)
      await db.query(
        "INSERT INTO exploration_nodes(task_id,exploration_id,kind,title,payload,state,origin) VALUES($1,$2,'hint',$3,$4,'active','human')",
        [
          taskId,
          task.exploration_id,
          "用户更新任务目标",
          JSON.stringify({ text: "用户更新任务目标，请重新读取当前目标及其状态。", goal_id: after?.id ?? id }),
        ],
      );
    await db.query("COMMIT");
    changed = true;
    json(res, 200, after ? dto(after) : { ok: true });
  } catch (error) {
    await db.query("ROLLBACK");
    json(res, (error as { status?: number }).status ?? 500, { error: (error as Error).message });
  } finally {
    db.release();
  }
  if (changed) {
    if (kind === "goals") ctx.taskEngine?.notifyHints(taskId, ["用户更新了任务目标，请重新读取当前目标及其状态。"]);
    else ctx.taskEngine?.notify(taskId);
  }
  return true;
}
