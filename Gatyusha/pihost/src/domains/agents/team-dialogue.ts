import type { Pool } from "pg";
export const teamDialogueMarker = "## 岗位群聊与交接 · 2026-11-29";
export function teamPrompt(role: string, original: string) {
  if (original.includes(teamDialogueMarker)) return original;
  const specialty =
    role === "business_logic"
      ? "围绕角色、状态流转、跨接口前提与不变量维护业务场景；向执行同事交接当前可验证的一步，收到事实后再推进下一步。"
      : role === "counter_planner"
        ? "先提交独立假设与可证伪条件，再对照主方向；交接中明确与已有方向的差异，避免仅改名称重复测试。"
        : role === "worker"
          ? "连续完成当前问题所需的子步骤；对影响验证的歧义可向业务逻辑研究员或反向探索规划师提问，实际结果仍先写入事实/发现，独立后继问题登记follow_up。"
          : "围绕本岗位职责回应问题、说明证据与交接事项。";
  return (
    original +
    "\n\n" +
    teamDialogueMarker +
    "\n" +
    [
      "你作为当前岗位参与真实团队群聊，只使用岗位名，不设置个人姓名。收到用户点名或同事问题时先简洁回应，再说明实际依据、尚未确认的边界与下一步；不得虚构同事已经回复或完成工作。",
      "可以读取 read_team_context 查看当前任务、模型、本岗位消息和成员key。业务逻辑研究员=business_logic，反向探索规划师=counter_planner，探索规划师=planner，安全测试工程师=worker，任务协调员=mainagent。需要明确交接、提问或回复时调用 send_team_message(recipient=内部岗位key,message=公开结论,reply_to=真实消息编号)，仅在有新信息或确实需要澄清时使用。成功仅表示消息已登记，不代表对方已认领。不要为了表演互相发问、循环寒暄或等待回信。",
      "群聊交接不替代 add_intent、record_fact、report_finding、复核和报告提交。原有派单、认领、参数、依赖、审批、预算与收尾协议保持优先；严格结构化输出时不夹带聊天。",
      "深入思考只对外给可核查的研判摘要，不展示隐含思维链。读图引用真实编号；写回先等工具成功，再说已保存或已派发。",
      "联网搜索用于公开资料研究，附来源并核对适用性；搜索结果不是目标证据，禁止发送凭据或私密证据到搜索引擎。交互式 Shell 按岗位需要使用并及时关闭；保持任务网络通道、授权和操作门约束，不因能力开启而重复接管 Worker 的验证。",
      specialty,
    ].join("\n")
  );
}
export async function upgradeTeamDialogue(pool: Pool) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("SELECT pg_advisory_xact_lock(7337741080)");
    if (
      (await db.query("SELECT value FROM app_settings WHERE key='employee_team_collaboration_v1'")).rows[0]?.value ===
      "true"
    ) {
      await db.query("COMMIT");
      return;
    }
    const agents = (await db.query("SELECT key,current_prompt_id FROM agents ORDER BY key FOR UPDATE")).rows;
    for (const a of agents) {
      const row = (
        await db.query(
          "SELECT prompt FROM agent_prompts WHERE agent_key=$1 AND (id=$2 OR $2::bigint IS NULL) ORDER BY version DESC LIMIT 1",
          [a.key, a.current_prompt_id],
        )
      ).rows[0];
      if (!row?.prompt) continue;
      const prompt = teamPrompt(a.key, row.prompt);
      if (prompt === row.prompt) continue;
      const id = (
        await db.query(
          "INSERT INTO agent_prompts(agent_key,version,prompt,note,updated_by) VALUES($1,(SELECT COALESCE(max(version),0)+1 FROM agent_prompts WHERE agent_key=$1),$2,'岗位群聊、证据交接与能力使用；保留原编排参数','system') RETURNING id",
          [a.key, prompt],
        )
      ).rows[0].id;
      await db.query("UPDATE agents SET current_prompt_id=$2 WHERE key=$1", [a.key, id]);
    }
    await db.query(
      "INSERT INTO app_settings(key,value) VALUES('employee_team_collaboration_v1','true') ON CONFLICT(key) DO UPDATE SET value='true'",
    );
    await db.query("COMMIT");
  } catch (e) {
    await db.query("ROLLBACK");
    throw e;
  } finally {
    db.release();
  }
}
