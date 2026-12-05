function stable(value:any):any{
 if(Array.isArray(value))return value.map(stable).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
 if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).filter(([k])=>!['revision','planner_revision','observed_at','observation_ids','jobs','orchestration','gaps','omitted','omitted_groups'].includes(k)).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>[k,stable(v)]));
 return value;
}
export class KnowledgeInbox{
 private known=new Map<string,string>();private pending=new Map<string,{text:string;delivered:()=>Promise<unknown>}>();
 seed(channel:string,value:unknown){this.known.set(channel,JSON.stringify(stable(value)));}
 offer(channel:string,value:unknown,text:string,delivered:()=>Promise<unknown>){
  const hash=JSON.stringify(stable(value));if(this.known.get(channel)===hash)return false;
  this.known.set(channel,hash);this.pending.set(channel,{text,delivered});return true;
 }
 /** Called only at a real tool boundary. Background updates never create a new turn. */
 async flush(send:(text:string)=>Promise<void>){const batch=[...this.pending.values()];this.pending.clear();for(const item of batch){await send(item.text);await item.delivered();}}
}
