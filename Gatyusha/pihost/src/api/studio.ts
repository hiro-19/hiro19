import type {IncomingMessage,ServerResponse} from 'node:http';
import type {AppContext} from './server.ts';
import {StudioService} from '../domains/studio/service.ts';
export async function routeStudio(req:IncomingMessage,res:ServerResponse,url:URL,ctx:AppContext,json:(r:ServerResponse,s:number,v:unknown)=>void):Promise<boolean>{
 const match=url.pathname.match(/^\/api\/tasks\/([1-9]\d*)\/studio$/);if(!match)return false;
 if(req.method!=='GET'){json(res,405,{error:'研究室仅提供只读视图'});return true;}
 const id=Number(match[1]);if(!Number.isSafeInteger(id)){json(res,400,{error:'无效任务编号'});return true;}
 const view=await new StudioService(ctx.pool).read(id);json(res,view?200:404,view??{error:'任务不存在'});return true;
}
