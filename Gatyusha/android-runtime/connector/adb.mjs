import {spawn} from 'node:child_process';

export class AdbError extends Error {constructor(code,message,stdout='',stderr=''){super(message);this.code=code;this.stdout=stdout;this.stderr=stderr;}}
export class Adb {
 constructor(command='adb'){this.command=command;}
 run(args,{signal,timeout=30000,maxBytes=12*1024*1024,binary=false,allowFailure=false}={}){
  return new Promise((resolve,reject)=>{
   const p=spawn(this.command,args,{stdio:['ignore','pipe','pipe'],detached:process.platform!=='win32',windowsHide:true});
   const out=[],err=[];let count=0,stderrBytes=0,done=false,failure;
   const kill=()=>{try{if(process.platform!=='win32')process.kill(-p.pid,'SIGKILL');else p.kill('SIGKILL');}catch{}};
   const stop=reason=>{failure=reason;kill();};
   const onAbort=()=>stop(new AdbError('CANCELLED','设备动作已撤销'));
   const timer=setTimeout(()=>stop(new AdbError('ADB_TIMEOUT','设备操作超时')),timeout);
   if(signal?.aborted)onAbort();else signal?.addEventListener('abort',onAbort,{once:true});
   p.stdout.on('data',b=>{count+=b.length;if(count>maxBytes)stop(new AdbError('OUTPUT_LIMIT','设备输出超过大小限制'));else out.push(b);});
   p.stderr.on('data',b=>{stderrBytes+=b.length;if(stderrBytes<=65536)err.push(b);});
   const finish=(code,error)=>{
    if(done)return;done=true;clearTimeout(timer);signal?.removeEventListener('abort',onAbort);
    const stdout=Buffer.concat(out),stderr=Buffer.concat(err).toString('utf8');
    if(failure)return reject(failure);if(error)return reject(new AdbError(error.code??'ADB_UNAVAILABLE','无法执行ADB：'+error.message));
    if(code!==0&&!allowFailure)return reject(new AdbError('ADB_FAILED',stderr.slice(0,1000)||'ADB执行失败',stdout.toString('utf8'),stderr));
    resolve({stdout:binary?stdout:stdout.toString('utf8'),stderr,code});
   };
   p.on('error',e=>finish(-1,e));p.on('close',code=>finish(code));
  });
 }
 device(serial,args,options){if(!serial||serial.length>200)throw new AdbError('INVALID_SERIAL','设备地址无效');return this.run(['-s',serial,...args],options);}
}
export function parseDevices(text){
 return text.split(/\r?\n/).flatMap(line=>{
  const m=/^(\S+)\s+(device|offline|unauthorized|authorizing)\b(.*)$/.exec(line.trim());if(!m)return[];
  return[{serial:m[1],state:m[2],model:/\bmodel:(\S+)/.exec(m[3])?.[1]??null,transport:/\busb:/.test(m[3])?'usb':m[1].includes(':')||/adb-tls|_tcp/.test(m[1])?'wifi':'usb'}];
 });
}
export const shellQuote=value=>"'"+String(value).replace(/'/g,"'\\''")+"'";
export function foregroundPackage(text){
 for(const line of text.split('\n'))if(/(?:topResumedActivity|mResumedActivity|mCurrentFocus|mFocusedApp)/.test(line)){
  const m=/\b([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+)\/[A-Za-z0-9_.$]+/.exec(line);if(m)return m[1];
 }return null;
}

export async function readRuntimeKey(adb,serial,container=false){
 const boot=(await adb.device(serial,['shell','cat','/proc/sys/kernel/random/boot_id'],{timeout:5000,maxBytes:1024})).stdout.trim();
 if(!container)return boot;
 const stat=(await adb.device(serial,['shell','cat','/proc/1/stat'],{timeout:5000,maxBytes:4096})).stdout.trim();
 const started=stat.slice(stat.lastIndexOf(')')+2).split(/\s+/)[19];
 if(!/^[0-9]+$/.test(started??'')||!boot)throw new AdbError('RUNTIME_IDENTITY_UNAVAILABLE','无法读取容器启动身份');
 return boot+':init:'+started;
}
