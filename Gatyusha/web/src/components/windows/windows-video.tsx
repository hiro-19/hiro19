"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";

import { useCallback, useEffect, useRef, useState } from "react";
import { Maximize, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { auth } from "@/lib/auth";

type Props = { deviceId: string; controlId?: string; onControlLost?: (reason?:string) => void };
const special: Record<string, number> = { Backspace:8, Tab:9, Enter:13, Shift:16, Control:17, Alt:18, Pause:19, CapsLock:20, Escape:27, Space:32, PageUp:33, PageDown:34, End:35, Home:36, ArrowLeft:37, ArrowUp:38, ArrowRight:39, ArrowDown:40, Insert:45, Delete:46, Meta:91, ContextMenu:93, NumLock:144, ScrollLock:145 };
const keyCode = (e: React.KeyboardEvent) => special[e.key] ?? (/^Key[A-Z]$/.test(e.code) ? e.code.charCodeAt(3) : /^Digit[0-9]$/.test(e.code) ? e.code.charCodeAt(5) : /^F([1-9]|1[0-2])$/.test(e.key) ? 111+Number(e.key.slice(1)) : 0);

export function WindowsVideo({deviceId, controlId, onControlLost}:Props) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const canvas=useRef<HTMLCanvasElement>(null),panel=useRef<HTMLDivElement>(null),keyboard=useRef<HTMLTextAreaElement>(null),socket=useRef<WebSocket|null>(null);
  const grant=useRef({revision:"",canControl:false}),sequence=useRef(0),lastMove=useRef(0),composing=useRef(false),held=useRef(new Set<number>()),lost=useRef(onControlLost);
  lost.current=onControlLost;
  const [version,setVersion]=useState(0),[status,setStatus]=useState("连接中"),[error,setError]=useState(""),[permission,setPermission]=useState(false),[metrics,setMetrics]=useState({width:0,height:0,frames:0,fps:0,latency:0}),[text,setText]=useState("");
  const acknowledgements=useRef(new Map<number,number>());
  const release=useCallback(()=>{held.current.clear();if(socket.current?.readyState===WebSocket.OPEN)socket.current.send(JSON.stringify({type:"release"}));},[]);
  const send=useCallback((event:Record<string,unknown>)=>{
    const ws=socket.current;if(!grant.current.canControl||ws?.readyState!==WebSocket.OPEN||document.hidden)return;
    const n=++sequence.current;acknowledgements.current.set(n,performance.now());
    if(acknowledgements.current.size>200)acknowledgements.current.delete(acknowledgements.current.keys().next().value!);
    ws.send(JSON.stringify({type:"input",revision:grant.current.revision,sequence:n,event}));
  },[]);
  useEffect(()=>{
    let alive=true,ws:WebSocket|undefined,decoder:import('@yume-chan/scrcpy-decoder-tinyh264').TinyH264Decoder|undefined,writer:any,timer:ReturnType<typeof setInterval>|undefined,retry:ReturnType<typeof setTimeout>|undefined;
    let chain=Promise.resolve(),queued=0,fed=0,videoEpoch=0,configured=false,awaitingKeyframe=false,configurationData:Uint8Array|undefined,oldFrames=0,frameBoundary=0,oldTime=performance.now(),started=performance.now(),lastVideo=performance.now(),lastRendered=performance.now(),lastRefresh=0,fatal=false,suspended=false,failureMessage="";
    grant.current={revision:"",canControl:false};sequence.current=0;acknowledgements.current.clear();setPermission(false);setError("");
    const fail=(message:string)=>{if(!alive)return;failureMessage=message;setError(message);setStatus(fatal?"无法连接桌面":"正在恢复画面");grant.current.canControl=false;setPermission(false);ws?.close();};
    const connect=async()=>{
      if(document.hidden){setStatus("页面隐藏，投屏已暂停");return;}
      setStatus("连接中");
      const {TinyH264Decoder}=await import('@yume-chan/scrcpy-decoder-tinyh264');if(!alive||!canvas.current)return;
      decoder=new TinyH264Decoder({canvas:canvas.current});writer=decoder.writable.getWriter();
      const url=new URL('/api/windows/live/browser',location.href);url.protocol=location.protocol==='https:'?'wss:':'ws:';
      ws=new WebSocket(url);socket.current=ws;ws.binaryType='arraybuffer';
      ws.onopen=()=>ws?.send(JSON.stringify({type:'auth',token:auth.getToken(),device_id:deviceId,...(controlId?{control_id:controlId}:{})}));
      ws.onerror=()=>{if(alive)setError(tr("实时通道连接失败"));};
      ws.onclose=()=>{
        if(!alive)return;release();grant.current.canControl=false;setPermission(false);setStatus(document.hidden?"页面隐藏，投屏已暂停":fatal?"无法连接桌面":"正在恢复画面");
        if(controlId){lost.current?.(failureMessage||"实时通道已断开，人工控制已释放，请重新申请");return;}
        if(!fatal&&!document.hidden)retry=setTimeout(()=>{if(alive)setVersion(n=>n+1);},750);
      };
      ws.onmessage=e=>{
        if(!alive)return;
        if(typeof e.data==='string'){
          try{
            const m=JSON.parse(e.data);
            if(m.type==='error'){fatal=/其他页面|过期|更新Windows连接器|过多/.test(m.message);fail(m.message);}
            else if(m.type==='suspended'){suspended=true;release();grant.current.canControl=false;setPermission(false);setError('');setStatus(m.message||'等待Windows桌面恢复');}
            else if(m.type==='reconnecting'){grant.current.canControl=false;setPermission(false);setStatus(m.message||"正在同步桌面");}
            else if(m.type==='input_error'){release();setError(m.message);}
            else if(m.type==='starting'||m.type==='meta'){if(controlId&&m.can_control!==true){fatal=true;fail('人工控制会话已释放，请重新申请');return;}grant.current={revision:String(m.revision),canControl:m.can_control===true};setPermission(m.can_control===true);if(m.type==='starting'){suspended=false;videoEpoch++;configured=false;configurationData=undefined;awaitingKeyframe=false;frameBoundary=decoder?.framesRendered??0;fed=frameBoundary;started=performance.now();lastVideo=started;lastRendered=started;}setError("");if((decoder?.framesRendered??0)===0)setStatus(m.type==='meta'?"等待首帧":"正在同步桌面");else setStatus("正在恢复桌面画面");}
            else if(m.type==='input_ack'){const at=acknowledgements.current.get(m.sequence);if(at){setMetrics(v=>({...v,latency:Math.round(performance.now()-at)}));acknowledgements.current.delete(m.sequence);}}
          }catch{fail("实时通道数据无效");}return;
        }
        const bytes=new Uint8Array(e.data as ArrayBuffer);if(bytes.length<13){fail("视频数据无效");return;}
        const header=new DataView(bytes.buffer,bytes.byteOffset,12),flags=header.getBigUint64(0),size=header.getUint32(8);
        if(size!==bytes.length-12){fail("视频数据长度无效");return;}
        const configuration=(flags&(BigInt(1)<<BigInt(63)))!==BigInt(0),keyframe=(flags&(BigInt(1)<<BigInt(62)))!==BigInt(0);lastVideo=performance.now();
        if(configuration){configured=true;configurationData=bytes.subarray(12);fed=decoder?.framesRendered??0;}
        if(!configuration&&!configured)return;
        const lag=fed-(decoder?.framesRendered??0);
        if(!configuration&&(queued>=6||lag>=10))awaitingKeyframe=true;
        if(!configuration&&awaitingKeyframe&&(!keyframe||queued>=6))return;
        const reset=!configuration&&awaitingKeyframe&&keyframe; if(reset){awaitingKeyframe=false;fed=decoder?.framesRendered??0;}
        if(!configuration)fed++;
        queued++;const epoch=videoEpoch,savedConfiguration=configurationData;
        chain=chain.then(async()=>{if(!alive||epoch!==videoEpoch)return;const data=bytes.subarray(12);if(reset&&savedConfiguration)await writer.write({type:'configuration',data:savedConfiguration});if(!alive||epoch!==videoEpoch)return;await writer.write(configuration?{type:'configuration',data}:{type:'data',data,keyframe,pts:flags&((BigInt(1)<<BigInt(62))-BigInt(1))});}).catch(e=>{if(epoch===videoEpoch)fail("画面解码失败："+String(e.message??e));}).finally(()=>queued--);
      };
      timer=setInterval(()=>{
        if(!alive||!decoder||suspended)return;const now=performance.now(),frames=decoder.framesRendered,fps=Math.round((frames-oldFrames)*1000/Math.max(1,now-oldTime)),width=decoder.width,height=decoder.height;
        if(frames!==oldFrames)lastRendered=now;
        if(frames)setMetrics(v=>({...v,width,height,frames,fps}));oldFrames=frames;oldTime=now;
        if(frames>frameBoundary&&ws?.readyState===WebSocket.OPEN)setStatus("实时连接");
        if((frames===frameBoundary&&now-started>15000)||(frames>frameBoundary&&(now-lastVideo>8000||now-lastRendered>5000))){
          if(ws?.readyState===WebSocket.OPEN&&now-lastRefresh>10000){lastRefresh=now;lastVideo=now;started=now;setStatus("正在恢复画面");ws.send(JSON.stringify({type:'refresh'}));}
        }
      },1000);
    };
    void connect().catch(e=>fail(String(e.message??e)));
    const blur=()=>release(),visibility=()=>{if(document.hidden){release();ws?.close();if(controlId)lost.current?.("页面已进入后台，人工控制已释放");setStatus("页面隐藏，投屏已暂停");}else if(!controlId)setVersion(n=>n+1);};
    window.addEventListener('blur',blur);document.addEventListener('visibilitychange',visibility);
    return()=>{alive=false;release();if(timer)clearInterval(timer);if(retry)clearTimeout(retry);window.removeEventListener('blur',blur);document.removeEventListener('visibilitychange',visibility);ws?.close();if(socket.current===ws)socket.current=null;void writer?.abort().catch(()=>{});decoder?.dispose();};
  },[deviceId,controlId,version,release]);
  const enabled=permission&&metrics.frames>0&&status==='实时连接';
  const position=(x:number,y:number)=>{const r=canvas.current?.getBoundingClientRect();return r?{x:Math.max(0,Math.min(1,(x-r.left)/r.width)),y:Math.max(0,Math.min(1,(y-r.top)/r.height))}:null;};
  const pointer=(e:React.PointerEvent<HTMLCanvasElement>,action:string)=>{
    if(!enabled)return;e.preventDefault();const p=position(e.clientX,e.clientY);if(!p)return;
    if(action==='down'){keyboard.current?.focus({preventScroll:true});e.currentTarget.setPointerCapture(e.pointerId);}
    if(action==='move'){const now=performance.now();if(now-lastMove.current<16)return;lastMove.current=now;}
    send({type:'pointer',action,button:e.button===2?1:e.button===1?2:0,...p});
  };
  useEffect(()=>{
    const c=canvas.current;if(!c)return;const wheel=(e:WheelEvent)=>{if(!enabled)return;e.preventDefault();const p=position(e.clientX,e.clientY);if(p)send({type:'wheel',...p,delta:Math.max(-1200,Math.min(1200,Math.round(-e.deltaY*(e.deltaMode===1?40:1))))});};
    c.addEventListener('wheel',wheel,{passive:false});return()=>c.removeEventListener('wheel',wheel);
  },[enabled,send]);
  const key=(e:React.KeyboardEvent,up:boolean)=>{
    if(!enabled||e.nativeEvent.isComposing||composing.current||e.key==='Process'||e.key==='Unidentified')return;
    if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='v')return;
    const code=keyCode(e);
    if(up){if(code&&held.current.delete(code)){send({type:'key',keycode:code,action:'up'});e.preventDefault();}return;}
    if((e.ctrlKey||e.altKey||e.metaKey||e.key.length>1)&&code){e.preventDefault();held.current.add(code);send({type:'key',keycode:code,action:'down'});}
    // Printable characters and IME go through the textarea input event as Unicode.
  };
  const inputText=(value:string)=>{if(!value)return;if(new TextEncoder().encode(value).length>4096){setError(tr("单次输入不能超过4096字节"));return;}send({type:'text',text:value});};
  const tap=(codes:number[])=>{codes.forEach(keycode=>send({type:'key',keycode,action:'down'}));[...codes].reverse().forEach(keycode=>send({type:'key',keycode,action:'up'}));};
  return <div ref={panel} className="relative space-y-3 rounded border bg-background p-3 fullscreen:bg-background">
    <div className="relative flex min-h-56 items-center justify-center overflow-hidden rounded bg-black">
      <canvas ref={canvas} aria-label={tr("Windows实时桌面")} className={metrics.frames?'block max-h-[70vh] max-w-full touch-none':'absolute h-px w-px opacity-0'} style={{cursor:enabled?'default':'not-allowed'}}
        onPointerDown={e=>pointer(e,'down')} onPointerMove={e=>pointer(e,'move')} onPointerUp={e=>pointer(e,'up')} onPointerCancel={release} onLostPointerCapture={release} onContextMenu={e=>e.preventDefault()}/>
      {!metrics.frames&&<p className="p-8 text-sm text-white/70">{status}</p>}
      {metrics.frames>0&&status!=='实时连接'&&<div className="absolute inset-0 flex items-center justify-center bg-black/60 text-sm text-white">{status}</div>}
      <textarea ref={keyboard} aria-label={tr("Windows键盘输入")} autoComplete="off" autoCapitalize="off" spellCheck={false} className="absolute bottom-0 left-0 h-px w-px resize-none opacity-0" disabled={!enabled}
        onKeyDown={e=>key(e,false)} onKeyUp={e=>key(e,true)} onBlur={release}
        onCompositionStart={()=>{composing.current=true;}} onCompositionEnd={e=>{composing.current=false;inputText(e.currentTarget.value);e.currentTarget.value='';}}
        onChange={e=>{if(!composing.current){inputText(e.target.value);e.target.value='';}}}
        onPaste={e=>{if(!enabled)return;e.preventDefault();inputText(e.clipboardData.getData('text'));}}/>
    </div>
    <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground" role="status"><span>{status}</span>{metrics.frames>0&&<span>{metrics.width} × {metrics.height} · {metrics.fps} {" "}{"fps"}{metrics.latency>0?tr(" · 输入往返 {{v0}} ms", {v0: metrics.latency}):''}</span>}<span>{permission?tr("可人工操作"):tr("仅查看")}</span>
      <Button size="sm" variant="outline" onClick={()=>{release();if(socket.current?.readyState===WebSocket.OPEN){setStatus("正在恢复画面");socket.current.send(JSON.stringify({type:'refresh'}));}else setVersion(v=>v+1);}}><RefreshCw size={14}/>{tr("刷新画面")}</Button><Button size="sm" variant="outline" onClick={()=>{if(document.fullscreenElement)void document.exitFullscreen();else void panel.current?.requestFullscreen?.().catch(()=>setError(tr("浏览器不允许全屏")));}}><Maximize size={14}/>{tr("全屏")}</Button>
    </div>
    {error&&<p role="alert" className="text-sm text-destructive">{error}</p>}
    {permission&&<><div className="flex flex-wrap items-center gap-2"><Button size="sm" variant="outline" disabled={!enabled} onClick={()=>tap([91])}>{tr("开始菜单")}</Button><Button size="sm" variant="outline" disabled={!enabled} onClick={()=>tap([18,9])}>Alt+Tab</Button><Button size="sm" variant="outline" disabled={!enabled} onClick={()=>tap([27])}>{tr("Esc")}</Button><Button size="sm" variant="outline" disabled={!enabled} onClick={()=>tap([13])}>{tr("回车")}</Button><Button size="sm" variant="outline" disabled={!enabled} onClick={release}>{tr("松开所有按键")}</Button></div>
      <div className="flex gap-2"><input aria-label={tr("发送到Windows的文字")} className="h-9 min-w-0 flex-1 rounded border bg-background px-3 text-sm" value={text} autoComplete="off" disabled={!enabled} placeholder={tr("中文、密码或长文本，也可直接点击画面输入和粘贴")} onChange={e=>setText(e.target.value)}/><Button size="sm" disabled={!enabled||!text} onClick={()=>{inputText(text);setText('');}}>{tr("发送文字")}</Button></div>
      <p className="text-xs text-muted-foreground">{tr("支持点击、双击、右键、拖动、滚轮、键盘组合键和中文输入。点击画面后操作；浏览器保留的快捷键可使用上方按钮。")}</p></>}
  </div>;
}
