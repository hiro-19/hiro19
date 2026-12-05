/** Primary task budget shared by ordinary runs, chat turns and wrap-up; modeling is independent.
 * Re-entrant leases count a task once; the final lease releases its resources. */
export const DEFAULT_TASK_CONCURRENCY = 3;
export function validTaskConcurrency(value: unknown): boolean {
 const n=typeof value==='number'?value:typeof value==='string'&&value.trim()?Number(value):NaN;
 return Number.isSafeInteger(n)&&n>=1;
}
export function taskConcurrencyLimit(value: unknown): number {
 return validTaskConcurrency(value)?Number(value):DEFAULT_TASK_CONCURRENCY;
}
export class TaskSlots {
 private leases=new Map<number,number>();
 private waiters:{id:number;signal:AbortSignal;resolve:(release:()=>void)=>void;reject:(e:unknown)=>void;cancel:()=>void}[]=[];
 constructor(private limit:()=>number=()=>DEFAULT_TASK_CONCURRENCY,private changed:()=>void=()=>{}){}
 get size(){return this.leases.size;}
 get ids(){return [...this.leases.keys()];}
 get capacity(){return taskConcurrencyLimit(this.limit());}
 /** Admit waiting sessions after a limit increase; existing leases survive reductions. */
 refresh(){this.pump();this.changed();}
 tryAcquire(id:number):(()=>void)|null {
  if(!this.leases.has(id)&&this.size>=this.capacity)return null;
  this.leases.set(id,(this.leases.get(id)??0)+1);let released=false;
  return ()=>{if(released)return;released=true;const n=(this.leases.get(id)??1)-1;if(n)this.leases.set(id,n);else this.leases.delete(id);this.pump();this.changed();};
 }
 acquire(id:number,signal:AbortSignal):Promise<()=>void>{
  if(signal.aborted)return Promise.reject(signal.reason??new Error('已取消'));
  const release=this.tryAcquire(id);if(release)return Promise.resolve(release);
  return new Promise((resolve,reject)=>{const waiter={id,signal,resolve,reject,cancel:()=>{this.waiters=this.waiters.filter(w=>w!==waiter);reject(signal.reason??new Error('已取消'));}};this.waiters.push(waiter);signal.addEventListener('abort',waiter.cancel,{once:true});});
 }
 private pump(){while(this.waiters.length&&this.size<this.capacity){const w=this.waiters.shift()!;w.signal.removeEventListener('abort',w.cancel);if(w.signal.aborted){w.reject(w.signal.reason);continue;}w.resolve(this.tryAcquire(w.id)!);}}
}
