import {capabilityCompletionReady} from './completion-wait.ts';
import {saveTaskReport} from './report.ts';
import type {Pool} from 'pg';
import {EfficiencySupervisor} from './efficiency.ts';
import {pendingFollowUps,unfinishedIntents,type CompletionDisposition} from './completion-review.ts';

export function continuousGuidance(task:{execution_mode?:string;deadline_at?:Date|string|null}):string{
 if(task.execution_mode!=='continuous')return '';
 return `\n【持续挖掘执行规则】不设漏洞数量门槛。prove_goal 仅完成单个阶段，goal_met 不结束此任务。持续检查有依据的未覆盖方向，结合指纹及 PoC 适用条件并记录真实阴性、阻塞和未验证线索；同根因合并，没有新证据不重复测试。空闲时复查覆盖缺口，确无可执行方向后，引用本任务实际事实/发现，使用 finish_discovery 提交覆盖审查及结束理由。不得只因已有发现或已完成最初目标结束。${task.deadline_at?'绝对截止时间：'+new Date(task.deadline_at).toISOString()+'；当前时间：'+new Date().toISOString()+'。':''}截止后停止新增测试，只保存已有证据和总结。\n`;
}
export async function requestDiscoveryFinish(pool:Pool,taskId:number,reason:string,evidenceIds:number[],coverage:unknown,dispositions:CompletionDisposition[]=[]):Promise<void>{
 const c=await pool.connect();
 try{await c.query('BEGIN');
  const task=(await c.query("SELECT execution_mode FROM tasks WHERE id=$1 AND status='running' AND NOT paused AND NOT queued AND (deadline_at IS NULL OR deadline_at>now()) AND deleted_at IS NULL FOR UPDATE",[taskId])).rows[0];
  if(task?.execution_mode!=='continuous')throw new Error('仅持续挖掘任务可申请覆盖收尾');
  if(reason.trim().length<20||!Array.isArray(coverage)||!coverage.length||coverage.length>50||coverage.some(v=>!v||typeof v!=='object'||typeof v.area!=='string'||!v.area.trim()||!['tested','blocked','not_applicable'].includes(v.outcome)||typeof v.reason!=='string'||!v.reason.trim()))throw new Error('请说明没有可执行方向的原因，并逐项提交覆盖范围、结果和依据');
  const ids=[...new Set(evidenceIds)];if(!ids.length||ids.length>100||ids.some(id=>!Number.isSafeInteger(id)||id<=0))throw new Error('需引用本任务真实事实或发现');
  const evidence=await c.query("SELECT id FROM exploration_nodes WHERE task_id=$1 AND id=ANY($2::bigint[]) AND kind IN('fact','finding') AND state<>'origin'",[taskId,ids]);
  if(evidence.rowCount!==ids.length)throw new Error('依据必须是本任务已有的事实或发现');
  if((await c.query("SELECT 1 FROM exploration_nodes WHERE task_id=$1 AND kind='intent' AND state IN('open','running','paused') LIMIT 1",[taskId])).rowCount)throw new Error('仍有待执行或运行中的方向，请先完成覆盖审查');
  if((await pendingFollowUps(c,taskId)).length)throw new Error('仍有未接手或未解决的待跟进问题，不能完成覆盖审查');
  const unfinished=await unfinishedIntents(c,taskId),pending=new Map(unfinished.map(n=>[Number(n.id),n]));
  if(!Array.isArray(dispositions)||dispositions.length!==pending.size||new Set(dispositions.map(d=>d.intent_id)).size!==dispositions.length||dispositions.some(d=>!pending.has(d.intent_id)||d.action!=='abandon'||typeof d.reason!=='string'||d.reason.trim().length<5||d.reason.length>1000))throw new Error('未完成意图必须逐项决定续作，或在dispositions中明确放弃理由');
  for(const d of dispositions){const n=pending.get(d.intent_id)!;await c.query("UPDATE exploration_nodes SET payload=jsonb_set(payload,'{completion_disposition}',$2::jsonb),content_version=content_version+1,updated_at=now() WHERE id=$1",[d.intent_id,JSON.stringify({action:'abandon',reason:d.reason.trim(),state:n.state,attempts:Number(n.attempts),content_version:Number(n.content_version)+1})]);}
  const revision=(await new EfficiencySupervisor(pool).sample(taskId,c)).revision;
  await c.query('UPDATE tasks SET discovery_finish_request=$2,updated_at=now() WHERE id=$1',[taskId,JSON.stringify({reason:reason.trim(),evidence_ids:ids,coverage,dispositions,revision})]);
  await c.query('COMMIT');
 }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
}
/** Completion is a host decision after the planning round acknowledged both libraries. */
export async function finishDiscoveryIfReady(pool:Pool,taskId:number):Promise<boolean>{
 const c=await pool.connect();
 try{await c.query('BEGIN');const task=(await c.query("SELECT exploration_id,discovery_finish_request AS request FROM tasks WHERE id=$1 AND execution_mode='continuous' AND status='running' AND NOT paused AND NOT queued AND (deadline_at IS NULL OR deadline_at>now()) AND deleted_at IS NULL FOR UPDATE",[taskId])).rows[0];
  if(!task?.request){await c.query('ROLLBACK');return false;}
  const sample=await new EfficiencySupervisor(pool).sample(taskId,c);
  if(sample.revision!==task.request.revision){await c.query('UPDATE tasks SET discovery_finish_request=NULL WHERE id=$1',[taskId]);await c.query('DELETE FROM task_completion_wait WHERE task_id=$1',[taskId]);await c.query('COMMIT');return false;}
  if(sample.active||sample.approvals){await c.query('DELETE FROM task_completion_wait WHERE task_id=$1',[taskId]);await c.query('COMMIT');return false;}
  if((await pendingFollowUps(c,taskId)).length||(await unfinishedIntents(c,taskId)).length){await c.query('UPDATE tasks SET discovery_finish_request=NULL WHERE id=$1',[taskId]);await c.query('COMMIT');return false;}
  if((await c.query("SELECT 1 FROM finding_verifications WHERE task_id=$1 AND state IN('pending','running') LIMIT 1",[taskId])).rowCount){await c.query('DELETE FROM task_completion_wait WHERE task_id=$1',[taskId]);await c.query('COMMIT');return false;}
  if(!await capabilityCompletionReady(c,taskId)){await c.query('COMMIT');return false;}
  await saveTaskReport(c,taskId,'final','覆盖审查完成');
  await c.query("UPDATE tasks SET status='done',completed_at=now(),stopped_reason='coverage_reviewed',queued=false,queued_at=NULL WHERE id=$1",[taskId]);
  await c.query("UPDATE explorations SET status='exhausted',updated_at=now() WHERE id=$1",[task.exploration_id]);
  await c.query("INSERT INTO activity(exploration_id,worker,kind,summary,detail) VALUES($1,'system','text','覆盖审查完成，任务已收尾',$2)",[task.exploration_id,JSON.stringify(task.request)]);
  await c.query("INSERT INTO business_events(business_kind,business_id,event_type,payload) VALUES('task',$1,'task_done',$2)",[String(taskId),JSON.stringify(task.request)]);
  await c.query('COMMIT');return true;
 }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
}
