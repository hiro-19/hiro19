"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";


import * as React from 'react';
import {ArrowLeft,House,Maximize,RefreshCw,Smartphone} from 'lucide-react';
import {Button} from '@/components/ui/button';
import {Input} from '@/components/ui/input';
import {auth} from '@/lib/auth';
import styles from './android-video.module.css';

type InputEvent=Record<string,unknown>;
type Props={sessionId:string;revision:string;canControl:boolean;fallback?:React.ReactNode;onReady?:(ready:boolean)=>void};
const keys:Record<string,number>={Enter:66,Backspace:67,Tab:61,ArrowUp:19,ArrowDown:20,ArrowLeft:21,ArrowRight:22,Escape:4,Delete:112,Home:122,End:123,PageUp:92,PageDown:93};

/** H.264 is decoded in a Worker, including on existing HTTP deployments. */
export function AndroidVideo({sessionId,revision,canControl,fallback,onReady}:Props){
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
 const canvas=React.useRef<HTMLCanvasElement>(null),panel=React.useRef<HTMLDivElement>(null),socket=React.useRef<WebSocket|null>(null);
 const pointers=React.useRef(new Map<number,{id:number;last:number}>()),pressed=React.useRef(new Map<string,number>());
 const [version,reconnect]=React.useReducer(n=>n+1,0),[status,setStatus]=React.useState('连接中'),[error,setError]=React.useState('');
 const [metrics,setMetrics]=React.useState({width:0,height:0,fps:0,frames:0}),[permitted,setPermitted]=React.useState(false),[text,setText]=React.useState('');
 React.useEffect(()=>{onReady?.(status==='实时连接'&&metrics.frames>0);},[status,metrics.frames,onReady]);
 const enabled=canControl&&permitted&&metrics.frames>0&&status==='实时连接';
 const send=React.useCallback((event:InputEvent)=>{if(socket.current?.readyState!==WebSocket.OPEN)return false;socket.current.send(JSON.stringify({type:'input',revision,event}));return true;},[revision]);
 const release=React.useCallback(()=>{pointers.current.clear();pressed.current.clear();if(socket.current?.readyState===WebSocket.OPEN)socket.current.send(JSON.stringify({type:'release'}));},[]);
 React.useEffect(()=>{
  let alive=true,decoder:import('@yume-chan/scrcpy-decoder-tinyh264').TinyH264Decoder|undefined,writer:any,timer:ReturnType<typeof setInterval>|undefined;
  let ws:WebSocket|undefined,received=0,configured=false,previousFrames=0,previousTime=performance.now(),startedAt=performance.now(),pending=0,chain=Promise.resolve();
  setStatus('连接中');setError('');setPermitted(false);setText('');setMetrics({width:0,height:0,fps:0,frames:0});
  const fail=(message:string)=>{if(!alive)return;setError(message);setStatus('连接已断开');setPermitted(false);ws?.close();};
  void (async()=>{
   const {TinyH264Decoder}=await import('@yume-chan/scrcpy-decoder-tinyh264');if(!alive||!canvas.current)return;
   decoder=new TinyH264Decoder({canvas:canvas.current});writer=decoder.writable.getWriter();
   const url=new URL('/api/android/live/browser',location.href);url.protocol=location.protocol==='https:'?'wss:':'ws:';
   ws=new WebSocket(url);socket.current=ws;ws.binaryType='arraybuffer';
   ws.onopen=()=>{if(!alive)return;ws!.send(JSON.stringify({type:'auth',token:auth.getToken(),session_id:sessionId}));};
   ws.onerror=()=>fail('实时连接失败，请检查设备连接后重连');
   ws.onclose=()=>{if(!alive)return;setStatus('连接已断开');setPermitted(false);release();};
   ws.onmessage=e=>{
    if(!alive)return;
    if(typeof e.data==='string'){
     try{const m=JSON.parse(e.data);if(m.type==='error')fail(m.message);else if(m.type==='input_error')setError(m.message);else if(m.type==='permission'){setPermitted(m.can_control===true);}else if(m.type==='meta'){setPermitted(m.can_control===true);setStatus('等待画面');}else if(m.type==='starting')setStatus('正在启动投屏');}catch{fail('收到无效的投屏消息');}return;
    }
    const bytes=new Uint8Array(e.data as ArrayBuffer);if(bytes.length<13||pending>30){fail('视频处理积压，请重连');return;}
    const head=new DataView(bytes.buffer,bytes.byteOffset,12),flags=head.getBigUint64(0),size=head.getUint32(8);
    if(size!==bytes.length-12){fail('视频数据不完整，请重连');return;}
    const configuration=(flags&(BigInt(1)<<BigInt(63)))!==BigInt(0);if(!configuration&&!configured)return;if(configuration)configured=true;
    pending++;received++;
    chain=chain.then(async()=>{if(!alive)return;const data=bytes.subarray(12);await writer.write(configuration?{type:'configuration',data}:{type:'data',data,keyframe:(flags&(BigInt(1)<<BigInt(62)))!==BigInt(0),pts:flags&((BigInt(1)<<BigInt(62))-BigInt(1))});}).catch(e=>fail('画面解码失败：'+String(e.message??e))).finally(()=>pending--);
   };
   timer=setInterval(()=>{
    if(!alive||!decoder)return;const now=performance.now(),frames=decoder.framesRendered;
    setMetrics({width:decoder.width,height:decoder.height,frames,fps:Math.round((frames-previousFrames)*1000/(now-previousTime))});previousFrames=frames;previousTime=now;
    if(frames>0&&ws?.readyState===WebSocket.OPEN)setStatus('实时连接');
    if(frames===0&&now-startedAt>15000)fail('未收到设备画面，请重连');
   },500);
  })().catch(e=>fail('播放器启动失败：'+String(e.message??e)));
  const blur=()=>release();window.addEventListener('blur',blur);const visibility=()=>{if(document.hidden)release();};document.addEventListener('visibilitychange',visibility);
  return()=>{alive=false;release();if(timer)clearInterval(timer);window.removeEventListener('blur',blur);document.removeEventListener('visibilitychange',visibility);ws?.close();if(socket.current===ws)socket.current=null;void writer?.abort().catch(()=>{});decoder?.dispose();};
 },[sessionId,revision,version,release]);
 React.useEffect(()=>{if(!enabled)release();},[enabled,release]);
 const position=(clientX:number,clientY:number)=>{const c=canvas.current;if(!c||!c.width||!c.height)return null;const r=c.getBoundingClientRect();return{x:Math.max(0,Math.min(c.width-1,Math.floor((clientX-r.left)/r.width*c.width))),y:Math.max(0,Math.min(c.height-1,Math.floor((clientY-r.top)/r.height*c.height))),width:c.width,height:c.height};};
 React.useEffect(()=>{
  const element=canvas.current;if(!element)return;
  const wheel=(e:WheelEvent)=>{if(!enabled)return;e.preventDefault();const p=position(e.clientX,e.clientY);if(p)send({type:'scroll',...p,dx:Math.max(-1,Math.min(1,-e.deltaX/100)),dy:Math.max(-1,Math.min(1,-e.deltaY/100))});};
  element.addEventListener('wheel',wheel,{passive:false});return()=>element.removeEventListener('wheel',wheel);
 },[enabled,send]);
 const pointer=(e:React.PointerEvent<HTMLCanvasElement>,action:number)=>{
  if(!enabled)return;const p=position(e.clientX,e.clientY);if(!p)return;
  let entry=pointers.current.get(e.pointerId);
  if(action===0){if(e.button!==0||pointers.current.size>=10)return;const used=new Set([...pointers.current.values()].map(v=>v.id));let id=0;while(used.has(id))id++;entry={id,last:0};pointers.current.set(e.pointerId,entry);e.currentTarget.focus({preventScroll:true});e.currentTarget.setPointerCapture(e.pointerId);}
  if(!entry)return;e.preventDefault();const now=performance.now();if(action===2&&now-entry.last<16)return;entry.last=now;
  send({type:'touch',action,pointer:entry.id,...p});if(action===1||action===3)pointers.current.delete(e.pointerId);
 };
 const key=(e:React.KeyboardEvent<HTMLCanvasElement>,up:boolean)=>{
  if(!enabled||e.nativeEvent.isComposing)return;
  if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='v')return;
  let code=keys[e.key];if(!code&&(e.ctrlKey||e.metaKey)&&/^[a-z]$/i.test(e.key))code=e.key.toUpperCase().charCodeAt(0)-65+29;
  if(code){e.preventDefault();if(up){const held=pressed.current.get(e.code);if(held!==undefined){send({type:'key',keycode:held,action:1,meta:0});pressed.current.delete(e.code);}}else{send({type:'key',keycode:code,action:0,meta:(e.ctrlKey?4096:0)|(e.shiftKey?1:0)|(e.altKey?2:0)|(e.metaKey?65536:0)});pressed.current.set(e.code,code);}return;}
  if(!up&&!e.ctrlKey&&!e.metaKey&&Array.from(e.key).length===1){e.preventDefault();send({type:'text',text:e.key});}
 };
 const tapKey=(keycode:number)=>{if(!enabled)return;send({type:'key',keycode,action:0});send({type:'key',keycode,action:1});};
 const inputText=()=>{if(!enabled||!text)return;if(new TextEncoder().encode(text).length>4096){setError(tr("一次输入请控制在 4096 字节以内"));return;}send({type:'text',text});setText('');};
 return <div className={styles.panel} ref={panel}>
  <div className={styles.display}>
   <canvas ref={canvas} aria-label={tr("安卓实时画面")} tabIndex={0} className={metrics.frames?styles.canvas:styles.hiddenCanvas} style={{cursor:enabled?'crosshair':'default'}}
    onPointerDown={e=>pointer(e,0)} onPointerMove={e=>pointer(e,2)} onPointerUp={e=>pointer(e,1)} onPointerCancel={e=>pointer(e,3)} onLostPointerCapture={e=>pointer(e,3)} onContextMenu={e=>e.preventDefault()}
    onKeyDown={e=>key(e,false)} onKeyUp={e=>key(e,true)} onBlur={release}
    onPaste={e=>{if(!enabled)return;e.preventDefault();const value=e.clipboardData.getData('text');if(value&&new TextEncoder().encode(value).length<=4096)send({type:'text',text:value});}}
