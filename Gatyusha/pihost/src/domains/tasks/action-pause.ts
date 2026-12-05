import {AsyncLocalStorage} from 'node:async_hooks';
import {setImmediate as immediate} from 'node:timers/promises';
import type {Pool} from 'pg';

type Action={taskId:number;name:string;active:boolean;epoch:number};
type State={held:boolean;since:number;excluded:number;epoch:number;notice?:string;actions:Set<Action>;waiters:Set<()=>void>;sessions:Set<(prompt:string)=>Promise<void>>};
/** Cooperative task barrier: a request closes admission, never cancels admitted work. */
export class TaskActionPause {
 private states=new Map<number,State>();
 private context=new AsyncLocalStorage<Action>();
 private state(id:number){let s=this.states.get(id);if(!s){s={held:false,since:0,excluded:0,epoch:0,actions:new Set(),waiters:new Set(),sessions:new Set()};this.states.set(id,s);}return s;}
 held(id:number){return this.states.get(id)?.held===true;}
 hasSessions(id:number){return !!this.states.get(id)?.sessions.size;}
 notice(id:number){return this.states.get(id)?.notice;}
 inAction(id:number){const a=this.context.getStore();return a?.taskId===id&&a.active;}
 staleAction(id:number){const a=this.context.getStore();return a?.active&&a.taskId===id&&a.epoch<this.state(id).epoch;}
 /** A tool returning a background handle has not finished its underlying work. */
 track<T>(id:number|undefined,name:string,promise:Promise<T>):Promise<T>{
  if(!id)return promise;const s=this.state(id),a:Action={taskId:id,name,active:true,epoch:s.epoch};s.actions.add(a);
  void promise.then(()=>{a.active=false;s.actions.delete(a);},()=>{a.active=false;s.actions.delete(a);});return promise;
 }
 hold(ids:number[]){for(const id of ids){const s=this.state(id);if(!s.held){s.held=true;s.since=Date.now();}}}
 release(id:number){const s=this.states.get(id);if(!s?.held)return;s.excluded+=Date.now()-s.since;s.held=false;for(const wake of [...s.waiters])wake();}
 clock(id:number){const s=this.states.get(id);return Date.now()-(s?.excluded??0)-(s?.held?Date.now()-s.since:0);}
 pending(ids:number[]){return ids.flatMap(id=>[...(this.states.get(id)?.actions??[])].map(a=>({task_id:id,action:a.name})));}
 async wait(id:number,signal?:AbortSignal):Promise<void>{
  signal?.throwIfAborted();
  if(this.inAction(id))return;
  while(this.held(id)){
   await new Promise<void>((resolve,reject)=>{
    const s=this.state(id),done=()=>{s.waiters.delete(done);signal?.removeEventListener('abort',aborted);resolve();},aborted=()=>{s.waiters.delete(done);signal?.removeEventListener('abort',aborted);reject(signal?.reason??new Error('aborted'));};
    s.waiters.add(done);signal?.addEventListener('abort',aborted,{once:true});if(signal?.aborted)aborted();else if(!s.held)done();
   });
  }
 }
 async run<T>(id:number|undefined,name:string,signal:AbortSignal|undefined,fn:()=>Promise<T>):Promise<T>{
  if(!id)return fn();
  if(this.inAction(id)){signal?.throwIfAborted();return fn();}
  const epoch=this.state(id).epoch;
  // Recheck after every await: a takeover can win between a wake and admission.
  do{await this.wait(id,signal);}while(this.held(id));
  signal?.throwIfAborted();const s=this.state(id),a:Action={taskId:id,name,active:true,epoch};s.actions.add(a);
  try{return await this.context.run(a,fn);}finally{a.active=false;s.actions.delete(a);}
 }
 async drained(ids:number[]){await immediate();return this.pending(ids).length===0;}
 register(id:number,notify:(prompt:string)=>Promise<void>){const s=this.state(id);s.sessions.add(notify);return()=>s.sessions.delete(notify);}
 async notify(id:number,prompt:string){const s=this.state(id);s.notice=prompt;s.epoch++;await Promise.all([...s.sessions].map(fn=>fn(prompt)));}
 async restore(pool:Pool){
  const rows=(await pool.query("SELECT task_id,paused_children FROM android_login_assistance WHERE state IN('pausing','active','resuming')")).rows;
  for(const row of rows)this.hold([Number(row.task_id),...row.paused_children.map((v:{id:string})=>Number(v.id))]);
 }
}
const gates=new WeakMap<Pool,TaskActionPause>();
export function taskActions(pool:Pool){let gate=gates.get(pool);if(!gate){gate=new TaskActionPause();gates.set(pool,gate);}return gate;}
