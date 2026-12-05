import {createHash} from 'node:crypto';
import type {Pool,PoolClient} from 'pg';
import {AndroidError} from './errors.ts';

export const uuid = (value: unknown): value is string => typeof value==='string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
export function decimal(value: unknown, positive=false): string {
 const s=String(value??'');
 if(!/^(0|[1-9][0-9]*)$/.test(s)||BigInt(s)>9223372036854775807n||(positive&&s==='0'))throw new AndroidError('INVALID_ARGUMENT','无效的整数版本',400);
 return s;
}
export function canonical(value:unknown):string {
 if(Array.isArray(value))return '['+value.map(canonical).join(',')+']';
 if(value&&typeof value==='object')return '{'+Object.entries(value).filter(([,v])=>v!==undefined).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>JSON.stringify(k)+':'+canonical(v)).join(',')+'}';
 return JSON.stringify(value)??'null';
}
export const digest=(value:unknown)=>createHash('sha256').update(canonical(value)).digest('hex');
export type Db=Pick<PoolClient,'query'>|Pick<Pool,'query'>;
export async function transaction<T>(pool:Pool,fn:(c:PoolClient)=>Promise<T>):Promise<T>{
 const c=await pool.connect();try{await c.query('BEGIN');const r=await fn(c);await c.query('COMMIT');return r;}catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
}
export async function assertTask(c:Db,taskId:number,intentId:number,humanSessionId?:string):Promise<void>{
 if(!Number.isSafeInteger(taskId)||taskId<1||!Number.isSafeInteger(intentId)||intentId<1)throw new AndroidError('INVALID_ARGUMENT','缺少有效任务/意图上下文',400);
 const r=await c.query(`SELECT t.id FROM tasks t JOIN exploration_nodes n ON n.task_id=t.id
  WHERE t.id=$1 AND n.id=$2 AND t.deleted_at IS NULL AND t.status='running'
   AND (t.deadline_at IS NULL OR t.deadline_at>now()) AND
   ((NOT t.paused AND n.state='running') OR ($3::uuid IS NOT NULL AND t.paused AND EXISTS(
    SELECT 1 FROM android_login_assistance a WHERE a.task_id=t.id AND a.session_id=$3 AND a.state IN('pausing','active','resuming'))))
   FOR SHARE OF t,n`,[taskId,intentId,humanSessionId??null]);
 if(!r.rowCount)throw new AndroidError('TASK_NOT_ACTIVE','任务或测试意图已停止、暂停或过期',409);
}
export async function assertAndroidNetwork(c:Db,taskId:number):Promise<void>{
 const t=(await c.query('SELECT network_mode FROM tasks WHERE id=$1',[taskId])).rows[0];
 if(t?.network_mode==='jump')throw new AndroidError('NETWORK_BINDING_UNSUPPORTED','安卓节点尚未接入本任务跳板网络，不能将APK流量擅自改为直连；请使用标准网络测试任务',409);
}
export async function event(c:Db,kind:string,s:Record<string,any>,payload:unknown={}):Promise<void>{
 await c.query('INSERT INTO android_events(kind,task_id,session_id,device_id,payload) VALUES($1,$2,$3,$4,$5::jsonb)',[kind,s.task_id??null,s.session_id??s.id??null,s.device_id??null,JSON.stringify(payload)]);
}
