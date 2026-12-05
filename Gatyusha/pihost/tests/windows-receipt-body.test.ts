import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {routeWindows} from '../src/api/windows.ts';

test('escaped diagnostic receipts fit their own bounded HTTP budget',async()=>{
 const result={ok:true,stdout:'中\0'.repeat(32000),execution_stopped:true};
 // System.Text.Json escapes non-ASCII characters on the wire by default.
 const raw=JSON.stringify({result}).replace(/中/g,'\\u4e2d');
 assert.ok(Buffer.byteLength(raw)>256*1024);
 let calls=0;
 async function request(path:string,body:string){
  const req=Readable.from([Buffer.from(body)]) as any;req.method='POST';req.headers={authorization:'Bearer fixture'};
  let status=0,value:any;
  await routeWindows(req,{} as any,new URL('http://localhost'+path),{windows:{ack:async(token:string,id:string,r:any)=>{calls++;assert.equal(token,'fixture');assert.deepEqual(r,result);return{ok:true,state:'succeeded'};}}} as any,
   (_res,s,b)=>{status=s;value=b;});
  return{status,value};
 }
 const endpoint='/api/windows/node-channel/operations/11111111-1111-4111-8111-111111111111/ack';
 assert.equal((await request(endpoint,raw)).status,200);assert.equal(calls,1);
 const oversized=await request(endpoint,JSON.stringify({result:{ok:true,stdout:'x'.repeat(2*1024*1024)}}));
 assert.equal(oversized.status,413);assert.equal(oversized.value.error,'BODY_TOO_LARGE');assert.equal(calls,1);
 const ordinary=await request('/api/windows/node-channel/connect',raw);
 assert.equal(ordinary.status,413,'other JSON requests retain the original limit');
 assert.equal((await request(endpoint,'{"result":')).status,400);
});
