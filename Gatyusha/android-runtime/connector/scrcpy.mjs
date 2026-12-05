import {spawn} from 'node:child_process';
import {createConnection} from 'node:net';
import {readFile} from 'node:fs/promises';
import {createHash,randomBytes} from 'node:crypto';
import {fileURLToPath} from 'node:url';

export const SCRCPY_VERSION='3.3.3';
export const SCRCPY_SHA256='7e70323ba7f259649dd4acce97ac4fefbae8102b2c6d91e2e7be613fd5354be0';
const serverFile=fileURLToPath(new URL('./vendor/scrcpy-server-v3.3.3',import.meta.url));
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const integer=(n,min,max)=>Number.isSafeInteger(n)&&n>=min&&n<=max;

/** Recover only this stream's loopback forward and jar after a connector crash. */
export async function cleanupScrcpyResources(adb,serial,r){
 if(!/^[a-f0-9]{8}$/.test(r.id)||r.remote!=='/data/local/tmp/gatyusha-scrcpy-'+r.id+'.jar')throw new Error('INVALID_STREAM_RESOURCE');
 if(r.port){
  if(!integer(r.port,1,65535))throw new Error('INVALID_FORWARD_PORT');
  const forwards=(await adb.device(serial,['forward','--list'],{timeout:3000})).stdout.split(/\r?\n/).map(l=>l.trim().split(/\s+/));
  const forward=forwards.find(f=>f[0]===serial&&f[1]==='tcp:'+r.port);
  if(forward&&forward[2]==='localabstract:scrcpy_'+r.id)await adb.device(serial,['forward','--remove','tcp:'+r.port],{timeout:3000});
 }
 await adb.device(serial,['shell','rm','-f',r.remote],{timeout:3000});
}

/** Only a small, validated subset of scrcpy 3.3.3's control protocol is exposed. */
export function encodeControl(m,width,height){
 if(!m||typeof m!=='object')throw new Error('INVALID_INPUT');
 const position=(b,offset)=>{if(!integer(m.x,0,width-1)||!integer(m.y,0,height-1)||m.width!==width||m.height!==height)throw new Error('STALE_DISPLAY_SIZE');b.writeUInt32BE(m.x,offset);b.writeUInt32BE(m.y,offset+4);b.writeUInt16BE(width,offset+8);b.writeUInt16BE(height,offset+10);};
 if(m.type==='touch'){
  if(![0,1,2,3].includes(m.action)||!integer(m.pointer,0,31))throw new Error('INVALID_TOUCH');
  const b=Buffer.alloc(32);b[0]=2;b[1]=m.action;b.writeBigUInt64BE(BigInt(m.pointer),2);position(b,10);b.writeUInt16BE([1,3].includes(m.action)?0:65535,22);return b;
 }
 if(m.type==='key'){
  if(![0,1].includes(m.action)||!integer(m.keycode,1,288)||!integer(m.meta??0,0,0x7fffffff))throw new Error('INVALID_KEY');
  const b=Buffer.alloc(14);b[0]=0;b[1]=m.action;b.writeUInt32BE(m.keycode,2);b.writeUInt32BE(m.meta??0,10);return b;
 }
 if(m.type==='scroll'){
  if(!Number.isFinite(m.dx)||!Number.isFinite(m.dy)||Math.abs(m.dx)>16||Math.abs(m.dy)>16)throw new Error('INVALID_SCROLL');
  const b=Buffer.alloc(21);b[0]=3;position(b,1);b.writeInt16BE(Math.round(m.dx/16*32767),13);b.writeInt16BE(Math.round(m.dy/16*32767),15);return b;
 }
 if(m.type==='text'){
  if(typeof m.text!=='string'||!m.text||Buffer.byteLength(m.text)>4096)throw new Error('INVALID_TEXT');
  // Clipboard + paste supports Unicode on Android >= 7, unlike adb input text.
  const text=Buffer.from(m.text),b=Buffer.alloc(14+text.length);b[0]=9;b[9]=1;b.writeUInt32BE(text.length,10);text.copy(b,14);return b;
 }
 throw new Error('INVALID_INPUT');
}

class Reader{
 constructor(socket){this.socket=socket;this.buffer=Buffer.alloc(0);this.error=null;this.wake=null;socket.on('data',b=>{this.buffer=Buffer.concat([this.buffer,b]);if(this.buffer.length>8*1024*1024)socket.destroy(new Error('VIDEO_OVERFLOW'));this.wake?.();});socket.on('error',e=>{this.error=e;this.wake?.();});socket.on('close',()=>{this.error??=new Error('SCRCPY_CLOSED');this.wake?.();});}
 async read(n){while(this.buffer.length<n){if(this.error)throw this.error;await new Promise(r=>this.wake=r);this.wake=null;}const result=this.buffer.subarray(0,n);this.buffer=this.buffer.subarray(n);return result;}
}

