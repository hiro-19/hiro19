import {randomUUID} from 'node:crypto';
import type {Pool,PoolClient} from 'pg';

type DB=Pick<Pool,'query'>;
type Row=Record<string,any>;
export type CompletionOutcome='achieved'|'coverage_complete'|'conditions_missing'|'goal_not_achieved';
export interface CompletionDisposition {intent_id:number;action:'abandon';reason:string}
export interface CompletionGoalReview {
 goal_id:number;request_quote:string;acceptance:string;evidence_ids:number[];unresolved_items:string[];
}
export interface CompletionConfirmation {token:string;reason:string;evidence_ids:number[];goal_reviews:CompletionGoalReview[];dispositions?:CompletionDisposition[]}
export interface CompletionReviewContext {
 required:boolean;token?:string;revision?:string;status?:'pending'|'confirmed';
 goals:Row[];unfinished_intents:Row[];pending_follow_ups:Row[];request_sources:Row[];
}

/** A disposition applies to one version of one attempt, never to future work. */
export const unfinishedIntentSQL=`(
 n.state IN('blocked','exhausted','stopped') OR
 (n.state='done' AND (n.payload#>>'{worker_result,outcome}' IN('partial','blocked')
   OR n.payload#>>'{worker_completion,outcome}' IN('partial','budget_limited','incomplete')))
) AND NOT COALESCE((n.payload#>>'{completion_disposition,action}'='abandon'
 AND n.payload#>>'{completion_disposition,state}'=n.state
 AND n.payload#>>'{completion_disposition,attempts}'=n.attempts::text
 AND n.payload#>>'{completion_disposition,content_version}'=n.content_version::text),false)`;

export async function unfinishedIntents(db:DB,taskId:number):Promise<Row[]>{
 return (await db.query(`SELECT n.id,n.state,n.attempts,n.content_version,n.title AS summary,n.blocked_reason,n.last_error,
   n.payload->'worker_result' AS worker_result,n.payload->'worker_completion' AS worker_completion,
   h.checkpoint
   FROM exploration_nodes n LEFT JOIN worker_handoffs h ON h.intent_id=n.id AND h.task_id=n.task_id
   WHERE n.task_id=$1 AND n.kind='intent' AND ${unfinishedIntentSQL} ORDER BY n.id`,[taskId])).rows;
}

/** Dispatch assigns ownership; a question remains work until evidenced resolution. */
export async function pendingFollowUps(db:DB,taskId:number):Promise<Row[]>{
 return (await db.query(`SELECT id AS fact_id,payload->>'summary' AS summary,
  payload#>>'{follow_up,question}' AS question,payload#>>'{follow_up,next_step}' AS next_step,
  payload#>>'{follow_up,state}' AS state,payload#>>'{follow_up,intent_id}' AS intent_id
  FROM exploration_nodes WHERE task_id=$1 AND kind='fact' AND assessment_state='active'
   AND payload#>>'{follow_up,state}' IN('pending','dispatched') ORDER BY id`,[taskId])).rows;
}

export function completionOutcome(goals:Row[]):CompletionOutcome{
 if(goals.some(g=>g.state!=='met'&&g.resolution?.outcome==='blocked'))return 'conditions_missing';
 if(goals.some(g=>g.state!=='met'&&g.objective_type!=='coverage'))return 'goal_not_achieved';
 return goals.every(g=>g.state==='met')?'achieved':'coverage_complete';
}

