import {parseFreescopeInput} from '../domains/tasks/freescope.ts';
import type {IncomingMessage,ServerResponse} from 'node:http';
import type {Pool} from 'pg';
import {readObject} from './json-body.ts';
import {validateAssetRule} from '../domains/assets/asset-match.ts';

const dto=(r:Record<string,any>)=>({...r,id:Number(r.id),description:r.description??'',goal:r.goal??'',category_id:r.category_id==null?null:Number(r.category_id),intercept_rules:Array.isArray(r.intercept_rules)?r.intercept_rules:[]});
function fields(body:Record<string,unknown>,partial=false){
 const policy=parseFreescopeInput(body);
 const out:Record<string,unknown>={...(!partial?{freescope:false,freescope_options:{}}:{}),...policy};
 for(const key of ['name','description','goal','category']){
  if(partial&&body[key]===undefined)continue;
  if(body[key]!=null&&typeof body[key]!=='string')throw new Error(key+' 必须是字符串');
  out[key]=String(body[key]??'');
 }
 if(out.name!==undefined){out.name=String(out.name).trim();if(!out.name)throw new Error('name 不能为空');}
 if(!partial||body.category_id!==undefined){
  const id=body.category_id;
  if(id!=null&&(!Number.isSafeInteger(id)||Number(id)<=0))throw new Error('分类编号无效');
  out.category_id=id??null;
 }
 if(!partial||body.intercept_rules!==undefined){
  const rules=body.intercept_rules??[];
  if(!Array.isArray(rules)||rules.length>100)throw new Error('模板规则必须是最多 100 项的数组');
  out.intercept_rules=rules.map(rule=>{
   if(!rule||typeof rule!=='object'||Array.isArray(rule))throw new Error('模板规则必须是规则对象');
   const error=validateAssetRule(rule,true);if(error)throw new Error(error);
   return {action:rule.action??'block',kind:rule.kind,pattern:rule.pattern,note:rule.note??'',enabled:rule.enabled!==false};
  });
 }
 return out;
}
export async function routeTaskTemplates(req:IncomingMessage,res:ServerResponse,url:URL,pool:Pool,json:(r:ServerResponse,s:number,v:unknown)=>void):Promise<boolean>{
 if(!/^\/api\/task-templates(?:\/\d+)?$/.test(url.pathname))return false;
 const id=url.pathname.match(/\/(\d+)$/)?.[1];
 try{
  if(!id&&req.method==='GET'){const r=await pool.query('SELECT * FROM task_templates ORDER BY id');json(res,200,{templates:r.rows.map(dto)});return true;}
  if(!id&&req.method==='POST'){
   const p=fields(await readObject(req,65536));
   const r=await pool.query('INSERT INTO task_templates(name,description,goal,category,category_id,intercept_rules,freescope,freescope_options) VALUES($1,$2,$3,$4,$5,$6::jsonb,$7,$8::jsonb) ON CONFLICT(name) DO UPDATE SET description=EXCLUDED.description,goal=EXCLUDED.goal,category=EXCLUDED.category,category_id=EXCLUDED.category_id,intercept_rules=EXCLUDED.intercept_rules,freescope=EXCLUDED.freescope,freescope_options=EXCLUDED.freescope_options,updated_at=now() RETURNING *',[p.name,p.description,p.goal,p.category,p.category_id,JSON.stringify(p.intercept_rules),p.freescope,JSON.stringify(p.freescope_options)]);
   json(res,200,dto(r.rows[0]));return true;
  }
  if(id&&req.method==='PATCH'){
   const p=fields(await readObject(req,65536),true),keys=Object.keys(p);
   if(!keys.length)throw new Error('没有可更新的模板字段');
   const values=keys.map(k=>['intercept_rules','freescope_options'].includes(k)?JSON.stringify(p[k]):p[k]);
   const set=keys.map((k,i)=>k+'=$'+(i+2)+(['intercept_rules','freescope_options'].includes(k)?'::jsonb':'')).join(',');
   const r=await pool.query('UPDATE task_templates SET '+set+',updated_at=now() WHERE id=$1 RETURNING *',[id,...values]);
   json(res,r.rowCount?200:404,r.rowCount?dto(r.rows[0]):{error:'模板不存在'});return true;
  }
  if(id&&req.method==='DELETE'){
   const r=await pool.query('DELETE FROM task_templates WHERE id=$1',[id]);json(res,r.rowCount?200:404,r.rowCount?{deleted:Number(id),status:'ok'}:{error:'模板不存在'});return true;
  }
  json(res,405,{error:'不支持的操作'});
 }catch(error){
  const e=error as Error&{code?:string};
  json(res,e.code==='23505'?409:400,{error:e.code==='23505'?'模板名称已存在':e.code==='23503'?'模板分类不存在':e.message});
 }
 return true;
}
