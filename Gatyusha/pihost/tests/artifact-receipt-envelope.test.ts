import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import type {Pool} from 'pg';
import {ArtifactStore} from '../src/storage/artifacts.ts';
import {executionReceiptText} from '../src/storage/tool-receipt.ts';

test('large tool output keeps the execution receipt visible without changing its content hash',async()=>{
 const store=new ArtifactStore({} as Pool,'unused'),bodies:unknown[]=[];
 store.put=async(_task,_intent,value)=>{
  bodies.push(value);const text=JSON.stringify(value),hash=createHash('sha256').update(text).digest('hex');
  return {hash,codec:'identity',rawBytes:Buffer.byteLength(text),storedBytes:Buffer.byteLength(text),layout:'body-v1'};
 };
 const body='fixture result '.repeat(3000),response=(id:number)=>({content:[{type:'text',text:body},{type:'text',text:executionReceiptText(id)}],details:{toolCallId:id,executionReceipt:true,structuredContent:{complete:true}}});
 const first=await store.externalize(1,1,response(401),1000),second=await store.externalize(1,1,response(402),1000);
 assert.equal(first.details.artifact.hash,second.details.artifact.hash,'invocation identity must not defeat content deduplication');
 assert.equal(first.content.at(-1).text,executionReceiptText(401));
 assert.equal(second.content.at(-1).text,executionReceiptText(402));
 assert.ok(first.content[0].text.length<3000,'preview remains bounded');
 assert.deepEqual(bodies[0],bodies[1]);
 assert.equal((bodies[0] as any).content.length,1);
 assert.equal((bodies[0] as any).details.toolCallId,undefined);
 assert.equal((bodies[0] as any).details.executionReceipt,undefined);
 assert.deepEqual((bodies[0] as any).details.structuredContent,{complete:true});
});

test('receipt-looking tool output is preserved unless it is host-marked envelope metadata',async()=>{
 const store=new ArtifactStore({} as Pool,'unused');let saved:any;
 store.put=async(_task,_intent,value)=>{saved=value;return {hash:'0'.repeat(64),codec:'identity',rawBytes:9000,storedBytes:100,layout:'body-v1'};};
 const text=executionReceiptText(10);await store.externalize(1,1,{content:[{type:'text',text}],details:{toolCallId:10}},1);
 assert.equal(saved.content[0].text,text,'ordinary tool body must not be rewritten by marker resemblance');
});