export class ScrcpyStream{
 constructor({adb,serial,onMeta,onFrame,onError,onResources}){Object.assign(this,{adb,serial,onMeta,onFrame,onError,onResources});this.closed=false;this.sockets=[];this.pointers=new Map();this.keys=new Set();this.width=0;this.height=0;}
 async start(){
  if(this.starting)return this.starting;
  this.starting=this.startOnce();return this.starting;
 }
 async startOnce(){
  const bytes=await readFile(serverFile);if(createHash('sha256').update(bytes).digest('hex')!==SCRCPY_SHA256)throw new Error('SCRCPY_CHECKSUM_MISMATCH');
  const id=(randomBytes(4).readUInt32BE()&0x7fffffff).toString(16).padStart(8,'0');this.id=id;
  this.remote='/data/local/tmp/gatyusha-scrcpy-'+id+'.jar';
  await this.onResources?.({id,remote:this.remote,port:null});
  await this.adb.device(this.serial,['push',serverFile,this.remote]);if(this.closed)throw new Error('STREAM_CANCELLED');
  const forwarded=await this.adb.device(this.serial,['forward','tcp:0','localabstract:scrcpy_'+id]);this.port=Number(forwarded.stdout.trim());if(!integer(this.port,1,65535))throw new Error('ADB_FORWARD_FAILED');
  await this.onResources?.({id,remote:this.remote,port:this.port});
  if(this.closed)throw new Error('STREAM_CANCELLED');
  const options=['scid='+id,'audio=false','video_codec=h264','max_size=1280','max_fps=30','video_bit_rate=4000000','video_codec_options=profile=1,level=512,i-frame-interval=1','tunnel_forward=true','send_device_meta=false','clipboard_autosync=false','cleanup=true','power_on=true','log_level=warn'];
  this.process=spawn(this.adb.command,['-s',this.serial,'shell','CLASSPATH='+this.remote,'app_process','/','com.genymobile.scrcpy.Server',SCRCPY_VERSION,...options],{stdio:['ignore','pipe','pipe']});
  this.log='';const log=b=>{this.log=(this.log+b.toString()).slice(-2000);};this.process.stdout.on('data',log);this.process.stderr.on('data',log);this.process.on('error',e=>this.onError?.(e));
  let reader;
  const deadline=Date.now()+10000;
  while(!this.closed&&Date.now()<deadline){
   const socket=createConnection({host:'127.0.0.1',port:this.port});this.sockets.push(socket);socket.setNoDelay(true);const candidate=new Reader(socket);
   const timer=setTimeout(()=>socket.destroy(new Error('SCRCPY_CONNECT_TIMEOUT')),1500);
   try{await candidate.read(1);reader=candidate;clearTimeout(timer);break;}catch{clearTimeout(timer);socket.destroy();await sleep(100);}
  }
  if(!reader)throw new Error('SCRCPY_ENCODER_UNAVAILABLE '+this.log.replace(/\n/g,' ').slice(-500));
  this.control=createConnection({host:'127.0.0.1',port:this.port});this.sockets.push(this.control);this.control.setNoDelay(true);this.control.on('data',()=>{});this.control.on('error',e=>{if(!this.closed)this.onError?.(e);});
  const meta=await reader.read(12);if(meta.toString('ascii',0,4)!=='h264')throw new Error('UNSUPPORTED_CODEC');
  this.width=meta.readUInt32BE(4);this.height=meta.readUInt32BE(8);this.onMeta?.({codec:'h264',width:this.width,height:this.height,fps:30,version:SCRCPY_VERSION});
  this.pump=(async()=>{while(!this.closed){const header=await reader.read(12),size=header.readUInt32BE(8);if(!size||size>4*1024*1024)throw new Error('INVALID_VIDEO_PACKET');const frame=await reader.read(size);this.onFrame?.(Buffer.concat([header,frame]));}})().catch(e=>{if(!this.closed)this.onError?.(e);});
 }
 input(message){if(this.closed||!this.control||this.control.destroyed||this.control.writableLength>65536)throw new Error('CONTROL_UNAVAILABLE');const w=message.width??this.width,h=message.height??this.height;if(!integer(w,16,4096)||!integer(h,16,4096))throw new Error('INVALID_DISPLAY_SIZE');const data=encodeControl(message,w,h);this.control.write(data);if(message.type==='touch'){if([1,3].includes(message.action))this.pointers.delete(message.pointer);else this.pointers.set(message.pointer,message);}if(message.type==='key'){if(message.action===1)this.keys.delete(message.keycode);else this.keys.add(message.keycode);}}
 releaseInputs(){if(this.closed||!this.control||this.control.destroyed)return;for(const m of this.pointers.values())this.control.write(encodeControl({...m,action:3},m.width,m.height));for(const keycode of this.keys)this.control.write(encodeControl({type:'key',keycode,action:1},this.width,this.height));this.pointers.clear();this.keys.clear();}
 async stop(){
  if(this.stopping)return this.stopping;
  this.stopping=(async()=>{this.releaseInputs();this.closed=true;for(const s of this.sockets)s.destroy();this.process?.kill('SIGTERM');await this.starting?.catch(()=>{});for(const s of this.sockets)s.destroy();this.process?.kill('SIGTERM');await this.pump;if(this.id)await cleanupScrcpyResources(this.adb,this.serial,{id:this.id,remote:this.remote,port:this.port});})();return this.stopping;
 }
}
