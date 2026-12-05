import {strategyCompletionReady} from '../strategic/settings.ts';
import type {Pool,PoolClient} from 'pg';
import {fingerprintMayComplete} from '../fingerprints/lifecycle.ts';
import {pocMayComplete} from '../pocs/lifecycle.ts';
import {androidMayComplete} from '../android/summary.ts';
import {windowsMayComplete} from '../windows/summary.ts';
import {taskProgress} from './progress.ts';
import {saveTaskReport} from './report.ts';
type DB=Pool|PoolClient;
const WAIT_MS=5*60*1000;
const busySQL=`EXISTS(SELECT 1 FROM exploration_nodes WHERE task_id=$1 AND kind='intent' AND state IN('open','running','paused'))
 OR EXISTS(SELECT 1 FROM tool_approvals a JOIN tool_calls c ON c.id=a.tool_call_id WHERE a.status='pending'
 AND (c.run_id='task-'||$1::text OR c.business_id='task-'||$1::text OR c.business_id LIKE 'task-'||$1::text||'-%'
 OR EXISTS(SELECT 1 FROM conversations owner WHERE owner.task_id=$1 AND c.business_id='conv-'||owner.id::text)))`;

/** All ordinary completion paths share the same persistent wait budget.
 * No active work or pending approval is timed out here. A missing capability
 * receipt suspends the task; it never becomes successful verification. */
export async function capabilityCompletionReady(db:DB,taskId:number):Promise<boolean>{
 // Work and approval are blockers even when no external cleanup is required.
 if((await db.query('SELECT 1 WHERE '+busySQL,[taskId])).rowCount){await db.query('DELETE FROM task_completion_wait WHERE task_id=$1',[taskId]);return false;}
 if(!await strategyCompletionReady(db,taskId))return false;
 if((await db.query("SELECT 1 FROM finding_verifications WHERE task_id=$1 AND state IN('pending','running') LIMIT 1",[taskId])).rowCount){await db.query('DELETE FROM task_completion_wait WHERE task_id=$1',[taskId]);return false;}
 const blockers:string[]=[];
 if(!await fingerprintMayComplete(db,taskId))blockers.push('指纹分析收尾');
 if(!await pocMayComplete(db,taskId))blockers.push('PoC结果审阅');
 if(!await androidMayComplete(db,taskId))blockers.push('安卓环境释放确认');
 if(!await windowsMayComplete(db,taskId))blockers.push('Windows操作结束确认');
 if(!blockers.length){await db.query('DELETE FROM task_completion_wait WHERE task_id=$1',[taskId]);return true;}
 const task=(await db.query('SELECT status,paused,queued FROM tasks WHERE id=$1 FOR UPDATE',[taskId])).rows[0];
 if(!task||task.status!=='running'||task.paused||task.queued)return false;
 if((await db.query('SELECT 1 WHERE '+busySQL,[taskId])).rowCount){await db.query('DELETE FROM task_completion_wait WHERE task_id=$1',[taskId]);return false;}
 const inserted=(await db.query('INSERT INTO task_completion_wait(task_id,blockers) VALUES($1,$2) ON CONFLICT(task_id) DO NOTHING RETURNING started_at',[taskId,JSON.stringify(blockers)])).rows[0];
 const waiting=inserted??(await db.query('UPDATE task_completion_wait SET blockers=$2 WHERE task_id=$1 RETURNING started_at',[taskId,JSON.stringify(blockers)])).rows[0];
 if(inserted){
  await taskProgress(db,taskId,'completion_wait','正在等待'+blockers.join('、')+'，已有结果已保留');
  await db.query("INSERT INTO business_events(business_kind,business_id,event_type,payload) VALUES('task',$1,'task_completion_wait',$2)",[String(taskId),JSON.stringify({blockers,timeout_seconds:WAIT_MS/1000})]);
 }
 if(!waiting||Date.now()-new Date(waiting.started_at).getTime()<WAIT_MS)return false;
 const message='任务收尾等待'+blockers.join('、')+'超过5分钟，已暂停并保留现场；确认相关环境状态后可继续';
 const paused=await db.query("UPDATE tasks SET paused=true,stopped_reason=$2,updated_at=now() WHERE id=$1 AND status='running' AND NOT paused AND NOT queued AND deleted_at IS NULL AND NOT ("+busySQL+") RETURNING id",[taskId,message]);
 if(paused.rowCount){
  await saveTaskReport(db,taskId,'draft',message);
  await taskProgress(db,taskId,'completion_blocked',message);
  await db.query("INSERT INTO business_events(business_kind,business_id,event_type,payload) VALUES('task',$1,'task_completion_blocked',$2)",[String(taskId),JSON.stringify({blockers,timeout_seconds:WAIT_MS/1000})]);
 }
 return false;
}
