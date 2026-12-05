import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as immediate,setTimeout as delay} from 'node:timers/promises';
import {createAssistantMessageEventStream} from '@earendil-works/pi-ai/utils/event-stream';
import {TaskActionPause} from '../src/domains/tasks/action-pause.ts';
import {pausableStream} from '../src/pi/action-pause.ts';
import {ShellManager} from '../src/domains/tools/interactive-shell.ts';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
// Use the very same native agent loop as production, with deterministic model I/O.
import {Agent} from '../node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-agent-core/dist/agent.js';

function deferred(){let resolve!:()=>void;const promise=new Promise<void>(r=>resolve=r);return{promise,resolve};}
async function until(check:()=>boolean){for(let i=0;i<200;i++){if(check())return;await delay(5);}assert.fail('checkpoint timeout');}

test('a returned PTY handle is still an admitted action until its child actually exits',{timeout:5000},async()=>{
 const dir=await mkdtemp('/tmp/worker-drain-'),gate=new TaskActionPause();
 const shell=new ShellManager(dir,{businessKind:'worker',businessId:'fixture',agentKey:'worker',taskId:4},gate);
 try{
  await gate.run(4,'tool:shell_open',undefined,()=>shell.execute('shell_open',{command:'sleep 0.6; printf saved > marker',mode:'hands-free'}));
  gate.hold([4]);assert.equal(await gate.drained([4]),false);
  assert.ok(gate.pending([4]).some(a=>a.action==='background:shell'));
  let next=false;const parked=gate.run(4,'next',undefined,async()=>{next=true;});
  await until(()=>gate.pending([4]).length===0);assert.equal(await readFile(dir+'/marker','utf8'),'saved');
  assert.equal(await gate.drained([4]),true);assert.equal(next,false);gate.release(4);await parked;assert.equal(next,true);
 }finally{gate.release(4);await shell.dispose();await rm(dir,{recursive:true,force:true});}
});

test('queued actions retain the pre-handoff epoch while fresh actions and cancelled handoffs do not',{timeout:5000},async()=>{
 const gate=new TaskActionPause();gate.hold([4]);
 const old=gate.run(4,'old input',undefined,async()=>gate.staleAction(4));
 await gate.notify(4,'human changed the screen');gate.release(4);assert.equal(await old,true);
 assert.equal(await gate.run(4,'fresh input',undefined,async()=>!!gate.staleAction(4)),false);
 gate.hold([4]);const cancelled=gate.run(4,'cancelled handoff',undefined,async()=>!!gate.staleAction(4));
 gate.release(4);assert.equal(await cancelled,false);
});

test('takeover drains admitted actions across all workers, parks every new action, and preserves cancellation',{timeout:5000},async()=>{
 const gate=new TaskActionPause(),finish=deferred(),events:string[]=[],signal=new AbortController();
 const action=gate.run(4,'tool:slow',signal.signal,async()=>{events.push('started');await finish.promise;
  await gate.run(4,'nested-result-write',signal.signal,async()=>{events.push('saved');});});
 await until(()=>events.length===1);gate.hold([4,5]);
 const planner=gate.run(4,'model',signal.signal,async()=>events.push('planner'));
 const worker=gate.run(5,'tool:new',signal.signal,async()=>events.push('worker'));
 assert.equal(await gate.drained([4,5]),false);await delay(20);assert.deepEqual(events,['started']);
 finish.resolve();await action;assert.equal(await gate.drained([4,5]),true);assert.deepEqual(events,['started','saved']);
 const before=gate.clock(4);await delay(30);assert.ok(Math.abs(gate.clock(4)-before)<5,'pause time does not consume budget');
 await gate.run(99,'unrelated',undefined,async()=>events.push('other-task'));gate.release(4);gate.release(5);await Promise.all([planner,worker]);
 assert.deepEqual(events,['started','saved','other-task','planner','worker']);
 gate.hold([4]);const stopped=gate.run(4,'never',signal.signal,async()=>assert.fail('cancelled action ran'));signal.abort(new Error('explicit stop'));await assert.rejects(stopped,/explicit stop/);gate.release(4);
});

test('native Planner and two Worker loops finish the current request/tool, then resume the same conversations without aborts',{timeout:8000},async()=>{
 const gate=new TaskActionPause(),model:any={id:'owned-fixture',name:'owned fixture',api:'openai-responses',provider:'openai',reasoning:false,input:['text'],cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:32000,maxTokens:2048},modelFinish=deferred(),toolFinish=deferred();
 let modelStarted=0,modelCompleted=0,toolStarted=0,toolCompleted=0;const requests:string[]=[],agents:Agent[]=[];
 const make=(name:string,slowModel:boolean)=>{
  let round=0;
  const native:any=()=>{const out=createAssistantMessageEventStream();modelStarted++;requests.push(name+':'+round);
   void(async()=>{if(slowModel&&round===0)await modelFinish.promise;const first=round++===0;
    const message:any={role:'assistant',api:model.api,provider:model.provider,model:model.id,timestamp:Date.now(),usage:{input:1,output:1,totalTokens:2,cacheRead:0,cacheWrite:0,cost:{input:0,output:0,total:0,cacheRead:0,cacheWrite:0}},stopReason:first?'toolUse':'stop',content:first?[{type:'toolCall',id:name+'-call',name:'work',arguments:{}}]:[{type:'text',text:'continued '+name}]};
    modelCompleted++;out.push({type:'done',reason:message.stopReason,message});out.end(message);
   })();return out;};
  const agent=new Agent({initialState:{model,tools:[{name:'work',label:'work',description:'owned action',parameters:{type:'object',properties:{}} as any,execute:async()=>gate.run(4,'tool:'+name,undefined,async()=>{toolStarted++;if(!slowModel)await toolFinish.promise;toolCompleted++;return{content:[{type:'text',text:name+' saved result'}],details:{}};})}]},streamFn:pausableStream(native,gate,4)});
  agents.push(agent);return agent;
 };
 const planner=make('planner',true),worker1=make('worker1',false),worker2=make('worker2',false);
 const runs=agents.map(a=>a.prompt('owned fixture'));await until(()=>modelStarted===3&&toolStarted===2);
 gate.hold([4]);modelFinish.resolve();await until(()=>modelCompleted===3);assert.equal(await gate.drained([4]),false);
 toolFinish.resolve();await until(()=>toolCompleted===2);await until(()=>gate.pending([4]).length===0);
 const snapshot={modelStarted,toolStarted};await delay(50);assert.deepEqual({modelStarted,toolStarted},snapshot);assert.equal(modelStarted,3);assert.equal(toolStarted,2);
 gate.release(4);await Promise.all(runs);assert.equal(modelStarted,6);assert.equal(toolStarted,3);assert.equal(toolCompleted,3);
 for(const a of [planner,worker1,worker2]){assert.equal(a.state.messages.filter(m=>m.role==='toolResult').length,1);const last:any=a.state.messages.at(-1);assert.equal(last.stopReason,'stop');assert.match(last.content[0].text,/continued/);}
 await immediate();assert.equal(gate.pending([4]).length,0);
});
