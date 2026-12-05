import {mkdir,readFile,open,rename,unlink} from 'node:fs/promises';
import path from 'node:path';

export async function atomicJson(file,value){
 await mkdir(path.dirname(file),{recursive:true,mode:0o700});const tmp=file+'.'+process.pid+'.tmp';
 const f=await open(tmp,'w',0o600);try{await f.writeFile(JSON.stringify(value,null,2));await f.sync();}finally{await f.close();}
 await rename(tmp,file);
}
export async function readJson(file,fallback){try{return JSON.parse(await readFile(file,'utf8'));}catch(e){if(e.code==='ENOENT')return fallback;throw new Error('状态文件损坏，请保留现场并运行doctor：'+file);}}
export class StateStore {
 constructor(file,value){this.file=file;this.value=value;this.tail=Promise.resolve();}
 static async load(file){return new StateStore(file,await readJson(file,{version:2,devices:{},operations:{},sessions:{}}));}
 save(){const value=JSON.stringify(this.value);const next=this.tail.catch(()=>{}).then(()=>atomicJson(this.file,JSON.parse(value)));this.tail=next;return next;}
}
export async function acquireProcessLock(file){
 await mkdir(path.dirname(file),{recursive:true,mode:0o700});
 for(let i=0;i<2;i++){
  try{const f=await open(file,'wx',0o600);await f.writeFile(String(process.pid));await f.close();return async()=>{await unlink(file).catch(()=>{});};}
  catch(e){if(e.code!=='EEXIST')throw e;const pid=Number(await readFile(file,'utf8'));let alive=true;try{process.kill(pid,0);}catch(err){if(err.code==='ESRCH')alive=false;}if(alive)throw new Error('已有连接器进程运行（PID '+pid+'）');await unlink(file);}
 }throw new Error('无法锁定连接器状态目录');
}
