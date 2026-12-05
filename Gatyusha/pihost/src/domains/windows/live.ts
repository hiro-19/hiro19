import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import type { AuthService } from '../../auth/service.ts';
import type { WindowsService } from './service.ts';
import { uuid } from './contracts.ts';

type Grant = Awaited<ReturnType<WindowsService['liveDevice']>>;
type Viewer = { id:string; ws:WebSocket; node?:WebSocket; grant:Grant; token:string; controlId?:string;
  started:number; lastFrame:number; tail:Promise<void>; busy:boolean; sequence:number; count:number; window:number; renewed:number;
  configuration?:Buffer; needsKeyframe?:boolean; restarting?:boolean; waiting?:boolean; retryAfter?:number; captureFailures:number; generation:number };
const send = (ws:WebSocket|undefined, value:unknown) => { if(ws?.readyState===WebSocket.OPEN) ws.send(JSON.stringify(value)); };
const same = (a:Grant,b:Grant) => ['node_id','device_id','node_epoch','runtime_generation','desktop_id','boot_id','environment_id','fence','control_revision','control_owner']
  .every(key => String(a[key as keyof Grant])===String(b[key as keyof Grant])) && a.can_control===b.can_control;

export function validWindowsInput(event:any):boolean {
  if(!event || typeof event!=='object' || Array.isArray(event))return false;
  const position=()=>Number.isFinite(event.x)&&Number.isFinite(event.y)&&event.x>=0&&event.x<=1&&event.y>=0&&event.y<=1;
  switch(event.type){
    case 'pointer':return position()&&['move','down','up'].includes(event.action)&&Number.isInteger(event.button)&&event.button>=0&&event.button<=2;
    case 'wheel':return position()&&Number.isInteger(event.delta)&&Math.abs(event.delta)<=1200;
    case 'key':return Number.isInteger(event.keycode)&&event.keycode>=1&&event.keycode<=254&&['down','up'].includes(event.action);
    case 'text':return typeof event.text==='string'&&event.text.length>0&&Buffer.byteLength(event.text)<=4096;
    default:return false;
  }
}

