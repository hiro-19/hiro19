import {randomUUID,createHash} from 'node:crypto';
import {mkdir,readFile,writeFile,realpath,open,rename,unlink} from 'node:fs/promises';
import {constants} from 'node:fs';
import path from 'node:path';
import type {Pool} from 'pg';
import {AndroidError} from './errors.ts';
import {uuid} from './contracts.ts';

export const MAX_ANDROID_ARTIFACT=12*1024*1024;
export function imageSize(bytes:Buffer):{width:number;height:number}{
 if(bytes.length<33||!bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))||bytes.toString('ascii',12,16)!=='IHDR')throw new AndroidError('INVALID_ARGUMENT','无效PNG图像',422);
 const width=bytes.readUInt32BE(16),height=bytes.readUInt32BE(20);
 if(!width||!height||width>8192||height>8192||width*height>33554432)throw new AndroidError('INVALID_ARGUMENT','图像尺寸超限',413);
 return{width,height};
}
export async function workspaceFile(root:string,relative:string,maxBytes=512*1024*1024):Promise<{bytes:Buffer;path:string}>{
 if(!relative||path.isAbsolute(relative))throw new AndroidError('INVALID_ARGUMENT','使用任务上传文件的相对路径',400);
 const base=await realpath(root);const full=await realpath(path.resolve(base,relative)).catch(()=>{throw new AndroidError('ARTIFACT_NOT_FOUND','任务文件不存在',404);});
 if(!full.startsWith(base+path.sep))throw new AndroidError('INVALID_ARGUMENT','文件不能超出当前任务目录',400);
 const fh=await open(full,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{const st=await fh.stat();if(!st.isFile()||st.size>maxBytes)throw new AndroidError('INVALID_ARGUMENT','文件类型无效或文件过大',413);return{bytes:await fh.readFile(),path:full};}finally{await fh.close();}
}
export class AndroidArtifacts {
 readonly root:string;
 constructor(readonly pool:Pool,dataDir:string){this.root=path.resolve(dataDir,'android/artifacts');}
 async put(input:{taskId:number;intentId:number;sessionId?:string;deviceId?:string;runtimeGeneration?:number;operationId?:string;kind:string;mime:string;metadata?:unknown},bytes:Buffer):Promise<Record<string,any>>{
  const max=input.kind==='apk'?512*1024*1024:MAX_ANDROID_ARTIFACT;
  if(!bytes.length||bytes.length>max)throw new AndroidError('INVALID_ARGUMENT','产物为空或超过大小限制',413);
  const id=randomUUID(),sha=createHash('sha256').update(bytes).digest('hex');
  const metadata=input.mime==='image/png'?{...(input.metadata as object??{}),...imageSize(bytes)}:input.metadata??{};
  await mkdir(this.root,{recursive:true,mode:0o700});const file=path.join(this.root,id),tmp=file+'.tmp';
  await writeFile(tmp,bytes,{mode:0o600,flag:'wx'});await rename(tmp,file);
  const r=(await this.pool.query(`INSERT INTO android_artifacts(id,task_id,intent_id,session_id,device_id,runtime_generation,operation_id,kind,mime,path,sha256,size,metadata)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb) ON CONFLICT DO NOTHING RETURNING *`,[id,input.taskId,input.intentId,input.sessionId??null,input.deviceId??null,input.runtimeGeneration??null,input.operationId??null,input.kind,input.mime,file,sha,bytes.length,JSON.stringify(metadata)])).rows[0];
  if(r)return this.dto(r);
  await unlink(file);const existing=(await this.pool.query("SELECT * FROM android_artifacts WHERE task_id=$1 AND sha256=$2 AND kind='apk'",[input.taskId,sha])).rows[0];
  if(!existing)throw new AndroidError('IDEMPOTENCY_CONFLICT','产物写入冲突',409);return this.dto(existing);
 }
 dto(r:Record<string,any>):Record<string,any>{return{id:r.id,task_id:String(r.task_id),intent_id:String(r.intent_id),session_id:r.session_id,device_id:r.device_id,kind:r.kind,mime:r.mime,sha256:r.sha256,size:Number(r.size),metadata:r.metadata,url:'/api/android/artifacts/'+r.id,created_at:r.created_at};}
 async get(id:string,taskId?:number):Promise<Record<string,any>>{
  if(!uuid(id))throw new AndroidError('ARTIFACT_NOT_FOUND','无效产物',404);
  const r=(await this.pool.query('SELECT * FROM android_artifacts WHERE id=$1 AND ($2::bigint IS NULL OR task_id=$2)',[id,taskId??null])).rows[0];
  if(!r)throw new AndroidError('ARTIFACT_NOT_FOUND','该任务的产物不存在',404);return r;
 }
 async bytes(id:string,taskId?:number):Promise<Buffer>{const r=await this.get(id,taskId);const bytes=await readFile(r.path);if(createHash('sha256').update(bytes).digest('hex')!==r.sha256)throw new AndroidError('ARTIFACT_NOT_FOUND','产物完整性校验失败',500);return bytes;}
}
