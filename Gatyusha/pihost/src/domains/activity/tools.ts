import type {Pool} from 'pg';
import {registerTool,getTool} from '../tools/gate.ts';
import hostSeeds from '../tools/platform-tool-seeds.json' with {type:'json'};
import seeds from '../tools/business-tool-seeds.json' with {type:'json'};
import {ActivityService,inherited,traceStep} from './service.ts';
export const TRACE_TOOLS={planner:['get_worker_output','get_worker_trace','search_all_worker_traces'],worker:['get_worker_trace','search_all_worker_traces'],mainagent:['get_worker_output','get_worker_trace','search_all_worker_traces']};
export function registerTraceTools(pool:Pool):void {
 const service=new ActivityService(pool);
 for(const key of [...new Set([...Object.values(TRACE_TOOLS).flat(),'list_worker_traces'])]){const seed=seeds.find(s=>s.Key===key)??{Desc:'【通常不推荐使用，因为系统中已经给了大部分信息了】列出本任务里【已跑过的 work（意图）】索引：intent_id + 一句话方向(summary) + 状态。你(worker)看不到探索图，用它来发现有哪些 work 值得翻看——再用 get_worker_trace(intent_id) 看其步骤、get_worker_trace(intent_id, step_ids=[...]) 取详情。只列已执行的(running/done/exhausted/blocked/stopped)，不含还没跑的 open。注意：你的任务边界仍是你领到的那条意图，看别的 work 只为复用观察/避免重复劳动。',Schema:{type:'object',properties:{q:{type:'string',description:'按 summary 关键字过滤（可选）'},limit:{type:'integer',description:'返回上限，默认 50（可选）'}}}};registerTool({key,description:seed.Desc,schema:seed.Schema,params:{},required:[],execute:async(p,ctx)=>{
  if(!ctx.taskId)throw new Error(key+' 需要任务上下文（探索图）：当前 agent 不在某个任务内运行，取不到任务的探索图，该工具不可用。请在任务内使用它，或改用带 task_id 的跨任务读取工具（get_task_node_detail / list_task_findings / get_task_graph 等）。');
  const taskId=ctx.taskId;
  if(key==='list_worker_traces')return {works:await service.works(taskId,String(p.q??''),Number(p.limit)||50)};
  if(key==='search_all_worker_traces'){const q=String(p.q??'');if(!q.trim())throw new Error('q 必填');const rows=await service.trace(taskId,null,q,Number(p.limit)||100,ctx.intentId??0);return {query:q,hits:rows.map(a=>({intent_id:Number(a.node_id),worker:a.worker??'',...traceStep(a)}))};}
  const id=Number(p.intent_id);if(!id)throw new Error('intent_id 必填');const n=await service.intent(taskId,id);if(!n)throw new Error('intent_id 不属于本任务或其直接关联任务');
  if(key==='get_worker_output'){
   const rows=await service.outputRows(taskId,id);
   const chosen=rows.filter(a=>a.kind==='result').at(-1)??rows.filter(a=>a.kind==='text').at(-1);
   if(!chosen)return n.inherited?{intent_id:id,final_text:'（该 work 尚无任何输出）',...inherited(n)}:'（该 work 尚无任何输出）';
   return {intent_id:id,final_text:chosen.detail||chosen.summary||'',summary:chosen.summary??'',is_error:!!chosen.is_error,...inherited(n)};
  }
  if(Array.isArray(p.step_ids)&&p.step_ids.length){const all=[...new Set(p.step_ids.map(Number).filter(v=>Number.isSafeInteger(v)&&v>0))],ids=all.slice(0,5),omitted=all.slice(5);
   const rows=(await service.byIDs(taskId,ids)).filter(a=>Number(a.node_id)===id&&a.inherited===n.inherited&&(!a.inherited||String(a.owning_task)===String(n.owning_task)));
   return {intent_id:id,steps:rows.map(a=>({step_id:Number(a.id),kind:a.kind??'',tool:a.tool??'',is_error:!!a.is_error,detail:a.detail??'',...inherited(a)})),returned_step_ids:ids,
    ...(omitted.length?{omitted_step_ids:omitted,notice:`每次最多取 5 个步骤的完整内容，本次已返回前 ${ids.length} 个（[${ids.join(' ')}]），未取的 ${omitted.length} 个为 [${omitted.join(' ')}]。若这些内容已足够定位，则无需再取剩余步骤；确需继续时，用这些 step_id 再调一次。`}:{}),...inherited(n)};
  }
  return {intent_id:id,steps:(await service.trace(taskId,id,String(p.q??''),Number(p.limit)||0)).map(traceStep),...inherited(n)};
 }});}
 const aliases={get_task_worker_trace:'get_worker_trace',list_task_worker_traces:'list_worker_traces',search_task_worker_traces:'search_all_worker_traces'};
 for(const [key,inner] of Object.entries(aliases)){
  const seed=hostSeeds.find(s=>s.key===key)!;
  registerTool({key,description:seed.description,schema:seed.schema,params:{},required:[],execute:async(p,ctx)=>{
   const raw=String(p.task_id??'');if(!raw.trim())throw new Error('task_id 为必填');
   if(!/^[1-9][0-9]*$/.test(raw)||!await service.task(Number(raw)))throw new Error('task 不存在: '+raw);
   const {task_id,...params}=p;return getTool(inner)!.execute(params,{...ctx,taskId:Number(raw),intentId:undefined});
  }});
 }

}
