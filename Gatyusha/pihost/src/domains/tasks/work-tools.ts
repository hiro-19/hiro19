import type {Pool} from 'pg';
import {registerTool} from '../tools/gate.ts';
import seeds from '../tools/business-tool-seeds.json' with {type:'json'};
export const WORK_CONTROLS=['kill_work','steer_work'];
export function registerWorkControls(pool:Pool,controls:{killWork(taskId:number,intentId:number):Promise<void>;steerWork(taskId:number,intentId:number,message:string):Promise<void>}){
 for(const key of WORK_CONTROLS){const seed=seeds.find(s=>s.Key===key)!;registerTool({key,description:seed.Desc,schema:seed.Schema,params:{},required:[],execute:async(p,ctx)=>{
  if(!ctx.taskId)throw new Error(key+' 需要任务上下文（探索图）：当前 agent 不在某个任务内运行，取不到任务的探索图，该工具不可用。请在任务内使用它，或改用带 task_id 的跨任务读取工具（get_task_node_detail / list_task_findings / get_task_graph 等）。');
  const id=Number(p.intent_id);if(!id)throw new Error('intent_id 必填');if(!(await pool.query("SELECT 1 FROM exploration_nodes WHERE id=$1 AND task_id=$2 AND kind='intent'",[id,ctx.taskId])).rowCount)throw new Error('intent_id 必须是本任务的意图（关联任务意图只读）');
  if(key==='kill_work'){await controls.killWork(ctx.taskId,id);return `已向意图 ${id} 的 work 发送终止信号`;}
  const message=String(p.message??'');if(!message.trim())throw new Error('message 必填');await controls.steerWork(ctx.taskId,id,message);return `已向意图 ${id} 的 work 注入纠偏指令（下一步生效）`;
 }});}
}
