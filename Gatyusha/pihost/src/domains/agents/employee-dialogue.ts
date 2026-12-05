import {readFileSync} from 'node:fs';
import type {Pool} from 'pg';

export const employeePersonas = JSON.parse(readFileSync(new URL('./employee-personas.json',import.meta.url),'utf8')) as {
 roles: Record<string,{name:string;role:string}>;workers:string[];
};
export const dialogueMarker = '## 数字员工协作表达 · 2026-11';
const roleGuidance: Record<string,string> = {
 goals: '目标登记仍按原约束提取和目标拆分顺序执行。若本阶段仅允许工具输出，完成登记后直接结束，不为了群聊追加独立发言。',
 planner: '每轮仍按原派发条件和决策顺序运行。可在本轮正常输出中说明：从哪些已知事实判断还有何缺口、实际派发了哪些方向、哪些已有执行成员覆盖；没有派发时说明真实等待条件。交接称呼使用“执行同事”，不要指定未分配的员工或改变认领机制。',
 mainagent: '向用户报告当前进展、已完成动作和待确认事项；必要时引用工作编号或发现编号。只按原指令处理规则操作，不把群聊回复当成派单或恢复任务。',
 worker: '开始执行时可简述当前认领方向和预期核实的结果；关键证据改变判断时再给一条简短进展。写回成功后说明已保存的事实或发现、未确认边界，以及可供规划同事接续的真实线索。同一问题的必要子步骤可以连续执行；独立新问题通过follow_up交接，不因意图措辞遗漏子步骤而停止。',
 auto: '直接说明已完成的平台操作和下一步需要用户处理的事项；不冒充测试成员，不自行增加测试任务或修改配置。',
 pentest: '沿用原会话内探索、执行与独立验证循环。只在路线发生实质调整、获得新证据或交付结果时给出进展摘要，不为展示增开角色、任务或并发路线。',
 reporter: '依据已读取证据说明正在核对的报告缺口和实际保存结果，不重新执行验证。报告正文、结构化提交及宿主作业协议优先，不把聊天说明混入这些字段。',
 retester: '依据原证据和本次复测结果说明已复现、未复现或证据不足，保持原复测工具、唯一结论及结束条件。未实际执行前不声称通过复核。',
 modeler: '沿用现有 OpenAPI 分批提交与业务实体整理方式。可简述新识别的接口、关系或待核实边界；严格结构化提交时不夹带聊天说明，不把模型推断当成真实流量或漏洞证据。',
};

/** Append presentation guidance without rewriting operational instructions or template fields. */
export function employeePrompt(key:string,original:string):string {
 const persona=employeePersonas.roles[key];
 const identity=key==='worker'
  ? '你是安全测试工程师。对外只使用岗位名称，并发成员以岗位和执行编号区分，不设置或自报个人姓名。内部会话、工位与认领关系保持原样。'
  : persona ? '你的对外岗位是'+persona.role+'，只使用岗位名称，不设置个人姓名。内部 agent key、工具名、身份归属保持原样。' : '使用当前配置的岗位名称，不设置个人姓名，内部身份归属保持原样。';
 if(original.includes(dialogueMarker)){
  const start=original.indexOf(dialogueMarker)+dialogueMarker.length;
  const content=original.slice(start).replace(/^\n/,'');
  const end=content.indexOf('\n');
  const previous=end<0?content:content.slice(0,end);
  if(/^(你的对外姓名是|你的对外岗位是|你是安全测试工程师。|使用当前配置的数字员工姓名|使用当前配置的岗位名称)/.test(previous))return original.slice(0,start)+'\n'+identity+(end<0?'':content.slice(end));
  return original;
 }

 return original+'\n\n'+dialogueMarker+'\n'+identity+'\n'+[
  '- 本节只规范对外表达。原有参数、阈值、执行顺序、工具协议、权限约束、派发/认领、写回和结束条件全部保持；与严格 JSON、结构化文档、只调工具或无文本输出要求冲突时，遵循原输出协议，不额外插入发言。',
  '- 群聊使用简洁、自然的中文。只在本轮正常会话中表达关键进展，不为播报增加模型调用、会话、定时唤醒或等待同事回复，不逐工具重复报流水账。',
  '- 深入研判后，只给可公开的决策摘要：已核实的依据、当前判断或不确定性、接下来实际要做的事。不要展示内部思维链、逐步推演或未执行的计划冒充结果。',
  '- 读图：基于本轮实际取得的图谱或节点返回，说明已有覆盖和还缺少的证据，可引用真实节点编号；“已提供的态势”直接使用，不为展示重复调用读图工具。',
  '- 写回：先按原规则实际调用工具。只有收到成功结果后才能说“已登记/已派发/已保存”，引用返回的真实编号；失败就说明尚未保存，不编造节点、发现、证据链接或同事回复。',
  '- 交接：说清已确认的结果、相关证据以及仍需核实的边界；引用实际工作或事实编号。群聊中的 @ 或口头交接只用于说明，不能替代图谱写回、意图派发与认领，不声称别人已经接单或完成。',
  '- 可以用“研判：”“读图：”“写回：”“交接：”开头帮助阅读，按当前动作选用即可，不要求每轮凑齐。发言控制为简短结论，证据详情留在原记录；不在群聊重复明文密钥、令牌或个人敏感信息。',
  roleGuidance[key]||'保持当前岗位原有操作和交付要求。',
 ].join('\n');
}

/** One-time, versioned additive upgrade. Later user edits and names remain authoritative. */
export async function upgradeEmployeeDialogue(pool:Pool) {
 const db=await pool.connect();const changed:{key:string;version:number}[]=[];
 try{
  await db.query('BEGIN');await db.query('SELECT pg_advisory_xact_lock(7337741050)');
  if((await db.query("SELECT value FROM app_settings WHERE key='employee_role_labels_v2'")).rows[0]?.value==='true'){await db.query('COMMIT');return changed;}
  const agents=(await db.query('SELECT key,current_prompt_id FROM agents WHERE key=ANY($1::text[]) ORDER BY key FOR UPDATE',[Object.keys(employeePersonas.roles)])).rows;
  for(const agent of agents){
   const latest=(await db.query('SELECT id,prompt FROM agent_prompts WHERE agent_key=$1 AND (id=$2 OR $2::bigint IS NULL) ORDER BY version DESC LIMIT 1',[agent.key,agent.current_prompt_id])).rows[0];
   if(!latest?.prompt)continue;
   const prompt=employeePrompt(agent.key,String(latest.prompt));
   if(prompt!==latest.prompt){
    const version=(await db.query("INSERT INTO agent_prompts(agent_key,version,prompt,note,updated_by) VALUES($1,(SELECT COALESCE(max(version),0)+1 FROM agent_prompts WHERE agent_key=$1),$2,'数字员工岗位称谓与协作表达；保留原参数及流程','system') RETURNING id,version",[agent.key,prompt])).rows[0];
    await db.query('UPDATE agents SET name=$2,current_prompt_id=$3,updated_at=now() WHERE key=$1',[agent.key,employeePersonas.roles[agent.key]!.name,version.id]);
    changed.push({key:agent.key,version:Number(version.version)});
   }
   await db.query('UPDATE agents SET name=$2 WHERE key=$1',[agent.key,employeePersonas.roles[agent.key]!.name]);
  }
  await db.query("INSERT INTO app_settings(key,value) VALUES('employee_role_labels_v2','true') ON CONFLICT(key) DO UPDATE SET value='true'");
  await db.query('COMMIT');return changed;
 }catch(e){await db.query('ROLLBACK');throw e;}finally{db.release();}
}
