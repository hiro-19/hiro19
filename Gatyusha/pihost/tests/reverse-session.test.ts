import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,writeFile,rm,truncate} from 'node:fs/promises';
import {ReaSession,reaTargetEnvironment,LARGE_PE_ANALYZERS} from '../src/domains/reverse/session.ts';

async function fixture(run:(x:any)=>Promise<void>){
 const cwd=await mkdtemp('/tmp/rea-session-'),file=cwd+'/fixture.dll';await writeFile(file,'fixture');
 const sha=createHash('sha256').update('fixture').digest('hex'),calls:any[]=[];
 let current:any,connects=0,fail=false;const open={structuredContent:{result:{path:file,sha256:sha}},content:[]};
 const connect=async()=>{
  const id=++connects;let closed=false;
  current={client:{callTool:async(request:any,_:any,options:any)=>{
   calls.push({id,name:request.name,args:request.arguments,timeout:options.timeout});
   if(fail){fail=false;throw Error('Request timed out');}
   return request.name==='open_binary'?open:{content:[{type:'text',text:'real fixture response'}]};
  }},isClosed:()=>closed,close:async()=>{closed=true;}};
  return current;
 };
 const rea=new ReaSession(connect,cwd);
 try{await run({rea,calls,file,sha,open,current:()=>current,connects:()=>connects,fail:()=>{fail=true;}});}finally{await rea.dispose();await rm(cwd,{recursive:true,force:true});}
}
test('lazy native analysis receives the provider startup budget, then bounded warm queries',()=>fixture(async({rea,calls,file}:any)=>{
 await rea.call('open_binary',{path:file});await rea.call('binary_overview',{});await rea.call('procedure_pseudo_code',{procedure:'0x180001000'});
 assert.deepEqual(calls.map((c:any)=>c.timeout),[360000,360000,120000]);
}));
test('a failed analysis is never replayed; a subsequent call restores the same target after transport reset',()=>fixture(async({rea,calls,file,fail,connects}:any)=>{
 await rea.call('open_binary',{path:file});fail();await assert.rejects(()=>rea.call('procedure_pseudo_code',{procedure:'entry'}),/REA_CALL_INTERRUPTED/);
 await rea.call('binary_overview',{});
 assert.equal(connects(),2);assert.deepEqual(calls.map((c:any)=>c.name),['open_binary','procedure_pseudo_code','open_binary','binary_overview']);
 assert.equal(calls[2].id,2);assert.equal(calls[2].args.path,file);
}));
test('idle restart and native session restoration verify immutable target; changed files are not silently analyzed',()=>fixture(async({rea,calls,file,open,current}:any)=>{
 rea.remember('open_binary',{path:file},open);await rea.call('binary_overview',{});
 await current().close();await rea.call('procedure_info',{procedure:'entry'});
 assert.deepEqual(calls.map((c:any)=>c.name),['open_binary','binary_overview','open_binary','procedure_info']);
 await current().close();await writeFile(file,'changed');const before=calls.length;
 await assert.rejects(()=>rea.call('procedure_info',{procedure:'entry'}),/REA_TARGET_CHANGED/);assert.equal(calls.length,before);
}));
test('closing a target clears restoration; disposed sessions cannot reconnect',()=>fixture(async({rea,calls,file}:any)=>{
 await rea.call('open_binary',{path:file});await rea.call('close_binary',{});await rea.call('binary_overview',{});
 assert.deepEqual(calls.map((c:any)=>c.name),['open_binary','close_binary','binary_overview']);
 await rea.dispose();await assert.rejects(()=>rea.call('binary_overview',{}),/已关闭/);
}));
test('native deferred-tool history restores the last confirmed target, but not an interrupted replacement',()=>fixture(async({rea,calls,file,open}:any)=>{
 const history=[
  {role:'assistant',content:[{type:'toolCall',id:'open',name:'ExecuteExtraTool',arguments:{tool_name:'mcp__rea__open_binary',params:{path:file}}}]},
  {role:'toolResult',toolCallId:'open',toolName:'ExecuteExtraTool',isError:false,details:open,content:[]}
 ];
 rea.restore(history);await rea.call('binary_overview',{});
 assert.deepEqual(calls.map((c:any)=>c.name),['open_binary','binary_overview']);
 await rea.dispose();
 const next=new ReaSession(async()=>({isClosed:()=>false,close:async()=>{},client:{callTool:async(req:any)=>{calls.push(req);return{content:[]};}}} as any));
 try{
  next.restore([...history,{role:'assistant',content:[{type:'toolCall',id:'replacement',name:'ExecuteExtraTool',arguments:{tool_name:'mcp__rea__open_binary',params:{path:file+'.new'}}}]}]);
  const before=calls.length;await next.call('binary_overview',{});assert.equal(calls.length,before+1);assert.equal(calls.at(-1).name,'binary_overview');
 }finally{await next.dispose();}
}));
test('queued cancellation does not let another request overlap the active analysis',async()=>{
 let finish!:()=>void,started!:()=>void;const active=new Promise<void>(r=>{started=r;}),calls:string[]=[];
 const rea=new ReaSession(async()=>({isClosed:()=>false,close:async()=>{},client:{callTool:async(req:any)=>{calls.push(req.name);if(req.name==='slow'){started();await new Promise<void>(r=>{finish=r;});}return{content:[]};}}} as any));
 try{
  const first=rea.call('slow',{});await active;const ctl=new AbortController();
  const second=rea.call('cancelled',{},ctl.signal);const rejected=assert.rejects(second);ctl.abort();await rejected;
  const third=rea.call('third',{});await new Promise(r=>setImmediate(r));assert.deepEqual(calls,['slow']);
  finish();await first;await third;assert.deepEqual(calls,['slow','third']);
 }finally{await rea.dispose();}
});

