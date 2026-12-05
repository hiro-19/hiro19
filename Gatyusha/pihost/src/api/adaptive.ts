import type {IncomingMessage,ServerResponse} from 'node:http';
import type {AppContext} from './server.ts';
import {AdaptiveOrchestration} from '../domains/tasks/adaptive.ts';
export async function routeAdaptive(req:IncomingMessage,res:ServerResponse,url:URL,ctx:AppContext,json:(res:ServerResponse,status:number,value:unknown)=>void){
 const task=/^\/api\/tasks\/([1-9][0-9]*)\/orchestration$/.exec(url.pathname),finding=/^\/api\/exploration\/findings\/([1-9][0-9]*)\/verification$/.exec(url.pathname);
 if(!task&&!finding)return false;if(req.method!=='GET'){json(res,405,{error:'method not allowed'});return true;}
 if(task){
  const id=Number(task[1]);if(!(await ctx.pool.query('SELECT 1 FROM tasks WHERE id=$1 AND deleted_at IS NULL',[id])).rowCount){json(res,404,{error:'task not found'});return true;}
  json(res,200,await new AdaptiveOrchestration(ctx.pool).state(id));
 }else{
  const f=(await ctx.pool.query('SELECT id,task_id,verification_status,evidence_version FROM findings WHERE id=$1',[finding![1]])).rows[0];if(!f){json(res,404,{error:'finding not found'});return true;}
  const history=(await ctx.pool.query('SELECT id,evidence_version,source_intent_id,review_intent_id,state,summary,proof_ids,created_at,finished_at FROM finding_verifications WHERE finding_id=$1 ORDER BY id DESC LIMIT 30',[f.id])).rows;
  json(res,200,{status:f.verification_status,evidence_version:Number(f.evidence_version),history});
 }return true;
}
