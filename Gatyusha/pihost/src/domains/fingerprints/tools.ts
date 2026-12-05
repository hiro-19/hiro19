import {fingerprintEvent} from './lifecycle.ts';
import {registerTool,type ToolContext} from '../tools/gate.ts';
import type {FingerprintService} from './service.ts';
export const FINGERPRINT_TOOLS=['get_asset_fingerprints','identify_asset'];
const agents=['planner','worker','pentest','mainagent'];
const definitions=[
 {key:'get_asset_fingerprints',description:'读取当前任务的指纹结果和规则依据。asset_id / url 可选；Worker 默认按当前意图筛选；material_id 可读取确切响应证据。结果不代表漏洞。',schema:{type:'object',properties:{asset_id:{type:'integer',minimum:1},url:{type:'string'},material_id:{type:'string'}}}},
 {key:'identify_asset',description:'复用当前任务已采集响应识别指定 Web 资产，不发送请求。没有材料时先用 http_request 获取入口响应。',schema:{type:'object',properties:{asset_id:{type:'integer',minimum:1}},required:['asset_id']}},
];
export async function seedFingerprintTools(service:FingerprintService){for(const d of definitions)await service.pool.query("INSERT INTO tools(key,system,description,schema,agents,kind) VALUES($1,TRUE,$2,$3::jsonb,$4::jsonb,'builtin') ON CONFLICT(key) DO UPDATE SET schema=EXCLUDED.schema,description=EXCLUDED.description",[d.key,d.description,JSON.stringify(d.schema),JSON.stringify(agents)]);}
export function registerFingerprintTools(service:FingerprintService){for(const d of definitions)registerTool({...d,params:{},required:[],execute:async(p,ctx:ToolContext)=>{if(!ctx.taskId)throw new Error('指纹工具需要当前任务上下文');if(d.key==='identify_asset')return service.identify(ctx.taskId,Number(p.asset_id));const result=p.material_id?await service.evidence(ctx.taskId,String(p.material_id)):await service.read(ctx.taskId,p.asset_id?Number(p.asset_id):undefined,p.url?{urls:[new URL(String(p.url)).href]}:ctx.intentId&&!p.asset_id?await service.focus(ctx.taskId,ctx.intentId):undefined);await fingerprintEvent(service.pool,ctx.taskId,'fingerprint_evidence_read',{intent_id:ctx.intentId,tool:d.key,asset_id:p.asset_id,url:p.url,material_id:p.material_id});return result;}});}
