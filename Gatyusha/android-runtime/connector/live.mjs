import {ScrcpyStream} from './scrcpy.mjs';
import {readRuntimeKey} from './adb.mjs';

/** Outbound-only connection: no emulator or ADB port is exposed to the browser. */
export class LiveChannel{
 constructor({client,epoch,runtime,adb}){Object.assign(this,{client,epoch,runtime,adb});this.streams=new Map();this.closed=false;this.timer=null;this.tick=setInterval(()=>{for(const [id,s] of this.streams)if(s.until<=Date.now()||!this.valid(s.grant))void this.stop(id);},100);}
 valid(g){const b=this.runtime.bindings.get(g.device_id),lease=this.runtime.grants.get(g.session_id),session=this.runtime.store.value.sessions[g.session_id];return !!(b&&b.runtime_generation===g.runtime_generation&&b.transport?.serial===g.transport?.serial&&b.identity===g.stable_identity&&session&&!session.cleaned&&session.device_id===g.device_id&&lease&&lease.until>this.runtime.now()&&String(lease.fence_epoch)===String(g.fence_epoch)&&String(lease.control_revision)===String(g.control_revision)&&lease.control_owner===g.control_owner);}
 connect(){
  if(this.closed)return;const url=new URL(this.client.url);url.protocol=url.protocol==='https:'?'wss:':'ws:';url.pathname='/api/android/live/node';
  const ws=new WebSocket(url);this.ws=ws;ws.binaryType='arraybuffer';
  ws.addEventListener('open',()=>this.send({type:'auth',token:this.client.token,epoch:this.epoch}));
  ws.addEventListener('message',e=>{if(typeof e.data!=='string')return;try{const m=JSON.parse(e.data);if(m.type==='start')void this.start(m).catch(e=>{this.send({type:'error',stream_id:m.stream_id,message:e.message});void this.stop(m.stream_id);});else if(m.type==='stop')void this.stop(m.stream_id);else if(m.type==='renew'){const s=this.streams.get(m.stream_id);if(s&&this.valid(s.grant))s.until=Date.now()+Math.min(2000,Math.max(0,m.lease_remaining_ms));}else if(m.type==='release')this.streams.get(m.stream_id)?.stream.releaseInputs();else if(m.type==='input'){const s=this.streams.get(m.stream_id);if(!s||s.until<=Date.now()||!this.valid(s.grant)||s.grant.control_owner!=='human'||String(m.revision)!==String(s.grant.control_revision))return;try{s.stream.input(m.event);}catch(e){this.send({type:'input_error',stream_id:m.stream_id,message:e.message});}}}catch{/* Invalid relay messages never execute commands. */}});
  ws.addEventListener('error',()=>{});ws.addEventListener('close',()=>{for(const id of this.streams.keys())void this.stop(id);if(!this.closed)this.timer=setTimeout(()=>this.connect(),2000);});
 }
 send(m){if(this.ws?.readyState===WebSocket.OPEN)this.ws.send(JSON.stringify(m));}
 async start({stream_id,grant}){
  if(!/^[0-9a-f-]{36}$/.test(stream_id)||!this.valid(grant))throw new Error('设备授权已失效，等待节点心跳后重连');
  if(this.streams.has(stream_id))return;if(this.streams.size>=4)throw new Error('节点投屏数量已达上限');
  if(grant.transport?.runtime_key){const key=await readRuntimeKey(this.adb,grant.transport.serial,grant.transport.runtime_key.includes(':init:'));if(key!==grant.transport.runtime_key||!this.valid(grant))throw new Error('设备已重启或授权已变化，请等待重新识别');}
  const stream=new ScrcpyStream({adb:this.adb,serial:grant.transport.serial,onResources:async resource=>{const session=this.runtime.store.value.sessions[grant.session_id];if(!session||session.cleaned)throw new Error('SESSION_ENDED');session.media_resources??=[];const index=session.media_resources.findIndex(r=>r.id===resource.id);if(index<0)session.media_resources.push(resource);else session.media_resources[index]=resource;await this.runtime.store.save();},onMeta:meta=>this.send({type:'meta',stream_id,meta}),onFrame:frame=>{if(this.ws?.readyState!==WebSocket.OPEN)return;if(this.ws.bufferedAmount>2*1024*1024){this.send({type:'error',stream_id,message:'视频网络积压，请重连'});void this.stop(stream_id);return;}this.ws.send(Buffer.concat([Buffer.from(stream_id,'ascii'),frame]));},onError:e=>{this.send({type:'error',stream_id,message:e.message});void this.stop(stream_id);}});
  this.streams.set(stream_id,{stream,grant,until:Date.now()+2000});await stream.start();
 }
 async stop(id){const s=this.streams.get(id);if(!s)return;this.streams.delete(id);try{await s.stream.stop();const session=this.runtime.store.value.sessions[s.grant.session_id];if(session){session.media_resources=(session.media_resources??[]).filter(r=>r.id!==s.stream.id);await this.runtime.store.save();}}catch(e){console.error('[android-live-cleanup]',e.message);/* Keep the ledger: managed session cleanup retries and verifies these resources. */}}
 async stopSession(sessionId){await Promise.allSettled([...this.streams].filter(([,s])=>s.grant.session_id===sessionId).map(([id])=>this.stop(id)));}
 async close(){this.closed=true;clearTimeout(this.timer);clearInterval(this.tick);this.ws?.close();await Promise.allSettled([...this.streams.keys()].map(id=>this.stop(id)));}
}
