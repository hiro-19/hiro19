import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {WebSocket} from 'ws';
import {randomUUID} from 'node:crypto';
import {WindowsLiveRelay,validWindowsInput} from '../src/domains/windows/live.ts';
import {AndroidLiveRelay} from '../src/domains/android/live.ts';

test('Windows input validation bounds coordinates, keys, scroll and Unicode payloads',()=>{
 assert.equal(validWindowsInput({type:'pointer',action:'down',button:0,x:0,y:1}),true);
 for(const event of [{type:'pointer',action:'move',button:0,x:NaN,y:0},{type:'pointer',action:'up',button:3,x:0,y:0},{type:'key',action:'down',keycode:0},{type:'wheel',delta:1201,x:0,y:0},{type:'text',text:'中'.repeat(2000)},{type:'shell'}])assert.equal(validWindowsInput(event),false);
 assert.equal(validWindowsInput({type:'text',text:'测试 Unicode 😀'}),true);
});

test('Windows and Android relays share HTTP upgrades, fence stale input and release manual leases',{timeout:10000},async()=>{
 const deviceId=randomUUID(),nodeId=randomUUID(),controlId=randomUUID();let stopped=0;
 let grant:any={device_id:deviceId,node_id:nodeId,node_epoch:'1',runtime_generation:1,desktop_id:'desktop',boot_id:'boot',environment_id:null,task_id:null,fence:'0',control_revision:'readonly',control_owner:'none',can_control:false,manual_control_id:null,lease_remaining_ms:1500,live_available:true};
 let nodeEpoch='1';
 const service:any={authenticate:async(t:string)=>{if(t!=='node')throw Error('bad node');return{id:nodeId,epoch:nodeEpoch,kind:'desktop'};},liveDevice:async()=>({...grant}),renewDeviceControl:async()=>true,stopDeviceControl:async()=>{stopped++;}};
 const auth:any={verifyToken:async(t:string)=>t==='user'},android=new AndroidLiveRelay({enabled:true} as any,auth),relay=new WindowsLiveRelay(service,auth),server=createServer();android.attach(server);relay.attach(server);server.listen(0,'127.0.0.1');await once(server,'listening');const base='ws://127.0.0.1:'+(server.address() as any).port,sockets:WebSocket[]=[];
 const connect=async(path:string,body:object)=>{const ws=new WebSocket(base+path);sockets.push(ws);await once(ws,'open');const received:any[]=[];ws.on('message',(b,binary)=>received.push(binary?Buffer.from(b as Buffer):JSON.parse(String(b))));ws.send(JSON.stringify(body));return{ws,received};};
 const wait=async(fn:()=>boolean)=>{const until=Date.now()+2500;while(!fn()){assert.ok(Date.now()<until,'message timeout');await new Promise(r=>setTimeout(r,10));}};
 try{
  const bad=await connect('/api/windows/live/browser',{type:'auth',token:'invalid',device_id:deviceId});await once(bad.ws,'close');assert.ok(bad.received.some(m=>m.type==='error'));
  const node=await connect('/api/windows/live/node',{type:'auth',token:'node',epoch:'1'});await wait(()=>node.received.some(m=>m.type==='ready'));
  const user=await connect('/api/windows/live/browser',{type:'auth',token:'user',device_id:deviceId});await wait(()=>node.received.some(m=>m.type==='start'));const stream=node.received.find(m=>m.type==='start').stream_id;
  user.ws.send(JSON.stringify({type:'input',sequence:1,revision:'readonly',event:{type:'key',keycode:13,action:'down'}}));await wait(()=>user.received.some(m=>m.type==='input_error'));assert.equal(node.received.some(m=>m.type==='input'),false);
  const frame=Buffer.alloc(13);frame[0]=64;frame.writeUInt32BE(1,8);frame[12]=1;node.ws.send(Buffer.concat([Buffer.from(stream),frame]));await wait(()=>user.received.some(Buffer.isBuffer));assert.deepEqual(user.received.find(Buffer.isBuffer),frame);
  grant={...grant,control_revision:'task:2',can_control:true,control_owner:'human'};
  await wait(()=>user.received.filter(m=>m.type==='starting').length===2);
  assert.equal(user.ws.readyState,WebSocket.OPEN,'task takeover updates the existing video socket');assert.equal(stopped,0);
  const viewer=[...(relay as any).viewers.values()][0] as any;let buffered=0;
  Object.defineProperty(viewer.ws,'bufferedAmount',{configurable:true,get:()=>buffered});
  const packet=(flags:number)=>{const b=Buffer.alloc(13);b[0]=flags;b.writeUInt32BE(1,8);b[12]=1;return b;};
  const video=(b:Buffer)=>node.ws.send(Buffer.concat([Buffer.from(stream),b]));
  video(packet(128));await wait(()=>user.received.filter(Buffer.isBuffer).length===2);
  buffered=2*1024*1024;video(packet(0));await new Promise(r=>setTimeout(r,20));
  buffered=0;video(packet(0));await new Promise(r=>setTimeout(r,20));assert.equal(user.received.filter(Buffer.isBuffer).length,2,'dependent frames are skipped during and after congestion');
  video(packet(64));await wait(()=>user.received.filter(Buffer.isBuffer).length===4);assert.equal(user.ws.readyState,WebSocket.OPEN,'keyframe recovery preserves the transport');
  const starts=node.received.filter(m=>m.type==='start').length;viewer.started=Date.now()-3000;user.ws.send(JSON.stringify({type:'refresh'}));
  await wait(()=>node.received.filter(m=>m.type==='start').length===starts+1);assert.equal(user.ws.readyState,WebSocket.OPEN,'refresh restarts capture without closing the browser or releasing control');
  node.ws.send(JSON.stringify({type:'error',stream_id:stream,message:'视频编码停止：[gdigrab] Failed to capture image (error 5)'}));
  await wait(()=>user.received.some(m=>m.type==='suspended'));assert.equal(user.ws.readyState,WebSocket.OPEN,'capture failure before the next heartbeat preserves the socket');
  grant={...grant,desktop_available:false};assert.equal(user.ws.readyState,WebSocket.OPEN,'RDP disconnect preserves the browser connection');
  grant={...grant,desktop_available:true,desktop_id:'new-desktop',runtime_generation:2};const beforeReconnect=user.received.filter(m=>m.type==='starting').length;
  await wait(()=>user.received.filter(m=>m.type==='starting').length>beforeReconnect);assert.equal(user.ws.readyState,WebSocket.OPEN,'RDP session recovery restarts capture automatically');
  nodeEpoch='2';grant={...grant,node_epoch:'2'};const replacement=await connect('/api/windows/live/node',{type:'auth',token:'node',epoch:'2'});await wait(()=>replacement.received.some(m=>m.type==='start'));assert.equal(user.ws.readyState,WebSocket.OPEN,'new same-device connector attaches to the existing viewer');
  user.ws.close();await once(user.ws,'close');assert.equal(stopped,0,'task viewer never releases an unrelated idle lease');
  grant={...grant,control_revision:'device:'+controlId,can_control:true,control_owner:'human',manual_control_id:controlId};
  const priorStarts=replacement.received.filter(m=>m.type==='start').length;
  const human=await connect('/api/windows/live/browser',{type:'auth',token:'user',device_id:deviceId,control_id:controlId});await wait(()=>replacement.received.filter(m=>m.type==='start').length===priorStarts+1);
  human.ws.send(JSON.stringify({type:'input',sequence:1,revision:grant.control_revision,event:{type:'pointer',action:'down',button:0,x:.5,y:.5}}));await wait(()=>replacement.received.some(m=>m.type==='input'));
  human.ws.send(JSON.stringify({type:'input',sequence:1,revision:grant.control_revision,event:{type:'pointer',action:'up',button:0,x:.5,y:.5}}));await wait(()=>human.received.some(m=>m.type==='input_error'));assert.equal(replacement.received.filter(m=>m.type==='input').length,1,'duplicate input is not replayed');
  grant={...grant,can_control:false,manual_control_id:null,control_revision:'readonly'};await once(human.ws,'close');await wait(()=>stopped===1);
 }finally{for(const ws of sockets)ws.terminate();relay.close();android.close();await new Promise<void>(r=>server.close(()=>r()));}
});


