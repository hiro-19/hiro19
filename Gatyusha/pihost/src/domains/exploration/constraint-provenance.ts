import type {PoolClient} from 'pg';

export interface ConstraintSource {kind:'user'|'system'|'legacy';reference:string;quote:string}
const normalize=(value:string)=>value.normalize('NFKC').trim().replace(/\s+/g,' ');
/** Only host-owned manual/system callers can create unquoted restrictions.
 * Agent extraction preserves the source's wording instead of adding a rule. */
export async function constraintSource(db:Pick<PoolClient,'query'>,taskId:number,text:string,origin:string,raw:unknown):Promise<ConstraintSource>{
 if(origin==='human')return {kind:'user',reference:'manual',quote:text};
 if(origin==='system')return {kind:'system',reference:'host_policy',quote:text};
 if(!raw||typeof raw!=='object'||Array.isArray(raw))throw new Error('Agent约束必须提供source引用用户原文；模型推断请记录为inferred事实，不得登记为硬约束');
 const source=raw as Record<string,unknown>;
 if(source.kind!=='user'||typeof source.reference!=='string'||typeof source.quote!=='string')throw new Error('Agent只能提取user来源约束，需要source.kind=user、reference及quote；不能自行声明system策略');
 const quote=source.quote.trim(),reference=source.reference.trim();
 if(!quote||quote.length>10000||normalize(text)!==normalize(quote))throw new Error('约束text必须保留source.quote原文；不得将推断、改写或扩大后的限制登记为用户要求');
 let input:string|undefined;
 if(reference==='task.original_request'||reference==='task.goal'||reference==='task.description'){
  const row=(await db.query('SELECT goal,description,original_request FROM tasks WHERE id=$1 AND deleted_at IS NULL',[taskId])).rows[0];
  if(row?.original_request?.kind==='agent')throw new Error('模型生成的任务定义不是用户原话，不能作为硬用户约束来源');
  if(reference!=='task.original_request'&&['conversation','inherited'].includes(row?.original_request?.kind))throw new Error('Auto重写的goal/description不是用户原话；请引用task.original_request及其中的原文');
  input=reference==='task.original_request'?row?.original_request?.text:row?.[reference==='task.goal'?'goal':'description'];
 }else if(/^activity:[1-9]\d*$/.test(reference)){
  const row=(await db.query("SELECT a.detail,a.summary FROM activity a JOIN tasks t ON t.exploration_id=a.exploration_id WHERE t.id=$1 AND a.id=$2 AND a.kind='user'",[taskId,Number(reference.slice(9))])).rows[0];
  input=typeof row?.detail==='string'&&row.detail.trim()?row.detail:typeof row?.summary==='string'?row.summary:undefined;
  if(input){try{const parsed=JSON.parse(input);if(typeof parsed?.text==='string')input=parsed.text;}catch{/* Plain text user activities are valid sources. */}}
 }else throw new Error('source.reference须为task.original_request、直接任务输入或本任务activity:<用户消息ID>');
 if(typeof input!=='string'||!normalize(input).includes(normalize(quote)))throw new Error('source.quote未出现在所引用的本任务用户输入中');
 return {kind:'user',reference,quote};
}
