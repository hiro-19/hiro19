import {constants} from 'node:fs';
import {open,realpath,readdir,stat} from 'node:fs/promises';
import path from 'node:path';
import {WindowsError} from './contracts.ts';

export interface TaskPackageInput {path?:string;latest?:boolean;device_id?:string;sha256?:string}
export async function taskPackage(dataDir:string,taskId:number,input:TaskPackageInput){
  const root=await realpath(path.join(dataDir,'workspace','tasks',String(taskId))).catch(()=>{throw new WindowsError('PACKAGE_NOT_FOUND','当前任务没有样本目录，请先用download_file下载样本',404);});
  let source=input.path;
  if(source&&input.latest)throw new WindowsError('INVALID_ARGUMENT','path与latest不能同时提供',400);
  if(!source&&input.latest){
    const candidates:{path:string;mtime:number}[]=[];
    for(const sub of ['uploads','downloads'])for(const item of await readdir(path.join(root,sub),{withFileTypes:true}).catch(()=>[])){
      if(item.isFile()&&/\.(exe|msi|zip)$/i.test(item.name)){
        const file=path.join(sub,item.name);candidates.push({path:file,mtime:(await stat(path.join(root,file))).mtimeMs});
      }
    }
    candidates.sort((a,b)=>b.mtime-a.mtime||a.path.localeCompare(b.path));source=candidates[0]?.path;
  }
  if(!source)throw new WindowsError('PACKAGE_NOT_FOUND','请提供当前任务EXE/MSI/ZIP的path，或先下载样本后使用latest:true',404);
  const full=await realpath(path.resolve(root,source)).catch(()=>{throw new WindowsError('PACKAGE_NOT_FOUND','任务样本不存在',404);});
  if(!full.startsWith(root+path.sep))throw new WindowsError('INVALID_PACKAGE','样本不能超出当前任务目录',400);
  if(!/\.(exe|msi|zip)$/i.test(source))throw new WindowsError('INVALID_PACKAGE','仅支持EXE、MSI或ZIP样本',400);
  const file=await open(full,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const info=await file.stat();if(!info.isFile()||!info.size||info.size>300*1024*1024)throw new WindowsError('INVALID_PACKAGE','样本须为非空普通文件，最大300MiB',400);
    const bytes=await file.readFile();return{name:path.basename(source),bytes,path:path.relative(root,full)};
  }finally{await file.close();}
}
