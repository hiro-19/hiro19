import type {Pool,PoolClient} from 'pg';
import {taskActions} from '../tasks/action-pause.ts';
type DB=Pick<Pool,'query'>|PoolClient;
// 措辞与鸿蒙共用一份，避免两个平台对“是否登录成功”的说法不一致。
export {LOGIN_PROMPT,MANUAL_PROMPT,CANCEL_PROMPT} from '../tasks/assistance-prompt.ts';
import {assistancePrompt} from '../tasks/assistance-prompt.ts';
export {assistancePrompt};
export function loginHoldSQL(session='s',task='t'){
 return `EXISTS(SELECT 1 FROM android_login_assistance la WHERE la.session_id=${session}.id AND la.task_id=${task}.id AND la.state IN('pausing','active','resuming','resumed'))`;
}
export async function loginAssistanceView(db:DB,taskId:number){
 const row=(await db.query(`SELECT a.task_id,a.session_id,a.revision,a.request_key,a.state,a.reason,a.graceful,a.paused_children,a.started_at,a.confirmed_at,a.last_error,
  a.execution_drained,a.control_revision,s.device_id,s.control_owner,s.control_confirmed_revision,s.state session_state
  FROM android_login_assistance a JOIN android_sessions s ON s.id=a.session_id WHERE a.task_id=$1`,[taskId])).rows[0];
 if(row&&'totalCount'in db)row.waiting_actions=taskActions(db as Pool).pending([taskId,...row.paused_children.map((v:{id:string})=>Number(v.id))]);
 return row??null;
}
export function loginPausedTaskSQL(taskId='t.id'){
 return `EXISTS(SELECT 1 FROM android_login_assistance la WHERE la.state IN('pausing','active','resuming') AND (la.task_id=${taskId} OR EXISTS(SELECT 1 FROM jsonb_array_elements(la.paused_children) child WHERE child->>'id'=(${taskId})::text)))`;
}
export async function loginPlannerContext(db:DB,taskId:number){
 const row=(await db.query("SELECT revision,session_id,confirmed_at,reason FROM android_login_assistance WHERE task_id=$1 AND state IN('resumed','completed') AND confirmed_at IS NOT NULL",[taskId])).rows[0];
 return row?{...row,message:assistancePrompt(row.reason)}:null;
}
export async function loginPlannerDelivered(db:DB,taskId:number,revision:string){
 await db.query("UPDATE android_login_assistance SET planner_delivered_revision=$2,updated_at=now() WHERE task_id=$1 AND revision=$2 AND state IN('resumed','completed')",[taskId,revision]);
}