test('large PE profile is bounded and explicit; small/ELF/admin-selected profiles retain their analyzers',async()=>{
 const root=await mkdtemp('/tmp/rea-profile-'),file=root+'/large.dll';
 try{
  const pe=Buffer.alloc(128);pe.write('MZ');pe.writeUInt32LE(64,60);pe.writeUInt32LE(0x4550,64);pe.writeUInt16LE(0x8664,68);
  await writeFile(file,pe);assert.deepEqual(await reaTargetEnvironment(file),{});
  await truncate(file,8*1024*1024);assert.deepEqual(await reaTargetEnvironment(file),{REA_GHIDRA_DISABLED_ANALYZERS:LARGE_PE_ANALYZERS.join(','),REA_GHIDRA_STARTUP_TIMEOUT_MS:'600000'});
  assert.deepEqual(await reaTargetEnvironment(file,{REA_GHIDRA_DISABLED_ANALYZERS:''}),{});
  pe.writeUInt16LE(0xaa64,68);await writeFile(file,pe);await truncate(file,8*1024*1024);assert.deepEqual(await reaTargetEnvironment(file),{});
  await writeFile(file,'ELF');await truncate(file,8*1024*1024);assert.deepEqual(await reaTargetEnvironment(file),{});
 }finally{await rm(root,{recursive:true,force:true});}
});

test('large PE connection gets the exact admitted profile, cold budget and visible coverage limits',async()=>{
 const root=await mkdtemp('/tmp/rea-large-'),file=root+'/large.dll',pe=Buffer.alloc(128);
 pe.write('MZ');pe.writeUInt32LE(64,60);pe.writeUInt32LE(0x4550,64);pe.writeUInt16LE(0x8664,68);
 await writeFile(file,pe);await truncate(file,8*1024*1024);const environment:any[]=[],timeouts:number[]=[];
 const rea=new ReaSession(async(env)=>{environment.push(env);return{isClosed:()=>false,close:async()=>{},client:{callTool:async(req:any,_:any,opts:any)=>{timeouts.push(opts.timeout);return req.name==='open_binary'?{structuredContent:{result:{path:file,sha256:createHash('sha256').update(await import('node:fs/promises').then(fs=>fs.readFile(file))).digest('hex')}},content:[]}:{content:[]};}}}as any;},root);
 try{
  const opened=await rea.call('open_binary',{path:file});const analyzed=await rea.call('binary_overview',{});
  assert.deepEqual(environment,[{REA_GHIDRA_DISABLED_ANALYZERS:LARGE_PE_ANALYZERS.join(','),REA_GHIDRA_STARTUP_TIMEOUT_MS:'600000'}]);
  assert.deepEqual(timeouts,[630000,630000]);assert.equal((analyzed.analysis_limitations as any).whole_program_analysis_complete,false);
  assert.match(JSON.stringify(opened.content),/字符串/);
 }finally{await rea.dispose();await rm(root,{recursive:true,force:true});}
});

test('lazy metadata does not consume the cold analysis budget; provider and transport caps agree',()=>fixture(async({rea,calls,file}:any)=>{
 await rea.call('open_binary',{path:file});await rea.call('binary_session_status',{});await rea.call('binary_overview',{});await rea.call('procedure_info',{procedure:'entry'});
 assert.deepEqual(calls.map((c:any)=>c.timeout),[360000,360000,360000,120000]);
 let configured:any,timeout:number|undefined;const capped=new ReaSession(async(env)=>{configured=env;return{isClosed:()=>false,close:async()=>{},client:{callTool:async(_:any,__:any,opts:any)=>{timeout=opts.timeout;return{content:[]};}}}as any;},undefined,{REA_GHIDRA_STARTUP_TIMEOUT_MS:'900000'});
 try{await capped.call('binary_overview',{});assert.equal(configured.REA_GHIDRA_STARTUP_TIMEOUT_MS,'600000');assert.equal(timeout,630000);}finally{await capped.dispose();}
}));

test('provider startup timeout releases the analysis slot without replaying the query',()=>fixture(async({rea,file,current,connects}:any)=>{
 await rea.call('open_binary',{path:file});const failed=current();failed.client.callTool=async()=>({isError:true,content:[{type:'text',text:JSON.stringify({error:{code:'provider_timeout'}})}]});
 const result=await rea.call('binary_overview',{});assert.equal(result.isError,true);assert.equal(failed.isClosed(),true);
 await rea.call('binary_overview',{});assert.equal(connects(),2);
}));
