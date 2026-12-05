import {createHash} from 'node:crypto';
import {unzipSync} from 'fflate';
import {AndroidError} from './errors.ts';
import {workspaceFile} from './artifacts.ts';
import {verifySignature} from './signature.ts';
const bad=(msg:string):never=>{throw new AndroidError('APK_INVALID',msg,422);};
interface Element {name:string;attrs:Record<string,string|number|boolean>;end?:boolean}
const ANDROID_NS='http://schemas.android.com/apk/res/android';
const ATTRS:Record<number,string>={0x01010003:'name',0x0101000e:'enabled',0x0101000f:'debuggable',0x01010010:'exported',0x0101021b:'versionCode',0x0101021c:'versionName',0x0101020c:'minSdkVersion',0x01010270:'targetSdkVersion',0x01010280:'allowBackup',0x01010202:'targetActivity'};
function stringPool(b:Buffer,base:number,size:number):string[]{
 const count=b.readUInt32LE(base+8),flags=b.readUInt32LE(base+16),start=b.readUInt32LE(base+20),header=b.readUInt16LE(base+2);if(count>100000||start>size)bad('Manifest字符串池损坏');
 const values:string[]=[];
 for(let i=0;i<count;i++){
  let p=base+start+b.readUInt32LE(base+header+i*4);if(p>=base+size)bad('Manifest字符串偏移越界');
  const len8=()=>{let v=b[p++]!;if(v&128)v=((v&127)<<8)|b[p++]!;return v;};
  const len16=()=>{let v=b.readUInt16LE(p);p+=2;if(v&32768){v=((v&32767)<<16)|b.readUInt16LE(p);p+=2;}return v;};
  if(flags&256){len8();const n=len8();if(p+n>base+size)bad('Manifest字符串越界');values.push(b.toString('utf8',p,p+n));}
  else{const n=len16();if(p+n*2>base+size)bad('Manifest字符串越界');values.push(b.toString('utf16le',p,p+n*2));}
 }
 return values;
}
export function parseBinaryManifest(b:Buffer):Record<string,any>{
 try{
  if(b.length<8||b.readUInt16LE(0)!==3||b.readUInt32LE(4)!==b.length)bad('AndroidManifest.xml不是有效的编译Manifest');
  let strings:string[]=[],resources:number[]=[];const elements:Element[]=[];
  for(let p=b.readUInt16LE(2);p<b.length;){
   if(p+8>b.length)bad('Manifest截断');const type=b.readUInt16LE(p),header=b.readUInt16LE(p+2),size=b.readUInt32LE(p+4);
   if(header<8||size<header||p+size>b.length)bad('Manifest块大小错误');
   if(type===1)strings=stringPool(b,p,size);
   if(type===0x180){if(header!==8||(size-8)%4)bad('Manifest资源表损坏');resources=[];for(let q=p+8;q<p+size;q+=4)resources.push(b.readUInt32LE(q));}
   if(type===0x102){
    if(size<36)bad('Manifest节点损坏');const name=strings[b.readUInt32LE(p+20)];if(!name)bad('Manifest节点名称损坏');
    const off=p+16+b.readUInt16LE(p+24),stride=b.readUInt16LE(p+26),count=b.readUInt16LE(p+28);if(stride<20||off+stride*count>p+size)bad('Manifest属性损坏');
    const attrs:Element['attrs']={};
    for(let j=0;j<count;j++){
     const a=off+j*stride,ns=b.readUInt32LE(a),ki=b.readUInt32LE(a+4),raw=b.readUInt32LE(a+8),t=b[a+15],v=b.readUInt32LE(a+16);
     const k=ns===0xffffffff?(['package','split'].includes(strings[ki]??'')?strings[ki]:undefined):strings[ns]===ANDROID_NS?ATTRS[resources[ki]??0]:undefined;if(!k)continue;
     if(k in attrs)bad('Manifest关键属性重复');
     attrs[k]=raw!==0xffffffff?strings[raw]??'':t===3?strings[v]??'':t===0x12?v!==0:v;
    }elements.push({name:name!,attrs});
   }
   if(type===0x103)elements.push({name:strings[b.readUInt32LE(p+20)]??'',attrs:{},end:true});p+=size;
  }
  const manifest=elements.find(e=>!e.end&&e.name==='manifest');const pkg=String(manifest?.attrs.package??'');if(!/^[A-Za-z][A-Za-z0-9_]*(?:[.][A-Za-z][A-Za-z0-9_]*)+$/.test(pkg))bad('APK包名无效');
  const sdk=elements.find(e=>!e.end&&e.name==='uses-sdk')?.attrs??{};const app=elements.find(e=>!e.end&&e.name==='application')?.attrs??{};
  const components:Record<string,any>[]=[],permissions:string[]=[];let current:Record<string,any>|undefined;let depth=0,componentDepth=-1;let filter:{main:boolean;launcher:boolean}|undefined;
  for(const e of elements){
   if(e.end){if(e.name==='intent-filter'){if(current&&filter?.main&&filter.launcher)current.launcher=true;filter=undefined;}if(depth===componentDepth){current=undefined;componentDepth=-1;}depth--;continue;}
   depth++;
   if(['activity','activity-alias','service','receiver','provider'].includes(e.name)){
    const name=String(e.attrs.name??'');current={type:e.name,name:name.startsWith('.')?pkg+name:name.includes('.')?name:pkg+'.'+name,exported:e.attrs.exported??null,enabled:e.attrs.enabled!==false,target_activity:e.attrs.targetActivity??null,launcher:false};componentDepth=depth;components.push(current);
   }
   if(e.name==='uses-permission'&&e.attrs.name)permissions.push(String(e.attrs.name));
   if(current&&e.name==='intent-filter')filter={main:false,launcher:false};
   if(filter&&e.name==='action'&&e.attrs.name==='android.intent.action.MAIN')filter.main=true;
   if(filter&&e.name==='category'&&e.attrs.name==='android.intent.category.LAUNCHER')filter.launcher=true;
  }
  const minSdk=Number(sdk.minSdkVersion??1),targetSdk=Number(sdk.targetSdkVersion??sdk.minSdkVersion??1);if(!Number.isSafeInteger(minSdk)||minSdk<1||!Number.isSafeInteger(targetSdk)||targetSdk<1)bad('预览版或非数字SDK版本暂不支持，请使用正式SDK构建的APK');
  return{package:pkg,version_name:String(manifest?.attrs.versionName??''),version_code:manifest?.attrs.versionCode??0,min_sdk:minSdk,target_sdk:targetSdk,split:manifest?.attrs.split??null,debuggable:app.debuggable===true,allow_backup:app.allowBackup!==false,permissions,components,launch_activity:components.find(c=>c.launcher&&c.enabled)?.name??null};
 }catch(e){if(e instanceof AndroidError)throw e;return bad('Manifest解析失败或被截断');}
}
export async function inspectApk(workspaceRoot:string,relative:string):Promise<Record<string,any>>{
 const file=await workspaceFile(workspaceRoot,relative);const b=file.bytes;
 if(b.length<22||b.readUInt32LE(0)!==0x04034b50)bad('文件不是APK ZIP');
 let eocd=-1;for(let i=b.length-22;i>=Math.max(0,b.length-65557);i--)if(b.readUInt32LE(i)===0x06054b50&&i+22+b.readUInt16LE(i+20)===b.length){eocd=i;break;}
 if(eocd<0)bad('ZIP目录缺失');const count=b.readUInt16LE(eocd+10),cd=b.readUInt32LE(eocd+16);if(count>100000||cd>=eocd)bad('ZIP目录过大或损坏');
 const names:string[]=[],seen=new Set<string>();let total=0,p=cd;
 for(let i=0;i<count;i++){
  if(p+46>eocd||b.readUInt32LE(p)!==0x02014b50)bad('ZIP目录损坏');const n=b.readUInt16LE(p+28),extra=b.readUInt16LE(p+30),comment=b.readUInt16LE(p+32),size=b.readUInt32LE(p+24);const name=b.toString('utf8',p+46,p+46+n);
  if(!name||name.startsWith('/')||name.split('/').includes('..')||name.includes('\\')||seen.has(name)||(b.readUInt16LE(p+8)&1))bad('ZIP有重复/危险或加密条目');seen.add(name);names.push(name);total+=size;if(total>2147483648)bad('ZIP展开大小超限');if(name==='AndroidManifest.xml'&&size>2097152)bad('Manifest过大');p+=46+n+extra+comment;
 }
 if(!seen.has('AndroidManifest.xml'))bad('缺少AndroidManifest.xml；当前入口仅接受单APK');
 const data=unzipSync(b,{filter:f=>f.name==='AndroidManifest.xml'});const metadata=parseBinaryManifest(Buffer.from(data['AndroidManifest.xml']??[]));
 const abis=[...new Set(names.filter(n=>/^lib\/[^/]+\/.+[.]so$/.test(n)).map(n=>n.split('/')[1]))];
 const signature=await verifySignature(file.path);
 const sha256=createHash('sha256').update(b).digest('hex');
 return{path:relative,sha256,size:b.length,entries:count,has_manifest:true,has_dex:names.some(n=>/^classes[0-9]*[.]dex$/.test(n)),abis,native_libs:names.filter(n=>/^lib\/[^/]+\/.+[.]so$/.test(n)).length,split_like:!!metadata.split,...metadata,signature,validation_state:signature.state==='verified'?'validated':'blocked',warnings:signature.state==='verified'?[]:['签名验证组件不可用，元数据已解析但无法完成签名预检/安装']};
}
