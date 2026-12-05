import type {Pool} from 'pg';
import {registerTool,type ToolContext} from '../tools/gate.ts';
import {FindingReads} from './reads.ts';
const absent=(id:number)=>`未找到探索节点 ${id}。若你想查的是资产，请用 list_assets / asset_neighbors（资产与探索节点是不同的 id 空间，资产 id 不能传给 node_detail）。`;
export function registerFindingReadTools(pool:Pool):void{
 const service=new FindingReads(pool);
 const task=async(p:Record<string,unknown>)=>{const raw=String(p.task_id??'');if(!raw.trim())throw new Error('task_id 为必填');if(!/^[0-9]+$/.test(raw)||!await service.exists(Number(raw)))throw new Error('task 不存在: '+raw);return Number(raw);};
 const readTask=(ctx:ToolContext)=>{if(!ctx.taskId)throw new Error('list_findings 需要任务上下文（探索图）：当前 agent 不在某个任务内运行，取不到任务的探索图，该工具不可用。请在任务内使用它，或改用带 task_id 的跨任务读取工具（get_task_node_detail / list_task_findings / get_task_graph 等）。');return ctx.taskId;};
 registerTool({key:'list_findings',description:'列本任务及直接关联任务的确认漏洞，关联任务只读；id 为探索节点，finding_id 为独立漏洞编号。',schema:{type:'object',properties:{}},params:{},required:[],execute:(_p,c)=>service.list(readTask(c))});
 registerTool({key:'list_task_findings',description:'读指定任务及其直接关联任务的确认漏洞，同 list_findings。',schema:{type:'object',properties:{task_id:{type:'string'}},required:['task_id']},params:{},required:[],execute:async p=>service.list(await task(p))});
 registerTool({key:'get_task_node_detail',description:'读取指定任务或直接关联任务的探索节点完整内容及明确的漏洞编号。',schema:{type:'object',properties:{task_id:{type:'string'},id:{type:'integer'}},required:['task_id','id']},params:{},required:[],execute:async p=>{if(Number(p.id)<=0)throw new Error('id 必填');const node=await service.node(await task(p),Number(p.id));if(!node)throw new Error(absent(Number(p.id)));return node;}});
}