/** Include decision inputs, excluding usage, heartbeats and the review itself. */
export async function completionRevision(db:DB,taskId:number):Promise<string>{
 return 'goal-review-v2:'+String((await db.query(`SELECT md5(
  COALESCE((SELECT jsonb_agg(jsonb_build_array(id,kind,state,assessment_state,attempts,content_version,payload) ORDER BY id)::text
   FROM exploration_nodes WHERE task_id=$1 OR task_id IN(SELECT source_task_id FROM task_relations WHERE task_id=$1)),'[]') ||
  COALESCE((SELECT jsonb_agg(jsonb_build_array(e.exploration_id,e.src_id,e.rel,e.dst_id) ORDER BY e.exploration_id,e.src_id,e.rel,e.dst_id)::text
   FROM exploration_edges e JOIN tasks owner ON owner.exploration_id=e.exploration_id
   WHERE owner.id=$1 OR owner.id IN(SELECT source_task_id FROM task_relations WHERE task_id=$1)),'[]') ||
  COALESCE((SELECT jsonb_agg(to_jsonb(c) ORDER BY c.id)::text FROM task_constraints c WHERE c.task_id=$1),'[]') ||
  COALESCE((SELECT jsonb_agg(to_jsonb(s) ORDER BY s.id)::text FROM task_scope s WHERE s.task_id=$1),'[]') ||
  COALESCE((SELECT jsonb_agg(jsonb_build_array(id,sender,recipient,recipient_intent_id,body,reply_to) ORDER BY id)::text FROM team_messages WHERE task_id=$1),'[]') ||
  COALESCE((SELECT jsonb_agg(jsonb_build_array(a.id,a.summary,a.detail) ORDER BY a.id)::text FROM activity a JOIN tasks t ON t.exploration_id=a.exploration_id WHERE t.id=$1 AND a.kind='user'),'[]') ||
  COALESCE((SELECT jsonb_agg(to_jsonb(capability) ORDER BY capability.id)::text FROM task_capabilities capability WHERE capability.task_id=$1),'[]') ||
  COALESCE((SELECT jsonb_agg(to_jsonb(assertion) ORDER BY assertion.id)::text FROM task_assertions assertion WHERE assertion.task_id=$1),'[]') ||
  COALESCE((SELECT jsonb_agg(to_jsonb(conflict) ORDER BY conflict.id)::text FROM task_conflicts conflict WHERE conflict.task_id=$1),'[]') ||
  COALESCE((SELECT jsonb_agg(to_jsonb(evidence) ORDER BY evidence.id)::text FROM asset_test_evidence evidence WHERE evidence.task_id=$1 OR evidence.task_id IN(SELECT source_task_id FROM task_relations WHERE task_id=$1)),'[]') ||
  COALESCE((SELECT jsonb_agg(jsonb_build_array(intent_id,revision,checkpoint) ORDER BY intent_id)::text FROM worker_handoffs WHERE task_id=$1),'[]') ||
  COALESCE((SELECT jsonb_build_array(goal,description,original_request,execution_mode,policy_revision,llm_chain_revision,active_llm_profile_id)::text FROM tasks WHERE id=$1),'[]') ||
  COALESCE((SELECT jsonb_agg(jsonb_build_array(id,revision) ORDER BY id)::text FROM task_traffic_endpoints WHERE task_id=$1),'[]') ||
  COALESCE((SELECT revision::text FROM task_fingerprint_state WHERE task_id=$1),'0') ||
  COALESCE((SELECT revision::text FROM task_poc_state WHERE task_id=$1),'0')) AS revision`,[taskId])).rows[0]?.revision??'');
}

async function snapshot(db:DB,taskId:number):Promise<CompletionReviewContext>{
 const task=(await db.query('SELECT status,paused,queued,execution_mode,original_request,goal,description FROM tasks WHERE id=$1 AND deleted_at IS NULL',[taskId])).rows[0];
 const goals=(await db.query(`SELECT n.id,n.state,n.payload->>'text' AS text,n.payload->>'objective_type' AS objective_type,n.payload->'resolution' AS resolution,
  COALESCE((SELECT jsonb_agg(e.src_id ORDER BY e.src_id) FROM exploration_edges e WHERE e.dst_id=n.id AND e.rel=CASE WHEN n.state='met' THEN 'proves' ELSE 'resolves' END),'[]'::jsonb) AS evidence_ids
  FROM exploration_nodes n WHERE n.task_id=$1 AND n.kind='goal' ORDER BY n.id`,[taskId])).rows;
 const requestSources:Row[]=[];
 if(typeof task?.original_request?.text==='string'&&task.original_request.text.trim())requestSources.push({reference:'task.original_request',kind:task.original_request.kind??'legacy',text:task.original_request.text});
 else if(task)requestSources.push({reference:'task.goal',kind:'legacy',text:[task.goal,task.description].filter(Boolean).join('\n\n')});
 const amendments=(await db.query("SELECT a.id,a.summary,a.detail FROM activity a JOIN tasks t ON t.exploration_id=a.exploration_id WHERE t.id=$1 AND a.kind='user' ORDER BY a.id",[taskId])).rows;
 for(const row of amendments){
  let text=typeof row.detail==='string'&&row.detail.trim()?row.detail:String(row.summary??'');
  try{const parsed=JSON.parse(text);if(typeof parsed?.text==='string')text=parsed.text;}catch{/* Legacy user activities contain plain text. */}
  if(text.trim())requestSources.push({reference:'activity:'+row.id,kind:'user',text});
 }
 const unfinished=await unfinishedIntents(db,taskId),followUps=await pendingFollowUps(db,taskId);
 const active=(await db.query("SELECT 1 FROM exploration_nodes WHERE task_id=$1 AND kind='intent' AND state IN('open','running','paused') LIMIT 1",[taskId])).rowCount;
 const closed=goals.length>0&&goals.every(g=>g.state==='met'||['tested_negative','blocked'].includes(g.resolution?.outcome));
 const required=!!task&&task.status==='running'&&!task.paused&&!task.queued&&task.execution_mode!=='continuous'&&!active&&closed;
 return {required,goals,unfinished_intents:unfinished,pending_follow_ups:followUps,request_sources:requestSources};
}