/** Ephemeral H.264 relay. A stream never records video or grants control on its own. */
export class WindowsLiveRelay {
  private wss=new WebSocketServer({noServer:true,maxPayload:4*1024*1024,perMessageDeflate:false});
  private nodes=new Map<string,{ws:WebSocket;epoch:string}>();
  private viewers=new Map<string,Viewer>();
  private timer:NodeJS.Timeout;
  constructor(readonly windows:WindowsService,readonly auth:AuthService){
    this.timer=setInterval(()=>void this.maintain(),400);this.timer.unref();
  }
  attach(server:Server){server.on('upgrade',(req,socket,head)=>{
    const pathname=new URL(req.url??'/','http://localhost').pathname;
    if(!['/api/windows/live/browser','/api/windows/live/node'].includes(pathname))return;
    if(req.headers.origin){try{if(new URL(req.headers.origin).host!==req.headers.host){socket.destroy();return;}}catch{socket.destroy();return;}}
    this.wss.handleUpgrade(req,socket,head,ws=>this.accept(ws,pathname.endsWith('/node')));
  });}
  private accept(ws:WebSocket,isNode:boolean){
    let authenticated=false,initializing=false,nodeId:string|undefined,viewer:Viewer|undefined,alive=true;
    const timeout=setTimeout(()=>ws.close(1008,'authentication timeout'),5000);
    ws.on('pong',()=>{alive=true;});
    const ping=setInterval(()=>{if(!alive){ws.terminate();return;}alive=false;ws.ping();},10000);
    ws.on('error',()=>{});
    ws.on('close',()=>{
      clearTimeout(timeout);clearInterval(ping);
      if(viewer)this.drop(viewer);
      if(nodeId&&this.nodes.get(nodeId)?.ws===ws){this.nodes.delete(nodeId);for(const v of [...this.viewers.values()])if(v.node===ws)this.suspend(v,'Windows连接正在恢复');}
    });
    ws.on('message',(data,binary)=>{
      const raw=Buffer.isBuffer(data)?data:Array.isArray(data)?Buffer.concat(data):Buffer.from(data);
      if(!authenticated){
        if(initializing||binary||raw.length>8192){ws.close(1008);return;}initializing=true;
        void(async()=>{
          const m=JSON.parse(raw.toString());if(m.type!=='auth'||typeof m.token!=='string')throw Error('需要登录认证');
          if(isNode){
            const node=await this.windows.authenticate(m.token);
            if(String(node.epoch)!==String(m.epoch)||node.kind!=='desktop')throw Error('旧连接器连接已失效');
            if(ws.readyState!==WebSocket.OPEN)return;
            this.nodes.get(node.id)?.ws.close(1000,'replaced');nodeId=node.id;
            this.nodes.set(node.id,{ws,epoch:String(node.epoch)});send(ws,{type:'ready'});
            for(const v of this.viewers.values())if(v.grant.node_id===node.id)v.node=ws;
          }else{
            if(!await this.auth.verifyToken(m.token))throw Error('登录已过期，请重新登录');
            if(!uuid(m.device_id)||(m.control_id&&!uuid(m.control_id)))throw Error('设备标识无效');
            const grant=await this.windows.liveDevice(m.device_id,m.control_id,true);
            if(!grant.live_available)throw Error('请更新Windows连接器后使用实时桌面');
            const node=this.nodes.get(grant.node_id);
            if(this.viewers.size>=8)throw Error('实时画面连接过多，请关闭其他页面');
            if([...this.viewers.values()].some(v=>v.grant.device_id===grant.device_id))throw Error('设备已在其他页面投屏，请先关闭该页面');
            if(ws.readyState!==WebSocket.OPEN)return;
            viewer={id:randomUUID(),ws,node:node?.ws,grant,token:m.token,controlId:m.control_id,started:Date.now(),lastFrame:0,
              tail:Promise.resolve(),busy:false,sequence:0,count:0,window:Date.now(),renewed:Date.now(),captureFailures:0,generation:0};
            this.viewers.set(viewer.id,viewer);
            if(grant.desktop_available===false||!node||node.epoch!==grant.node_epoch)this.suspend(viewer,'Windows会话正在恢复，桌面可用后自动显示');
            else{send(node.ws,{type:'start',stream_id:viewer.id,grant});send(ws,{type:'starting',can_control:grant.can_control,revision:grant.control_revision});}
          }
          authenticated=true;clearTimeout(timeout);
        })().catch(error=>{send(ws,{type:'error',message:String(error.message)});ws.close(1008,'authorization failed');});return;
      }
      if(isNode){
        if(binary){
          if(raw.length<49)return;
          const v=this.viewers.get(raw.toString('ascii',0,36));if(!v||v.node!==ws)return;
          const frame=raw.subarray(36);
          if(frame.readUInt32BE(8)!==frame.length-12){this.drop(v,'视频数据长度无效');return;}
          v.lastFrame=Date.now();v.restarting=false;
          const configuration=(frame[0]!&128)!==0,keyframe=(frame[0]!&64)!==0;
          if(!configuration)v.captureFailures=0;
          if(configuration)v.configuration=Buffer.from(frame);
          // Drop dependent frames under congestion, then resume at an IDR.
          // A slow renderer/network must not revoke desktop control.
          if(v.ws.bufferedAmount>1024*1024){v.needsKeyframe=true;return;}
          if(v.needsKeyframe){
            if(!keyframe)return;
            if(v.configuration&&v.ws.readyState===WebSocket.OPEN)v.ws.send(v.configuration,{binary:true});
            v.needsKeyframe=false;
          }
          if(v.ws.readyState===WebSocket.OPEN)v.ws.send(frame,{binary:true});return;
        }
        if(raw.length>8192){ws.close(1008);return;}
        try{
          const m=JSON.parse(raw.toString()),v=this.viewers.get(m.stream_id);if(!v||v.node!==ws)return;
          if(m.type==='error'){
            if(/控制权已更新/.test(m.message??'')){
              v.started=Date.now();v.lastFrame=0;v.restarting=true;
              send(v.ws,{type:'reconnecting',message:'正在同步桌面控制权'});
            }else if(/Failed to capture|capture image|桌面.*(锁|失效)|会话.*失效|视频编码停止.*gdigrab/i.test(m.message??'')){
              v.captureFailures++;this.suspend(v,'Windows桌面正在切换，恢复后自动显示',Math.min(8000,1000*2**Math.min(v.captureFailures,3)));
            }else this.drop(v,m.message??'实时桌面启动失败');
          }
          else if(m.type==='meta'){
            if(m.meta?.codec!=='h264'||!Number.isInteger(m.meta.width)||!Number.isInteger(m.meta.height)||m.meta.width<16||m.meta.height<16||m.meta.width>4096||m.meta.height>4096){this.drop(v,'视频尺寸无效');return;}
            send(v.ws,{type:'meta',...m.meta,can_control:v.grant.can_control,revision:v.grant.control_revision});
          }else if(m.type==='input_ack')send(v.ws,{type:'input_ack',sequence:m.sequence});
          else if(m.type==='input_error')send(v.ws,{type:'input_error',message:m.message});
        }catch{ws.close(1008);}return;
      }
      if(!viewer||binary||raw.length>8192){ws.close(1008);return;}
      const v=viewer;
      if(Date.now()-v.window>=1000){v.window=Date.now();v.count=0;}
      if(++v.count>200){this.drop(v,'输入频率过高');return;}
      let m:any;try{m=JSON.parse(raw.toString());}catch{ws.close(1008);return;}
      if(m.type==='release'){send(v.node,{type:'release',stream_id:v.id});return;}
      if(m.type==='refresh'){
        if(Date.now()-v.started<2000)return;
        void this.windows.liveDevice(v.grant.device_id,v.controlId,true).then(grant=>{
          if(!this.viewers.has(v.id))return;
          const node=this.nodes.get(grant.node_id);
          if(grant.desktop_available===false||!node||node.epoch!==grant.node_epoch){this.suspend(v,'Windows会话正在恢复，桌面可用后自动显示');return;}
          v.node=node.ws;this.restart(v,grant);
        }).catch(()=>this.drop(v,'设备控制权已失效'));return;
      }
      if(m.type!=='input'||!validWindowsInput(m.event)||String(m.revision)!==v.grant.control_revision||!Number.isSafeInteger(m.sequence)||m.sequence<=v.sequence){send(ws,{type:'input_error',message:'输入无效或控制权已变化'});return;}
      v.sequence=m.sequence;const received=Date.now(),generation=v.generation;
      v.tail=v.tail.then(async()=>{
        if(!this.viewers.has(v.id)||generation!==v.generation||v.waiting)return;
        if(Date.now()-received>250){this.drop(v,'输入积压，正在重新连接');return;}
        const grant=await this.windows.liveDevice(v.grant.device_id,v.controlId);
        if(!same(grant,v.grant)||String(m.revision)!==grant.control_revision||!grant.can_control){send(v.node,{type:'release',stream_id:v.id});send(ws,{type:'input_error',message:'当前没有人工控制权'});return;}
        if((v.node?.bufferedAmount??0)>256*1024){this.drop(v,'控制通道发送积压');return;}
        send(v.node,{type:'input',stream_id:v.id,revision:grant.control_revision,sequence:m.sequence,event:m.event});
      }).catch(()=>this.drop(v,'设备控制权已失效'));
    });
  }
  private suspend(v:Viewer,message:string,retryDelay=0){
    v.retryAfter=Date.now()+retryDelay;if(v.waiting)return;v.waiting=true;v.generation++;
    send(v.node,{type:'stop',stream_id:v.id});send(v.ws,{type:'suspended',message});
  }
  private restart(v:Viewer,grant:Grant){
    v.generation++;v.waiting=false;v.grant=grant;v.started=Date.now();v.lastFrame=0;v.restarting=true;v.configuration=undefined;v.needsKeyframe=false;
    send(v.ws,{type:'starting',can_control:grant.can_control,revision:grant.control_revision});
    send(v.node,{type:'start',stream_id:v.id,grant});
  }
  private drop(v:Viewer,message?:string){
    if(!this.viewers.delete(v.id))return;
    send(v.node,{type:'stop',stream_id:v.id});
    if(v.grant.manual_control_id)void this.windows.stopDeviceControl(v.grant.device_id,v.grant.manual_control_id).catch(()=>{});
    if(message){console.warn('[windows-live]',v.grant.device_id,message);send(v.ws,{type:'error',message});}v.ws.close(1000,'stream ended');
  }
  private async maintain(){
    for(const v of this.viewers.values()){
      if(v.busy)continue;v.busy=true;
      try{
        if(!await this.auth.verifyToken(v.token))throw Error('登录已过期，请重新登录');
        if(v.grant.manual_control_id&&Date.now()-v.renewed>1500){
          if(!await this.windows.renewDeviceControl(v.grant.device_id,v.grant.manual_control_id))throw Error('人工控制会话已失效');
          v.renewed=Date.now();
        }
        const grant=await this.windows.liveDevice(v.grant.device_id,v.controlId,true);
        const node=this.nodes.get(grant.node_id);
        if(grant.desktop_available===false||!node||node.epoch!==grant.node_epoch){this.suspend(v,'Windows桌面已锁定或RDP已断开，恢复登录后自动连接');continue;}
        if(v.waiting&&Date.now()<(v.retryAfter??0))continue;
        v.node=node.ws;
        if(v.waiting||!same(grant,v.grant)){
          // Revoked/replaced idle manual leases cannot silently become readonly.
          if(v.controlId&&(!grant.can_control||grant.manual_control_id!==v.controlId))throw Error('人工控制会话已失效');
          this.restart(v,grant);
        }
        if((!v.lastFrame&&Date.now()-v.started>15000)||(v.lastFrame&&Date.now()-v.lastFrame>10000)){
          if(v.restarting)throw Error('桌面视频未更新');
          this.restart(v,grant);
        }
        send(v.node,{type:'renew',stream_id:v.id,grant});
      }catch(error){this.drop(v,String((error as Error).message));}finally{v.busy=false;}
    }
  }
  close(){clearInterval(this.timer);for(const v of [...this.viewers.values()])this.drop(v);for(const ws of this.wss.clients)ws.terminate();this.wss.close();}
}
