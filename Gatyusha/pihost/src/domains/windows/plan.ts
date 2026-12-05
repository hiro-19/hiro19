import type {Pool} from 'pg';
import {activeTask,transaction,WindowsError,uuid} from './contracts.ts';
import type {WindowsScope} from './service.ts';

export async function windowsPlan(pool:Pool,scope:WindowsScope,p:Record<string,any>){
 return transaction(pool,async c=>{
  if(p.action!=='list')await activeTask(c,scope.taskId,scope.intentId);
  const updates:any[]=[];
  if(p.action==='set'){
   if(!Array.isArray(p.items)||!p.items.length)throw new WindowsError('INVALID_ARGUMENT','set需要items，每项包含key、title、evidence_kinds',400);
   for(const item of p.items){
    if(typeof item.title!=='string'||!Array.isArray(item.evidence_kinds)||!item.evidence_kinds.length)throw new WindowsError('INVALID_ARGUMENT','set.items每项需要字符串title及evidence_kinds；更新用update的key/status/operation_ids',400);
    await c.query("INSERT INTO windows_test_items(task_id,intent_id,key,title,required,evidence_kinds) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(task_id,intent_id,key) DO UPDATE SET title=EXCLUDED.title,required=EXCLUDED.required,status=CASE WHEN windows_test_items.evidence_kinds<>EXCLUDED.evidence_kinds OR windows_test_items.title<>EXCLUDED.title THEN 'pending' ELSE windows_test_items.status END,evidence_refs=CASE WHEN windows_test_items.evidence_kinds<>EXCLUDED.evidence_kinds OR windows_test_items.title<>EXCLUDED.title THEN '[]'::jsonb ELSE windows_test_items.evidence_refs END,detail=CASE WHEN windows_test_items.evidence_kinds<>EXCLUDED.evidence_kinds OR windows_test_items.title<>EXCLUDED.title THEN '' ELSE windows_test_items.detail END,evidence_kinds=EXCLUDED.evidence_kinds,updated_at=now()",[scope.taskId,scope.intentId,item.key,item.title,item.required!==false,JSON.stringify(item.evidence_kinds)]);
    if(item.status)updates.push(item);
   }
  }else if(p.action==='update')updates.push(...(Array.isArray(p.items)?p.items:[p]));
  else if(p.action!=='list')throw new WindowsError('INVALID_ARGUMENT','action需要list、set或update',400);
  for(const update of updates){
   if(typeof update.key!=='string'||!['executed','blocked','skipped','failed'].includes(update.status))throw new WindowsError('INVALID_ARGUMENT','update需要key和status；可在items中批量提供，operation_ids必须是真实成功回执',400);
   const item=(await c.query('SELECT * FROM windows_test_items WHERE task_id=$1 AND intent_id=$2 AND key=$3 FOR UPDATE',[scope.taskId,scope.intentId,update.key])).rows[0];
   if(!item)throw new WindowsError('INVALID_ARGUMENT','请先set创建该计划项：'+update.key,400,{key:update.key,next:'windows_plan action=set，items包含key、title、evidence_kinds'});
   const refs:{id:string;kind:string}[]=[];
   for(const id of update.operation_ids??[]){
    if(!uuid(id))throw new WindowsError('INVALID_EVIDENCE','无效操作标识',400,{key:update.key,operation_id:id});
    const op=(await c.query("SELECT id,kind,state,intent_id,payload,result FROM windows_operations WHERE id=$1 AND task_id=$2",[id,scope.taskId])).rows[0];
    if(!op||String(op.intent_id)!==String(scope.intentId)||op.state!=='succeeded')throw new WindowsError('INVALID_EVIDENCE','证据不属于本意图或未成功',400,{key:update.key,operation_id:id,state:op&&String(op.intent_id)===String(scope.intentId)?op.state:'not_available',next:'用windows_operation核对本意图真实回执；pending或结果未知不能作为已执行证据。'});
    if(['package.install','package.complete'].includes(op.kind)&&op.result?.installed!==true)throw new WindowsError('INVALID_EVIDENCE','安装器打开不等于已安装应用',400,{key:update.key,operation_id:id,actual_kind:op.kind,installed:false,next:'完成安装向导后reconcile/complete，使用installed=true的完成回执。'});
    refs.push({id:op.id,kind:op.kind==='package.complete'&&item.evidence_kinds.includes('package.install')?'package.install':op.kind==='process'&&item.evidence_kinds.includes('process.'+op.payload?.action)?'process.'+op.payload.action:op.kind});
   }
   const missing=item.evidence_kinds.filter((kind:string)=>!refs.some(r=>r.kind===kind));
   if(update.status==='executed'&&missing.length)throw new WindowsError('INVALID_EVIDENCE',`计划项 ${update.key} 缺少证据：${missing.join('、')}`,400,{key:update.key,required_kinds:item.evidence_kinds,missing_kinds:missing,provided:refs,batch_rolled_back:true,next:'提供缺少类型的本意图成功回执；若原计划声明与实际检查不符，用set明确修正该项title/evidence_kinds再登记。未验证项用blocked，不能伪造执行证据。'});
   await c.query('UPDATE windows_test_items SET status=$4,detail=$5,evidence_refs=$6,updated_at=now() WHERE task_id=$1 AND intent_id=$2 AND key=$3',[scope.taskId,scope.intentId,update.key,update.status,update.detail??'',JSON.stringify(refs)]);
  }
  return {ok:true,items:(await c.query('SELECT * FROM windows_test_items WHERE task_id=$1 AND intent_id=$2 ORDER BY key',[scope.taskId,scope.intentId])).rows};
 });
}