/** Only the host supplies this challenge as a planning-round input. No tool refreshes it. */
export async function getCompletionReview(pool:Pool,taskId:number):Promise<CompletionReviewContext>{
 const c=await pool.connect();
 try{
  await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
  await c.query('SELECT id FROM tasks WHERE id=$1 FOR UPDATE',[taskId]);
  const current=await snapshot(c,taskId);
  if(!current.required){await c.query('DELETE FROM task_completion_reviews WHERE task_id=$1',[taskId]);await c.query('COMMIT');return current;}
  const revision=await completionRevision(c,taskId);
  const row=(await c.query(`INSERT INTO task_completion_reviews(task_id,token,revision,snapshot)
   VALUES($1,$2,$3,$4) ON CONFLICT(task_id) DO UPDATE SET
    token=CASE WHEN task_completion_reviews.revision=EXCLUDED.revision THEN task_completion_reviews.token ELSE EXCLUDED.token END,
    status=CASE WHEN task_completion_reviews.revision=EXCLUDED.revision THEN task_completion_reviews.status ELSE 'pending' END,
    confirmation=CASE WHEN task_completion_reviews.revision=EXCLUDED.revision THEN task_completion_reviews.confirmation ELSE NULL END,
    confirmed_at=CASE WHEN task_completion_reviews.revision=EXCLUDED.revision THEN task_completion_reviews.confirmed_at ELSE NULL END,
    revision=EXCLUDED.revision,snapshot=EXCLUDED.snapshot,updated_at=now()
   RETURNING token,status`,[taskId,randomUUID(),revision,JSON.stringify(current)])).rows[0];
  await c.query('COMMIT');return {...current,token:row.token,revision,status:row.status};
 }catch(error){await c.query('ROLLBACK');throw error;}finally{c.release();}
}

