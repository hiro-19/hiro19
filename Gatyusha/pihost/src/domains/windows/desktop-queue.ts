import {WindowsError} from './contracts.ts';

/** FIFO admission within this host; underlying acquire still enforces every lease fence. */
export class DesktopQueue {
 private queues=new Map<number,object[]>();
 async acquire(taskId:number,attempt:()=>Promise<any>,signal?:AbortSignal,waitMs=5000){
  const queue=this.queues.get(taskId)??[],ticket={};this.queues.set(taskId,queue);queue.push(ticket);
  const deadline=Date.now()+Math.max(0,Math.min(30000,waitMs));let message='其他Worker正在等候桌面';
  try{for(;;){
   signal?.throwIfAborted();
   if(queue[0]===ticket){try{return await attempt();}catch(error){if(!(error instanceof WindowsError)||error.code!=='DESKTOP_BUSY')throw error;message=error.message;}}
   if(Date.now()>=deadline)return {ok:true,state:'waiting',reason:'DESKTOP_BUSY',queue_position:queue.indexOf(ticket)+1,retry_after_ms:1000,message,next:'桌面尚未交还，本次未获得操作权；稍后再次windows_session acquire。不能提交exec/action或绕过互斥。'};
   await new Promise<void>((resolve,reject)=>{
    const done=()=>{clearTimeout(timer);signal?.removeEventListener('abort',abort);resolve();},abort=()=>{clearTimeout(timer);signal?.removeEventListener('abort',abort);reject(signal?.reason??new Error('cancelled'));};
    const timer=setTimeout(done,Math.min(200,Math.max(1,deadline-Date.now())));signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();
   });
  }}finally{const index=queue.indexOf(ticket);if(index>=0)queue.splice(index,1);if(!queue.length)this.queues.delete(taskId);}
 }
}
