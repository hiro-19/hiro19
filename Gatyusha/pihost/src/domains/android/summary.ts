import type {Pool,PoolClient} from 'pg';
import {loginAssistanceView} from './login-state.ts';
type DB=Pick<Pool,'query'>|PoolClient;
export async function androidTaskSummary(db:DB,taskId:number){
 const sessions=await db.query('SELECT id,intent_id,state,pause_retained,resume_operation_id,cleanup_result,last_error FROM android_sessions WHERE task_id=$1 ORDER BY started_at',[taskId]);
 const items=await db.query('SELECT intent_id,key,title,status,required,detail,evidence,evidence_kinds,evidence_refs FROM android_test_items WHERE task_id=$1 ORDER BY intent_id,key',[taskId]);
 const artifacts=await db.query("SELECT id,sha256,metadata FROM android_artifacts WHERE task_id=$1 AND kind='apk' ORDER BY created_at",[taskId]);
 const queue=await db.query("SELECT id,intent_id,state,deadline_at FROM android_device_requests WHERE task_id=$1 AND state IN ('queued','waiting_device','starting') ORDER BY queue_seq",[taskId]);
 return {used:!!(sessions.rowCount||items.rowCount||artifacts.rowCount),login_assistance:await loginAssistanceView(db,taskId),sessions:sessions.rows,queue:queue.rows,items:items.rows,
  apks:artifacts.rows.map(a=>({artifact_id:a.id,sha256:a.sha256,package:a.metadata?.package,signature:a.metadata?.signature?.state,workspace_path:a.metadata?.workspace_path})),
  coverage_complete:items.rows.length>0&&items.rows.every(i=>!i.required||i.status==='executed'),
  cleanup_complete:sessions.rows.every(s=>s.state==='ended'&&s.cleanup_result?.complete===true)};
}
export async function androidMayComplete(db:DB,taskId:number):Promise<boolean>{
 const used=await db.query('SELECT 1 FROM android_sessions WHERE task_id=$1 UNION ALL SELECT 1 FROM android_test_items WHERE task_id=$1 LIMIT 1',[taskId]);
 if(!used.rowCount)return true;
 await db.query('INSERT INTO android_task_state(task_id,completion_requested) VALUES($1,true) ON CONFLICT(task_id) DO UPDATE SET completion_requested=true,updated_at=now()',[taskId]);
 // Freeze new dispatch, but let running workers finish and release their device.
 if((await db.query("SELECT 1 FROM exploration_nodes WHERE task_id=$1 AND kind='intent' AND state='running' UNION ALL SELECT 1 FROM android_sessions WHERE task_id=$1 AND (state<>'ended' OR cleanup_result->>'complete' IS DISTINCT FROM 'true') UNION ALL SELECT 1 FROM android_device_requests WHERE task_id=$1 AND state IN ('queued','waiting_device','starting','granted') LIMIT 1",[taskId])).rowCount)return false;
 // An ended worker's missing receipt is a documented gap, never a passing check.
 await db.query("UPDATE android_test_items SET status='blocked',detail=COALESCE(NULLIF(detail,''),'执行意图已结束，但未提交符合要求的执行证据；未完成验证'),updated_at=now() WHERE task_id=$1 AND status='pending'",[taskId]);
 return true;
}
export async function androidReportSection(db:DB,taskId:number):Promise<string>{
 const s=await androidTaskSummary(db,taskId);if(!s.used)return '';
 const esc=(v:unknown)=>String(v??'').replace(/[|\r\n]/g,' ');
 return '\n## 安卓动态测试与清理\n\n'+
  '- 必需项覆盖：'+(s.coverage_complete?'计划项已执行（不代表无漏洞）':'存在未完成、失败、阻塞或跳过项')+'\n'+
  '- 受管资源清理：'+(s.cleanup_complete?'全部会话已提交清理回执':'尚未完成；不得视为设备环境已恢复')+'\n'+
  '- 清理范围：仅限连接器登记的受管资源；未登记的外部修改不能由此证明已恢复。\n\n'+
  '| 意图/项目 | 状态 | 说明 | 证据 |\n|---|---|---|---|\n'+s.items.map(i=>'| '+i.intent_id+'/'+esc(i.title)+(i.required?'（必需）':'')+' | '+i.status+' | '+esc(i.detail)+' | '+esc(JSON.stringify(i.evidence_refs?.length?i.evidence_refs:i.evidence))+' |').join('\n')+'\n\n'+
  s.sessions.map(v=>'- 会话 `'+v.id+'`，意图 #'+v.intent_id+'：'+v.state+'；清理 '+(v.cleanup_result?.complete===true?'完成':'未完成')+(v.last_error?'；'+esc(v.last_error):'')).join('\n')+'\n';
}

export async function androidTaskContext(db:DB,taskId:number){const s=await androidTaskSummary(db,taskId);return{...s,sessions:s.sessions.slice(-6),items:s.items.filter(i=>i.required&&i.status!=='executed').slice(0,12).map(i=>({...i,detail:String(i.detail??'').slice(0,300)})),apks:s.apks.slice(-4),queue:s.queue.slice(0,8),counts:{sessions:s.sessions.length,items:s.items.length,pending:s.items.filter(i=>i.status==='pending').length},note:'摘要保留待处理项；完整记录使用android_plan list或安卓任务页面。'};}
