import type {Pool} from 'pg';
import {sourceAssetDTO} from '../assets/source-reads.ts';

export function interfaceURL(value:string,base?:string):string {
 const u=new URL(value,base);if(!['http:','https:'].includes(u.protocol))throw new Error('Unsupported interface URL');
 u.search='';u.hash='';return u.href;
}
export function modelInterfaces(rows:Record<string,any>[]){
 const result:Record<string,unknown>[]=[];
 for(const row of rows){
  const doc=row.document??{};let base:string;try{base=doc.servers?.[0]?.url?new URL(doc.servers[0].url,row.target).href:new URL(row.target).origin+"/";}catch{continue;}
  for(const [path,operations] of Object.entries(doc.paths??{}))for(const [method,operation]of Object.entries(operations as object)){
   if(!['get','post','put','patch','delete','head','options','trace'].includes(method))continue;
   try{result.push({method:method.toUpperCase(),url:interfaceURL(path.replace(/^\//,''),base.replace(/\/$/,'')+'/'),operation,system_id:Number(row.system_id),system_name:row.name,modeling_task_id:Number(row.task_id),auth_context:row.auth_context,scope_key:row.scope_key,status:row.status,updated_at:row.updated_at});}catch{/* Relative server definitions without an absolute target remain available in the model document. */}
  }
 }
 return result;
}
/** Read projection only. Observations and model definitions retain their own IDs and provenance. */
export async function businessInterfaces(pool:Pool,p:{task?:number;model?:number;query:string;page:number}){
 const models=(await pool.query(`SELECT DISTINCT ON(r.system_id,r.scope_key) r.task_id,r.system_id,r.scope_key,r.document,r.updated_at,s.name,s.target,s.auth_context,t.status
 FROM business_model_runs r JOIN tasks t ON t.id=r.task_id AND t.deleted_at IS NULL JOIN business_systems s ON s.id=r.system_id
 WHERE ($1::bigint IS NULL OR EXISTS(SELECT 1 FROM task_business_models l WHERE l.task_id=$1 AND l.modeling_task_id=r.task_id)) AND ($2::bigint IS NULL OR r.task_id=$2)
 ORDER BY r.system_id,r.scope_key,r.task_id DESC`,[p.task??null,p.model??null])).rows;
 const definitions=modelInterfaces(models);
 const targets=models.map(m=>{try{return new URL(m.target).origin;}catch{return '';}}).filter(Boolean);
 const sql=`WITH definitions AS(SELECT * FROM jsonb_to_recordset($1::jsonb) AS d(method text,url text,operation jsonb,system_id bigint,system_name text,modeling_task_id bigint,auth_context text,scope_key text,status text,updated_at text)),
 observations AS(SELECT a.*,regexp_replace(a.url,'[?#].*$','') AS canonical_url FROM assets a WHERE a.type='endpoint' AND ($2::bigint IS NULL OR $2=ANY(a.task_ids))
 AND ($3::bigint IS NULL OR EXISTS(SELECT 1 FROM unnest($4::text[]) host WHERE a.url=host OR a.url LIKE host||'/%'))),
 observed AS(SELECT upper(COALESCE(method,'')) AS method,canonical_url AS url,jsonb_agg(to_jsonb(observations) ORDER BY last_seen DESC,id) AS observations,max(last_seen) AS last_seen FROM observations GROUP BY upper(COALESCE(method,'')),canonical_url),
 keys AS(SELECT method,url FROM observed UNION SELECT method,url FROM definitions),
 catalog AS(SELECT k.*,COALESCE(o.observations,'[]'::jsonb) AS observations,o.last_seen,COALESCE((SELECT jsonb_agg(to_jsonb(d)) FROM definitions d WHERE d.method=k.method AND d.url=k.url),'[]'::jsonb) AS models
 FROM keys k LEFT JOIN observed o ON o.method=k.method AND o.url=k.url WHERE $5='' OR k.url ILIKE '%'||$5||'%' OR EXISTS(SELECT 1 FROM definitions d WHERE d.method=k.method AND d.url=k.url AND (d.system_name ILIKE '%'||$5||'%' OR d.operation::text ILIKE '%'||$5||'%')))
 SELECT *,(SELECT count(*)::int FROM catalog) AS total FROM catalog ORDER BY last_seen DESC NULLS LAST,url,method LIMIT 50 OFFSET $6`;
 const rows=(await pool.query(sql,[JSON.stringify(definitions),p.task??null,p.model??null,targets,p.query,(p.page-1)*50])).rows;
 return {items:rows.map(r=>({...r,total:undefined,observations:r.observations.map(sourceAssetDTO)})),total:rows[0]?.total??0,page:p.page,size:50};
}
