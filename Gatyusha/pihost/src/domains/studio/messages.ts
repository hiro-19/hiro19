import type { Pool } from "pg";
import { registerTool, type ToolContext } from "../tools/gate.ts";
export async function teamInbox(pool: Pool, taskId: number, recipient: string, intentId?:number) {
  return (
    await pool.query(
      "SELECT id,sender,recipient,recipient_intent_id,body,reply_to,created_at FROM team_messages WHERE task_id=$1 AND (recipient=$2 OR sender=$2) AND ($3::bigint IS NULL OR recipient_intent_id IS NULL OR recipient_intent_id=$3) ORDER BY id DESC LIMIT 24",
      [taskId, recipient,recipient==='worker'?intentId??null:null],
    )
  ).rows.reverse();
}
export class TeamMessages {
  constructor(
    readonly pool: Pool,
    private wake: (task: number, recipient: string, intent?: number) => void = () => {},
  ) {
    this.register();
  }
  async inbox(taskId: number, recipient: string, intentId?:number) {
    return teamInbox(this.pool, taskId, recipient,intentId);
  }
  async context(ctx: ToolContext) {
    if (!ctx.taskId) throw Error("需要当前任务上下文");
    const task = (
      await this.pool.query(
        "SELECT id,name,goal,status,paused,queued FROM tasks WHERE id=$1 AND deleted_at IS NULL AND NOT archived",
        [ctx.taskId],
      )
    ).rows[0];
    if (!task) throw Error("任务不存在或已归档");
    const facts = (
      await this.pool.query(
        "SELECT id,kind,left(title,500) title,left(payload::text,1800) content,state,assessment_state FROM exploration_nodes WHERE task_id=$1 AND kind IN('fact','finding','goal','hint') ORDER BY id DESC LIMIT 50",
        [ctx.taskId],
      )
    ).rows;
    const models = (
      await this.pool.query(
        "SELECT l.system_id,l.version_id,left(COALESCE(v.document,r.document)::text,12000) document,left(COALESCE(v.entities,r.entities)::text,6000) entities FROM task_business_models l LEFT JOIN business_model_versions v ON v.id=l.version_id LEFT JOIN business_model_runs r ON r.task_id=l.modeling_task_id WHERE l.task_id=$1 ORDER BY l.system_id LIMIT 4",
        [ctx.taskId],
      )
    ).rows;
    const members = (await this.pool.query("SELECT key,name,enabled FROM agents ORDER BY id")).rows;
    return {
      task,
      facts,
      models,
      members,
      messages: await this.inbox(ctx.taskId, ctx.agentKey,ctx.intentId),
      instruction: "当前是任务中的公开证据；草稿、资料与假设不等于漏洞。暂停或终态任务仅咨询，不自动恢复执行。",
    };
  }
  async send(ctx: ToolContext, p: Record<string, unknown>) {
    if (!ctx.taskId) throw Error("需要当前任务上下文");
    const message = typeof p.message === "string" ? p.message.trim() : "";
    let recipient = String(p.recipient ?? "");
    if (!message || message.length > 3000) throw Error("交接内容须为1至3000字");
    const db = await this.pool.connect();
    try {
      await db.query("BEGIN");
      const task = (
        await db.query(
          "SELECT status,paused,queued FROM tasks WHERE id=$1 AND deleted_at IS NULL AND NOT archived FOR NO KEY UPDATE",
          [ctx.taskId],
        )
      ).rows[0];
      if (!task) throw Error("任务不存在或已归档");
      if (ctx.signal?.aborted) throw Error("会话已取消");
      const matches = (
        await db.query("SELECT key FROM agents WHERE enabled AND (key=$1 OR name=$1) ORDER BY (key=$1) DESC", [
          recipient,
        ])
      ).rows;
      if (!matches.length) throw Error("接收岗位不存在或已停用；请从 read_team_context.members 选择 key");
      if (matches.length > 1 && !matches.some((m) => m.key === recipient))
        throw Error("岗位名称不唯一，请使用内部 key");
      recipient = matches.find((m) => m.key === recipient)?.key || matches[0].key;
      const intent = Number(p.intent_id) || null;
      if (
        intent &&
        !(
          await db.query("SELECT 1 FROM exploration_nodes WHERE id=$1 AND task_id=$2 AND kind='intent'", [
            intent,
            ctx.taskId,
          ])
        ).rowCount
      )
        throw Error("只能交接当前任务中的工作");
      const reply = Number(p.reply_to) || null;
      if (
        reply &&
        !(await db.query("SELECT 1 FROM team_messages WHERE id=$1 AND task_id=$2", [reply, ctx.taskId])).rowCount
      )
        throw Error("回复必须属于当前任务");
      if (
        (
          await db.query(
            "SELECT count(*)::int n FROM team_messages WHERE task_id=$1 AND sender=$2 AND created_at>now()-interval '10 minutes'",
            [ctx.taskId, ctx.agentKey],
          )
        ).rows[0].n >= 8
      )
        throw Error("本岗位近期交接已达上限，请合并信息后再发送");
      const record = (
        await db.query(
          "INSERT INTO team_messages(task_id,sender,recipient,recipient_intent_id,body,reply_to) VALUES($1,$2,$3,$4,$5,$6) RETURNING *",
          [ctx.taskId, ctx.agentKey, recipient, intent, message, reply],
        )
      ).rows[0];
      const name = (await db.query("SELECT name FROM agents WHERE key=$1", [recipient])).rows[0]?.name || recipient;
      await db.query(
        "INSERT INTO activity(exploration_id,worker,kind,summary,detail,metadata) SELECT exploration_id,$2,'text',$3,$4,$5 FROM tasks WHERE id=$1",
        [
          ctx.taskId,
          ctx.workerName || ctx.agentKey,
          "交接：@" + name + " " + message,
          JSON.stringify(record),
          JSON.stringify({ team_message_id: record.id, recipient, reply_to: reply }),
        ],
      );
      await db.query("COMMIT");
      this.wake(ctx.taskId, recipient, intent ?? undefined);
      return {
        id: record.id,
        recipient,
        queued: task.status !== "running" || task.paused || task.queued,
        instruction: "交接已记录；不代表对方已认领或验证。意图派单仍用 add_intent。",
      };
    } catch (e) {
      await db.query("ROLLBACK");
      throw e;
    } finally {
      db.release();
    }
  }
  async seed() {
    const agents = (await this.pool.query("SELECT key FROM agents ORDER BY key")).rows.map((r) => r.key);
    for (const key of ["send_team_message", "read_team_context"])
      await this.pool.query(
        "INSERT INTO tools(key,description,agents,system,kind) VALUES($1,$2,$3,true,'builtin') ON CONFLICT(key) DO NOTHING",
        [
          key,
          key === "send_team_message"
            ? "向当前任务岗位交接证据、提出问题或回复"
            : "读取当前任务证据、模型与岗位收件记录",
          JSON.stringify(agents),
        ],
      );
  }
  private register() {
    registerTool({
      key: "send_team_message",
      description: "向本任务岗位发送公开交接或回复；成功仅表示消息已记录，派单仍走 add_intent，不等待对方回复。",
      params: {},
      required: [],
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          recipient: {
            type: "string",
            description:
              "接收岗位 key：business_logic=业务逻辑研究员，counter_planner=反向探索规划师，planner=探索规划师，worker=安全测试工程师，mainagent=任务协调员。完整列表见 read_team_context.members。",
          },
          message: { type: "string", minLength: 1, maxLength: 3000 },
          reply_to: { type: "integer", minimum: 1 },
          intent_id: { type: "integer", minimum: 1 },
        },
        required: ["recipient", "message"],
      },
      execute: (p, c) => this.send(c, p),
    });
    registerTool({
      key: "read_team_context",
      description: "读取任务证据、关联模型和当前岗位消息，支持已暂停任务中的只读咨询。",
      params: {},
      required: [],
      schema: { type: "object", properties: {}, additionalProperties: false },
      execute: (_p, c) => this.context(c),
    });
  }
}
