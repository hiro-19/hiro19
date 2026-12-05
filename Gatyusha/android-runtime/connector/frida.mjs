import {spawn} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {createInterface} from 'node:readline';
import path from 'node:path';
const failure=(code,message=code)=>Object.assign(new Error(message),{code});
export async function pidIdentity(pid){try{const stat=await readFile('/proc/'+pid+'/stat','utf8');return stat.slice(stat.lastIndexOf(')')+2).split(' ')[19];}catch{return null;}}
export async function stopOldHelper(record){
 if(!record)return;
 if(process.platform!=='linux')throw failure('CLEANUP_PENDING','重新启动的非Linux连接器需先手动停止旧Frida辅助进程');
 const current=await pidIdentity(record.pid);if(!current)return;
 if(current!==record.identity)throw failure('CLEANUP_PENDING','Frida辅助进程PID已被复用');
 try{process.kill(record.pid,'SIGTERM');}catch(e){if(e.code==='ESRCH')return;throw e;}
 for(let i=0;i<50;i++){if(await pidIdentity(record.pid)!==record.identity)return;await new Promise(r=>setTimeout(r,100));}
 throw failure('CLEANUP_PENDING','Frida辅助进程尚未停止');
}
export class FridaHelper {
 constructor(serial,python='python3',env=process.env){
  this.pending=new Map();this.sequence=0;this.ready=new Promise((resolve,reject)=>{this.resolveReady=resolve;this.rejectReady=reject;});
  this.child=spawn(python,['-u',path.join(import.meta.dirname,'frida-helper.py'),serial],{stdio:['pipe','pipe','pipe'],env});
  this.closed=new Promise(resolve=>{this.child.once('exit',()=>resolve(true));this.child.once('error',()=>resolve(true));});
  let errors='';this.child.stderr.on('data',b=>{errors=(errors+b).slice(-4000);});
  this.lines=createInterface({input:this.child.stdout});this.lines.on('line',line=>{
   if(line.length>4*1024*1024){this.child.kill();return;}
   try{const value=JSON.parse(line);if('ready'in value){if(value.ready)this.resolveReady(value);else this.rejectReady(failure(value.reason));return;}const p=this.pending.get(value.id);if(p){this.pending.delete(value.id);clearTimeout(p.timer);p.resolve(value.result);}}catch{}
  });
  const close=error=>{this.rejectReady(error);for(const p of this.pending.values()){clearTimeout(p.timer);p.reject(error);}this.pending.clear();};
  this.child.once('error',e=>close(failure('FRIDA_PYTHON_UNAVAILABLE',e.message)));
  this.child.once('exit',()=>close(failure('FRIDA_HELPER_EXITED',errors||'Frida辅助进程已结束')));
  this.ready.catch(()=>{});
 }
 async record(){return{pid:this.child.pid,identity:await pidIdentity(this.child.pid)};}
 async request(params,signal){
  await Promise.race([this.ready,new Promise((_,reject)=>{const t=setTimeout(()=>reject(failure('FRIDA_UNAVAILABLE','Frida设备握手超时')),10000);t.unref();})]);
  signal?.throwIfAborted();const id=++this.sequence;
  return new Promise((resolve,reject)=>{
   const done=()=>{this.pending.delete(id);signal?.removeEventListener('abort',abort);};
   const timer=setTimeout(()=>{done();reject(failure('UNKNOWN_OUTCOME','Frida动作超时，不能重复加载未知脚本'));},20000);
   const abort=()=>{clearTimeout(timer);done();reject(failure('CANCELLED'));};signal?.addEventListener('abort',abort,{once:true});
   this.pending.set(id,{resolve:v=>{done();resolve(v);},reject:e=>{done();reject(e);},timer});
   this.child.stdin.write(JSON.stringify({id,params})+'\n',e=>{if(e){clearTimeout(timer);done();reject(e);}});
  });
 }
 async close(){
  const wait=async()=>Promise.race([this.closed,new Promise(resolve=>{const t=setTimeout(()=>resolve(false),5000);t.unref();})]);
  try{
   const r=await this.request({action:'close'});if(!r.ok)throw failure('CLEANUP_PENDING',r.detail);
   this.child.stdin.end();if(!await wait()){this.child.kill('SIGTERM');if(!await wait())throw failure('CLEANUP_PENDING','Frida辅助进程尚未退出');}
  }finally{this.lines.close();}
 }
}
