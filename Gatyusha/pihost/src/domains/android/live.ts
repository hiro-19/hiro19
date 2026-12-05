import {randomUUID} from 'node:crypto';
import type {Server} from 'node:http';
import {WebSocket,WebSocketServer} from 'ws';
import type {AndroidService} from './service.ts';
import type {AuthService} from '../../auth/service.ts';
import {uuid} from './contracts.ts';
import {retentionSQL} from './retention.ts';
import {loginHoldSQL} from './login-state.ts';

type Grant=Record<string,any>;
type Viewer={id:string;ws:WebSocket;node:WebSocket;grant:Grant;token:string;started:number;lastFrame:number;busy:boolean;count:number;window:number;tail:Promise<void>};
const send=(ws:WebSocket,value:unknown)=>{if(ws.readyState===WebSocket.OPEN)ws.send(JSON.stringify(value));};
const same=(a:Grant,b:Grant)=>['node_id','connection_epoch','device_id','runtime_generation','fence_epoch','control_revision','control_owner'].every(k=>String(a[k])===String(b[k]));

/** Authenticated, bounded video relay. Video stays ephemeral; screenshots remain evidence. */
export class AndroidLiveRelay{
 private wss=new WebSocketServer({noServer:true,maxPayload:4*1024*1024,perMessageDeflate:false});
 private nodes=new Map<string,{ws:WebSocket;epoch:string}>();
 private viewers=new Map<string,Viewer>();
 private timer:NodeJS.Timeout;
 constructor(readonly android:AndroidService,readonly auth:AuthService){this.timer=setInterval(()=>void this.maintain(),500);this.timer.unref();}
 attach(server:Server){server.on('upgrade',(req,socket,head)=>{
  const path=new URL(req.url??'/','http://localhost').pathname;
  if(!['/api/android/live/browser','/api/android/live/node'].includes(path))return;
  // Cookie-bearing cross-site upgrades must never acquire a device view/control channel.
  if(req.headers.origin){try{if(new URL(req.headers.origin).host!==req.headers.host){socket.destroy();return;}}catch{socket.destroy();return;}}
  this.wss.handleUpgrade(req,socket,head,ws=>this.accept(ws,path.endsWith('/node')));
 });}
 async authorize(sessionId:string):Promise<Grant>{
  if(!this.android.enabled||!uuid(sessionId))throw new Error('设备实时画面不可用');
  const r=(await this.android.pool.query(`SELECT s.*,d.node_id,d.transport,d.stable_identity,n.connection_epoch,l.fence_epoch,
   GREATEST(0,EXTRACT(EPOCH FROM (l.expires_at-now()))*1000)::int AS lease_remaining_ms,
   (s.control_owner='human' AND s.control_revision=s.control_confirmed_revision
    AND NOT EXISTS(SELECT 1 FROM android_login_assistance la WHERE la.session_id=s.id AND la.state IN('pausing','resuming'))
    AND (NOT t.paused OR EXISTS(SELECT 1 FROM android_login_assistance la WHERE la.session_id=s.id AND la.state='active' AND la.execution_drained))) AS can_control
   FROM android_sessions s JOIN android_devices d ON d.id=s.device_id JOIN android_nodes n ON n.id=d.node_id
   JOIN android_device_leases l ON l.session_id=s.id AND l.device_id=d.id JOIN tasks t ON t.id=s.task_id JOIN exploration_nodes e ON e.id=s.intent_id
   WHERE s.id=$1 AND s.state='running' AND s.runtime_generation=d.runtime_generation AND d.deleted_at IS NULL
   AND d.lifecycle='ready' AND d.connection_state='online' AND n.status='online' AND n.last_seen_at>now()-interval '15 seconds'
   AND l.state='active' AND l.expires_at>now() AND t.deleted_at IS NULL AND t.status IN('running','paused')
   AND ((NOT t.paused AND e.state='running' AND (t.deadline_at IS NULL OR t.deadline_at>now())) OR ${loginHoldSQL()} OR ${retentionSQL()})`,[sessionId])).rows[0];
  if(!r)throw new Error('会话已结束、任务已停止或设备租约失效');
  return{...r,session_id:r.id,control_revision:String(r.control_revision),fence_epoch:String(r.fence_epoch),connection_epoch:String(r.connection_epoch)};
 }
 private accept(ws:WebSocket,isNode:boolean){
  let authenticated=false,initializing=false,nodeId:string|undefined,viewer:Viewer|undefined,alive=true;
  const timeout=setTimeout(()=>ws.close(1008,'authentication timeout'),5000);
  ws.on('pong',()=>{alive=true;});
  const ping=setInterval(()=>{if(!alive){ws.terminate();return;}alive=false;ws.ping();},10000);
  ws.on('close',()=>{clearTimeout(timeout);clearInterval(ping);if(nodeId&&this.nodes.get(nodeId)?.ws===ws){this.nodes.delete(nodeId);for(const v of [...this.viewers.values()])if(v.node===ws)this.drop(v,'设备节点已断开');}if(viewer)this.drop(viewer);});
  ws.on('error',()=>{});
  ws.on('message',(rawData,binary)=>{
   const raw=Buffer.isBuffer(rawData)?rawData:Array.isArray(rawData)?Buffer.concat(rawData):Buffer.from(rawData);
   if(!authenticated){
    if(initializing||binary||raw.length>8192){ws.close(1008,'invalid authentication');return;}initializing=true;
    void (async()=>{
     const m=JSON.parse(raw.toString());if(m.type!=='auth'||typeof m.token!=='string')throw new Error('需要登录认证');
     if(isNode){
      const n=await this.android.channel.authenticate(m.token);if(String(n.connection_epoch)!==String(m.epoch))throw new Error('旧节点连接已失效');
      if(ws.readyState!==WebSocket.OPEN)return;
      const prior=this.nodes.get(n.id);prior?.ws.close(1000,'replaced');nodeId=n.id;this.nodes.set(n.id,{ws,epoch:String(m.epoch)});send(ws,{type:'ready'});
     }else{
      if(!await this.auth.verifyToken(m.token))throw new Error('登录已过期，请重新登录');
      const grant=await this.authorize(m.session_id),node=this.nodes.get(grant.node_id);
      if(!node||node.epoch!==grant.connection_epoch)throw new Error('节点实时通道未连接，请更新或重启安卓连接器');
      if(this.viewers.size>=8)throw new Error('实时画面连接过多，请关闭其他设备页面');
      if([...this.viewers.values()].some(v=>v.grant.session_id===grant.session_id))throw new Error('设备已在其他页面投屏，请关闭该页面后重连');
      if(ws.readyState!==WebSocket.OPEN)return;
      viewer={id:randomUUID(),ws,node:node.ws,grant,token:m.token,started:Date.now(),lastFrame:0,busy:false,count:0,window:Date.now(),tail:Promise.resolve()};this.viewers.set(viewer.id,viewer);
      send(node.ws,{type:'start',stream_id:viewer.id,grant});send(ws,{type:'starting',can_control:grant.can_control});
     }
     authenticated=true;clearTimeout(timeout);
    })().catch(e=>{send(ws,{type:'error',message:String(e.message)});ws.close(1008,'authorization failed');});return;
   }
   if(isNode){
    if(binary){const b=Buffer.from(raw as Buffer);if(b.length<49)return;const v=this.viewers.get(b.toString('ascii',0,36));if(!v||v.node!==ws)return;v.lastFrame=Date.now();if(v.ws.bufferedAmount>2*1024*1024){this.drop(v,'网络速度不足，已停止积压视频，请重连');return;}if(v.ws.readyState===WebSocket.OPEN)v.ws.send(b.subarray(36),{binary:true});return;}
    if(raw.length>8192){ws.close(1008);return;}
    try{const m=JSON.parse(raw.toString()),v=this.viewers.get(m.stream_id);if(!v||v.node!==ws)return;if(m.type==='error')this.drop(v,m.message??'投屏启动失败');else if(m.type==='meta'){if(m.meta?.codec!=='h264'||!Number.isInteger(m.meta.width)||!Number.isInteger(m.meta.height)||m.meta.width<16||m.meta.height<16||m.meta.width>4096||m.meta.height>4096){this.drop(v,'视频尺寸无效');return;}send(v.ws,{type:'meta',...m.meta,can_control:v.grant.can_control});void this.android.pool.query("UPDATE android_devices SET capabilities=jsonb_set(capabilities,'{video}',$2::jsonb) WHERE id=$1 AND runtime_generation=$3",[v.grant.device_id,JSON.stringify({state:'supported',checked_at:new Date().toISOString(),runtime_generation:v.grant.runtime_generation,reason_code:null,version:'scrcpy '+m.meta.version}),v.grant.runtime_generation]).catch(()=>{});}else if(m.type==='input_error')send(v.ws,{type:'input_error',message:m.message});}catch{ws.close(1008);}return;
   }
   if(!viewer||binary||raw.length>8192){ws.close(1008);return;}
   const v=viewer;
   if(Date.now()-v.window>=1000){v.window=Date.now();v.count=0;}if(++v.count>240){this.drop(v,'输入过快，请重新连接');return;}
   let m;try{m=JSON.parse(raw.toString());}catch{ws.close(1008);return;}
   if(m.type==='release'){v.tail=v.tail.then(()=>{if(this.viewers.has(v.id))send(v.node,{type:'release',stream_id:v.id});}).catch(()=>this.drop(v,'输入通道已结束'));return;}
   if(m.type!=='input'||!m.event||!['touch','key','scroll','text'].includes(m.event.type)||String(m.revision)!==v.grant.control_revision){send(ws,{type:'input_error',message:'控制权已变化，请等待页面刷新'});return;}
   const received=Date.now();
   // Serialize checks to preserve DOWN/MOVE/UP ordering. A stale queued gesture is never replayed.
   v.tail=v.tail.then(async()=>{
    if(!this.viewers.has(v.id))return;if(Date.now()-received>750){this.drop(v,'输入延迟过高，请重连');return;}
    const current=await this.authorize(v.grant.session_id);
    if(!same(current,v.grant)||!current.can_control){send(ws,{type:'input_error',message:'当前没有人工控制权'});send(v.node,{type:'release',stream_id:v.id});return;}
    if(v.node.bufferedAmount>65536){this.drop(v,'控制通道繁忙，请重连');return;}
    send(v.node,{type:'input',stream_id:v.id,event:m.event,revision:current.control_revision});
   }).catch(()=>this.drop(v,'设备控制权已失效'));
  });
 }
 private drop(v:Viewer,message?:string){if(!this.viewers.delete(v.id))return;send(v.node,{type:'stop',stream_id:v.id});if(message)send(v.ws,{type:'error',message});v.ws.close(1000,'stream stopped');}
 private async maintain(){
  for(const v of this.viewers.values()){
   if(v.busy)continue;v.busy=true;
   try{const g=await this.authorize(v.grant.session_id);if(!same(g,v.grant)||!await this.auth.verifyToken(v.token)){this.drop(v,'控制权已更新，正在重新连接');continue;}if(g.can_control!==v.grant.can_control){v.grant.can_control=g.can_control;send(v.ws,{type:'permission',can_control:g.can_control});}if(!v.lastFrame&&Date.now()-v.started>15000){this.drop(v,'未收到设备画面，请重连');continue;}send(v.node,{type:'renew',stream_id:v.id,lease_remaining_ms:Math.min(g.lease_remaining_ms,2000)});}catch{this.drop(v,'设备会话或租约已结束');}finally{v.busy=false;}
  }
 }
 close(){clearInterval(this.timer);for(const v of [...this.viewers.values()])this.drop(v);for(const ws of this.wss.clients)ws.terminate();this.wss.close();}
}