/>
   {!metrics.frames&&(fallback??<div className={styles.placeholder}><Smartphone size={30}/><p>{status}</p></div>)}
   {metrics.frames>0&&status==='连接已断开'&&<div className={styles.stale}>{tr("连接已断开 · 画面已停止")}</div>}
  </div>
  <div className={styles.info} role="status"><span className={status==='实时连接'?styles.online:''}>{status}</span>{metrics.frames>0&&<span>{metrics.width} × {metrics.height} · {metrics.fps} {" "}{"fps"}</span>}</div>
  {error&&<p className={styles.error} role="alert">{error}</p>}
  <div className={styles.controls}><Button size="sm" variant="outline" onClick={reconnect}><RefreshCw size={13}/>{tr("重连画面")}</Button><Button size="sm" variant="outline" aria-label={tr("全屏操作设备")} onClick={()=>{if(document.fullscreenElement)void document.exitFullscreen();else void panel.current?.requestFullscreen?.().catch(()=>setError(tr("浏览器不允许全屏")));}}><Maximize size={13}/>{tr("全屏")}</Button></div>
  {canControl&&<><div className={styles.controls}><Button size="sm" variant="outline" disabled={!enabled} onClick={()=>tapKey(4)}><ArrowLeft size={13}/>{tr("返回")}</Button><Button size="sm" variant="outline" disabled={!enabled} onClick={()=>tapKey(3)}><House size={13}/>{tr("主页")}</Button><Button size="sm" variant="outline" disabled={!enabled} onClick={()=>tapKey(187)}>{tr("最近任务")}</Button></div><div className={styles.text}><Input value={text} type="password" autoComplete="off" aria-label={tr("输入到安卓设备")} placeholder={tr("文本、中文或验证码")} disabled={!enabled} onChange={e=>setText(e.target.value)} onKeyDown={e=>{if(e.key==='Enter'&&!e.nativeEvent.isComposing)inputText();}}/><Button size="sm" disabled={!enabled||!text} onClick={inputText}>{tr("输入")}</Button></div><p className={styles.hint}>{tr("直接点击、拖动或长按画面；滚轮滑动。点击画面后可用键盘，也可粘贴文字。")}</p></>}
 </div>;
}
