import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {WebSocket} from 'ws';
import {randomUUID} from 'node:crypto';
import {AndroidLiveRelay} from '../src/domains/android/live.ts';
// @ts-ignore Connector is dependency-free native ESM.
import {encodeControl,cleanupScrcpyResources} from '../../android-runtime/connector/scrcpy.mjs';
// @ts-ignore Connector is dependency-free native ESM.
import {LiveChannel} from '../../android-runtime/connector/live.mjs';

test('scrcpy controls preserve complete gestures, Unicode and scroll protocol scale',()=>{
 const down=encodeControl({type:'touch',action:0,pointer:0,x:360,y:940,width:720,height:1280},720,1280);
 assert.equal(down.length,32);assert.equal(down[0],2);assert.equal(down.readUInt32BE(10),360);assert.equal(down.readUInt32BE(14),940);assert.equal(down.readUInt16BE(22),65535);
 const scroll=encodeControl({type:'scroll',x:360,y:940,width:720,height:1280,dx:0,dy:-1},720,1280);assert.equal(scroll.readInt16BE(15),-2048);
 const text=encodeControl({type:'text',text:'测试账号'},720,1280);assert.equal(text[0],9);assert.equal(text[9],1);assert.equal(text.subarray(14).toString(),'测试账号');
 assert.throws(()=>encodeControl({type:'touch',action:0,pointer:0,x:720,y:100,width:720,height:1280},720,1280));
 assert.throws(()=>encodeControl({type:'shell',command:'id'},720,1280));
 assert.throws(()=>encodeControl({type:'text',text:'a'.repeat(4097)},720,1280));
});

test('connector uses the runtime monotonic clock and rejects stale fences before input',async()=>{
 const grant={device_id:'d',session_id:'s',runtime_generation:1,transport:{serial:'owned'},stable_identity:'identity',fence_epoch:'3',control_revision:'2',control_owner:'human'};
 const runtime={bindings:new Map([['d',{identity:'identity',runtime_generation:1,transport:{serial:'owned'}}]]),grants:new Map([['s',{...grant,until:2000}]]),now:()=>1000,store:{value:{sessions:{s:{cleaned:false,device_id:'d'}}}}};
 const channel=new LiveChannel({client:{},epoch:'1',runtime,adb:{}});
 try{assert.equal(!!channel.valid(grant),true);assert.equal(!!channel.valid({...grant,fence_epoch:'2'}),false);assert.equal(!!channel.valid({...grant,control_revision:'1'}),false);runtime.now=()=>3000;assert.equal(!!channel.valid(grant),false);}finally{await channel.close();}
});

test('crash recovery removes only a stream-owned ADB forward',async()=>{
 const calls:string[][]=[];let target='localabstract:scrcpy_12345678';const adb={device:async(_serial:string,args:string[])=>{calls.push(args);return{stdout:'owned tcp:12345 '+target+'\n',code:0};}};
 const resource={id:'12345678',remote:'/data/local/tmp/gatyusha-scrcpy-12345678.jar',port:12345};await cleanupScrcpyResources(adb,'owned',resource);
 assert.ok(calls.some(c=>c.join(' ')==='forward --remove tcp:12345'));calls.length=0;target='localabstract:other-owner';await cleanupScrcpyResources(adb,'owned',resource);
 assert.equal(calls.some(c=>c.includes('--remove')),false);await assert.rejects(()=>cleanupScrcpyResources(adb,'owned',{...resource,remote:'/data/app/unowned.apk'}));
});

test('authenticated video relay rejects readonly/stale input and revokes an old stream',{timeout:10000},async()=>{
 const sid=randomUUID(),nodeId=randomUUID();let grant={session_id:sid,id:sid,node_id:nodeId,device_id:randomUUID(),connection_epoch:'1',runtime_generation:1,fence_epoch:'1',control_revision:'1',control_owner:'worker',can_control:false,lease_remaining_ms:30000};
 const service:any={enabled:true,channel:{authenticate:async(token:string)=>{if(token!=='node-test')throw Error('bad node');return{id:nodeId,connection_epoch:'1'};}}};
 const relay=new AndroidLiveRelay(service,{verifyToken:async(t:string)=>t==='user-test'} as any);relay.authorize=async()=>({...grant});const server=createServer();relay.attach(server);server.listen(0,'127.0.0.1');await once(server,'listening');const base='ws://127.0.0.1:'+(server.address() as any).port;
 const sockets:WebSocket[]=[];
 const connect=async(path:string,auth:object)=>{const ws=new WebSocket(base+path);sockets.push(ws);await once(ws,'open');const received:any[]=[];ws.on('message',(data,binary)=>received.push(binary?Buffer.from(data as Buffer):JSON.parse(String(data))));ws.send(JSON.stringify(auth));return{ws,received};};
 const wait=async(fn:()=>boolean)=>{const until=Date.now()+2000;while(!fn()){assert.ok(Date.now()<until,'message timeout');await new Promise(r=>setTimeout(r,10));}};
 try{
  const unauthorized=await connect('/api/android/live/browser',{type:'auth',token:'invalid',session_id:sid});await once(unauthorized.ws,'close');assert.ok(unauthorized.received.some(m=>m.type==='error'));
  const node=await connect('/api/android/live/node',{type:'auth',token:'node-test',epoch:'1'});await wait(()=>node.received.some(m=>m.type==='ready'));
  const user=await connect('/api/android/live/browser',{type:'auth',token:'user-test',session_id:sid});await wait(()=>node.received.some(m=>m.type==='start'));const stream=node.received.find(m=>m.type==='start').stream_id;
  user.ws.send(JSON.stringify({type:'input',revision:'1',event:{type:'key',keycode:4,action:0}}));await wait(()=>user.received.some(m=>m.type==='input_error'));assert.equal(node.received.some(m=>m.type==='input'),false);
  const frame=Buffer.alloc(13);frame[0]=64;frame.writeUInt32BE(1,8);frame[12]=1;node.ws.send(Buffer.concat([Buffer.from(stream),frame]));await wait(()=>user.received.some(Buffer.isBuffer));assert.deepEqual(user.received.find(Buffer.isBuffer),frame);
  grant={...grant,control_revision:'2',control_owner:'human',can_control:true};await once(user.ws,'close');assert.ok(node.received.some(m=>m.type==='stop'&&m.stream_id===stream));
  grant={...grant,can_control:false};const human=await connect('/api/android/live/browser',{type:'auth',token:'user-test',session_id:sid});await wait(()=>node.received.filter(m=>m.type==='start').length===2);
  human.ws.send(JSON.stringify({type:'input',revision:'1',event:{type:'key',keycode:4,action:0}}));await wait(()=>human.received.some(m=>m.type==='input_error'));assert.equal(node.received.some(m=>m.type==='input'),false);
  grant={...grant,can_control:true};await wait(()=>human.received.some(m=>m.type==='permission'&&m.can_control));
  human.ws.send(JSON.stringify({type:'input',revision:'2',event:{type:'key',keycode:4,action:0}}));await wait(()=>node.received.some(m=>m.type==='input'));grant={...grant,control_revision:'3',control_owner:'worker',can_control:false};await once(human.ws,'close');
 }finally{for(const ws of sockets)ws.terminate();relay.close();await new Promise<void>(r=>server.close(()=>r()));}
});