test('Fresh desktop opened during RDP disconnect waits for the node and resumes on the same socket',{timeout:10000},async()=>{
 const deviceId=randomUUID(),nodeId=randomUUID();let available=false;
 const service:any={authenticate:async()=>({id:nodeId,epoch:'1',kind:'desktop'}),liveDevice:async()=>({device_id:deviceId,node_id:nodeId,node_epoch:'1',runtime_generation:1,desktop_id:'desktop',boot_id:'boot',environment_id:null,fence:'0',control_revision:'readonly',control_owner:'none',can_control:false,manual_control_id:null,live_available:true,desktop_available:available})};
 const relay=new WindowsLiveRelay(service,{verifyToken:async()=>true} as any),server=createServer(),sockets:WebSocket[]=[];relay.attach(server);server.listen(0,'127.0.0.1');await once(server,'listening');const base='ws://127.0.0.1:'+(server.address() as any).port;
 const connect=async(path:string,body:object)=>{const ws=new WebSocket(base+path);sockets.push(ws);await once(ws,'open');const received:any[]=[];ws.on('message',(b,binary)=>received.push(binary?Buffer.from(b as Buffer):JSON.parse(String(b))));ws.send(JSON.stringify(body));return{ws,received};};
 const wait=async(fn:()=>boolean)=>{const until=Date.now()+2500;while(!fn()){assert.ok(Date.now()<until,'message timeout');await new Promise(r=>setTimeout(r,10));}};
 try{
  const user=await connect('/api/windows/live/browser',{type:'auth',token:'user',device_id:deviceId});await wait(()=>user.received.some(m=>m.type==='suspended'));
  const viewer=[...(relay as any).viewers.values()][0];viewer.started=Date.now()-3000;user.ws.send(JSON.stringify({type:'refresh'}));
  await new Promise(r=>setTimeout(r,500));assert.equal(user.ws.readyState,WebSocket.OPEN);assert.equal(user.received.some(m=>m.type==='error'),false);
  const node=await connect('/api/windows/live/node',{type:'auth',token:'node',epoch:'1'});await wait(()=>node.received.some(m=>m.type==='ready'));
  await new Promise(r=>setTimeout(r,500));assert.equal(node.received.some(m=>m.type==='start'),false,'locked session must not loop capture starts');
  available=true;await wait(()=>node.received.some(m=>m.type==='start'));await wait(()=>user.received.some(m=>m.type==='starting'));
  const stream=node.received.find(m=>m.type==='start').stream_id,b=Buffer.alloc(13);b[0]=64;b.writeUInt32BE(1,8);node.ws.send(Buffer.concat([Buffer.from(stream),b]));await wait(()=>user.received.some(Buffer.isBuffer));assert.equal(user.ws.readyState,WebSocket.OPEN);assert.equal(user.received.some(m=>m.type==='error'),false);
 }finally{for(const ws of sockets)ws.terminate();relay.close();await new Promise<void>(r=>server.close(()=>r()));}
});