/** Reject a stale challenge even if the caller acquired new evidence in this round. */
export async function confirmCompletionReview(pool:Pool,taskId:number,input:CompletionConfirmation):Promise<{accepted:true;outcome:CompletionOutcome}>{
 const reason=typeof input.reason==='string'?input.reason.trim():'';
 const evidence=Array.isArray(input.evidence_ids)?[...new Set(input.evidence_ids)]:[];
 const dispositions=input.dispositions??[];
 const goalReviews=input.goal_reviews;
 if(!/^[0-9a-f-]{36}$/i.test(input.token??'')||reason.length<10||reason.length>4000||!evidence.length||evidence.length>100||evidence.some(id=>!Number.isSafeInteger(id)||id<=0))throw new Error('结案复审需要本轮 token、明确理由和有效证据 ID');
 if(!Array.isArray(dispositions)||dispositions.length>1000||dispositions.some(d=>!d||!Number.isSafeInteger(d.intent_id)||d.intent_id<=0||d.action!=='abandon'||typeof d.reason!=='string'||d.reason.trim().length<5||d.reason.length>1000)||new Set(dispositions.map(d=>d.intent_id)).size!==dispositions.length)throw new Error('未完成意图必须逐项明确处置，不得重复或省略理由');
 const c=await pool.connect();
 try{
  await c.query('BEGIN');
  const task=(await c.query("SELECT id FROM tasks WHERE id=$1 AND status='running' AND NOT paused AND NOT queued AND execution_mode<>'continuous' AND deleted_at IS NULL FOR UPDATE",[taskId])).rows[0];
  if(!task)throw new Error('任务不在普通执行状态，不能确认结案');
  const review=(await c.query('SELECT * FROM task_completion_reviews WHERE task_id=$1 FOR UPDATE',[taskId])).rows[0];
  const revision=await completionRevision(c,taskId);
  if(!review||review.token!==input.token||review.revision!==revision)throw new Error('结案复审已过期或证据已变化；必须在下一轮读取最新态势后重新判断');
  if(review.status==='confirmed'){await c.query('COMMIT');return {accepted:true,outcome:review.confirmation.outcome};}
  const current=await snapshot(c,taskId);
  if(!current.required)throw new Error('仍有可执行工作或未收口目标，不能确认结案');
  if(current.pending_follow_ups.length)throw new Error('仍有待跟进问题未解决；派发接手不等于回答，请先调用resolve_follow_up提交实际证据，不得在结案复审中忽略');
  const pending=new Map(current.unfinished_intents.map(n=>[Number(n.id),n]));
  if(dispositions.length!==pending.size||dispositions.some(d=>!pending.has(d.intent_id)))throw new Error('尚有未完成意图未被复审；请继续工作，或逐项说明放弃理由');
  if(!Array.isArray(goalReviews)||goalReviews.length!==current.goals.length||new Set(goalReviews.map(g=>g?.goal_id)).size!==goalReviews.length||goalReviews.some(g=>!g||!Number.isSafeInteger(g.goal_id)||!current.goals.some(goal=>Number(goal.id)===g.goal_id)||typeof g.request_quote!=='string'||!g.request_quote.trim()||g.request_quote.length>10000||typeof g.acceptance!=='string'||g.acceptance.trim().length<10||g.acceptance.length>4000||!Array.isArray(g.evidence_ids)||!g.evidence_ids.length||g.evidence_ids.length>100||g.evidence_ids.some(id=>!Number.isSafeInteger(id)||id<=0)||!Array.isArray(g.unresolved_items)||g.unresolved_items.length))throw new Error('结案复审必须逐项目标提交goal_reviews：原始请求引用、验收说明、证据及空的unresolved_items；存在未解决事项时应继续工作');
  const normalize=(text:string)=>text.normalize('NFKC').trim().replace(/\s+/g,' ');
  const reviewedGoals=goalReviews.map(g=>{
   const source=current.request_sources.find(s=>normalize(s.text).includes(normalize(g.request_quote)));
   if(!source)throw new Error('逐目标request_quote必须引用任务原始请求或本任务真实用户补充，不能引用模型改写');
   const goal=current.goals.find(goal=>Number(goal.id)===g.goal_id)!;
   if(!g.evidence_ids.some(id=>(goal.evidence_ids??[]).some((linked:unknown)=>Number(linked)===id)))throw new Error('逐目标验收必须引用已通过proves/resolves关联该目标的证据');
   return {...g,request_quote:g.request_quote.trim(),request_reference:source.reference,acceptance:g.acceptance.trim(),evidence_ids:[...new Set(g.evidence_ids)]};
  });
  const allEvidence=[...new Set([...evidence,...reviewedGoals.flatMap(g=>g.evidence_ids)])];
  const found=await c.query(`SELECT id FROM exploration_nodes WHERE (task_id=$1 OR task_id IN(SELECT source_task_id FROM task_relations WHERE task_id=$1)) AND id=ANY($2::bigint[])
   AND assessment_state='active' AND state='confirmed' AND (kind='finding' OR (kind='fact' AND payload->>'confidence'='observed'
    AND (COALESCE(payload->>'evidence','')<>'' OR COALESCE(payload->>'detail','')<>'')))`,[taskId,allEvidence]);
  if(found.rowCount!==allEvidence.length)throw new Error('结案依据必须是当前任务或直接关联任务仍有效、有实际证据的observed事实或确认发现');
  for(const d of dispositions){
   const node=pending.get(d.intent_id)!;
   const disposition={action:'abandon',reason:d.reason.trim(),state:node.state,attempts:Number(node.attempts),content_version:Number(node.content_version)+1,review_token:review.token};
   await c.query("UPDATE exploration_nodes SET payload=jsonb_set(payload,'{completion_disposition}',$2::jsonb),content_version=content_version+1,updated_at=now() WHERE id=$1",[d.intent_id,JSON.stringify(disposition)]);
  }
  const outcome=completionOutcome(current.goals),confirmation={reason,evidence_ids:evidence,goal_reviews:reviewedGoals,dispositions,outcome};
  await c.query("UPDATE task_completion_reviews SET status='confirmed',revision=$2,confirmation=$3,confirmed_at=now(),updated_at=now() WHERE task_id=$1",[taskId,await completionRevision(c,taskId),JSON.stringify(confirmation)]);
  await c.query("INSERT INTO business_events(business_kind,business_id,event_type,payload) VALUES('task',$1,'completion_review_confirmed',$2)",[String(taskId),JSON.stringify({...confirmation,token:review.token})]);
  await c.query('COMMIT');return {accepted:true,outcome};
 }catch(error){await c.query('ROLLBACK');throw error;}finally{c.release();}
}

/** Caller holds the task row lock; a confirmed review can be consumed only once. */
export async function confirmedCompletionReview(c:PoolClient,taskId:number):Promise<Row|null>{
 const review=(await c.query("SELECT * FROM task_completion_reviews WHERE task_id=$1 AND status='confirmed'",[taskId])).rows[0];
 if(!review||review.revision!==await completionRevision(c,taskId)||(await unfinishedIntents(c,taskId)).length||(await pendingFollowUps(c,taskId)).length)return null;
 return review.confirmation;
}
