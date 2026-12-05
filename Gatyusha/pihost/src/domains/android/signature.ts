import path from 'node:path';
import {homedir} from 'node:os';
import {access,readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {AndroidError} from './errors.ts';
const exec=promisify(execFile);
const library=()=>process.env.ANDROID_APKSIG_JAR??path.join(homedir(),'.local/share/gatyusha-agent/android-tools/apksig-8.7.3.jar');
export async function signatureAvailable():Promise<boolean>{
 try{await exec(process.env.ANDROID_APKSIGNER??'apksigner',['version'],{timeout:5000});return true;}catch{}
 try{await access(library());await exec(process.env.ANDROID_JAVA??'java',['-version'],{timeout:5000});return true;}catch{return false;}
}
export async function verifySignature(file:string):Promise<Record<string,any>>{
 try{
  const {stdout}=await exec(process.env.ANDROID_APKSIGNER??'apksigner',['verify','--verbose','--print-certs',file],{timeout:60000,maxBuffer:1024*1024});
  const certificates=[...stdout.matchAll(/certificate SHA-256 digest:\s*([a-f0-9:]+)/gi)].map(m=>m[1]!.replace(/:/g,'').toLowerCase());
  if(!certificates.length)throw new AndroidError('APK_INVALID','签名工具未返回可信证书',422);return{state:'verified',certificates,verifier:'apksigner'};
 }catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw new AndroidError('APK_INVALID','APK签名验证失败',422);}
 let jar:Buffer;try{jar=await readFile(library());}catch{return{state:'unavailable',reason:'APK_TOOL_UNAVAILABLE',certificates:[]};}
 if(!process.env.ANDROID_APKSIG_JAR&&createHash('sha256').update(jar).digest('hex')!=='c070ed1394629d74641aa0906f60b2ffa1ee77e6366a1f93437f59717b1aeb89')throw new AndroidError('APK_TOOL_UNAVAILABLE','签名验证库完整性校验失败',503);
 const source=path.resolve(import.meta.dirname,'../../../../android-runtime/verifier/VerifyApk.java');
 try{
  const {stdout}=await exec(process.env.ANDROID_JAVA??'java',['-Xmx128m','-XX:ActiveProcessorCount=2','--class-path',library(),source,file],{timeout:60000,maxBuffer:1024*1024});const r=JSON.parse(stdout);
  if(!r.verified||!Array.isArray(r.certificates)||!r.certificates.length)throw new AndroidError('APK_INVALID','APK签名无效',422,{errors:r.errors});return{state:'verified',certificates:r.certificates,verifier:'apksig-8.7.3',schemes:{v1:r.v1,v2:r.v2,v3:r.v3}};
 }catch(e){if(e instanceof AndroidError)throw e;if((e as NodeJS.ErrnoException).code==='ENOENT')return{state:'unavailable',reason:'JAVA_UNAVAILABLE',certificates:[]};throw new AndroidError('APK_INVALID','签名验证未完成',422,{detail:String(e).slice(0,1000)});}
}
