import {contextView,providerContext} from './transcript.ts';
import type {AgentSession} from '@earendil-works/pi-coding-agent';
import type {AssistantMessage} from '@earendil-works/pi-ai';
import {createAssistantMessageEventStream} from '@earendil-works/pi-ai/utils/event-stream';
import {setImmediate as immediate} from 'node:timers/promises';
import type {TaskActionPause} from '../domains/tasks/action-pause.ts';
type StreamFn=AgentSession['agent']['streamFunction'];

/** Gate each real provider request, including routing retries and compaction. */
export function pausableStream(native:StreamFn,gate:TaskActionPause,taskId:number,flush:()=>Promise<unknown>=async()=>{}):StreamFn{
 return (model,context,options)=>{
  const out=createAssistantMessageEventStream();
  void gate.run(taskId,'model',options?.signal,async()=>{
   const notice=gate.notice(taskId);
   const stream=await native(model,notice?providerContext({...contextView(context),systemPrompt:(contextView(context).systemPrompt??'')+'\n\n【最新人工操作交接】\n'+notice}):context,options);
   for await(const event of stream)out.push(event);
   const result=await stream.result();out.end(result);
   // Let the native loop append its terminal message before reporting quiescence.
   await immediate();await flush();
  }).catch(error=>{
   const message:AssistantMessage={role:'assistant',content:[],api:model.api,provider:model.provider,model:model.id,
    usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},
    stopReason:options?.signal?.aborted?'aborted':'error',errorMessage:String(error?.message??error),timestamp:Date.now()};
   out.push({type:'error',reason:message.stopReason==='aborted'?'aborted':'error',error:message});out.end(message);
  });
  return out;
 };
}
