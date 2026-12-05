import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {TrafficStore} from '../src/domains/traffic/store.ts';

test('task traffic is isolated by capture ownership, including totals, filters and pages',async()=>{
  const directory=await mkdtemp(path.join(tmpdir(),'gatyusha-task-traffic-'));
  const store=new TrafficStore(directory);
  try{
    const capture=(taskId?:number)=>store.record({url:'http://same.test/api/account',method:'GET',status:200,contentType:'application/json',requestType:'',reqHead:'GET /api/account HTTP/1.1',respHead:'HTTP/1.1 200 OK',reqBody:Buffer.alloc(0),respBody:Buffer.from('{}'),context:taskId?{taskId,requestId:'task-'+taskId,view:'wire'}:undefined});
    const first=capture(124),other=capture(118),unassigned=capture(),last=capture(124);
    const all=store.page(new URLSearchParams(),0,25);
    assert.equal(all.total,4);
    for(const selector of ['124','118']){
      const result=store.page(new URLSearchParams({task:selector,host:'same.test',q:'account'}),0,25);
      assert.equal(result.total,selector==='124'?2:1);
      assert.deepEqual(new Set(result.exchanges.map(row=>row.id)),new Set(selector==='124'?[first,last]:[other]));
      assert.ok(!result.exchanges.some(row=>row.id===unassigned));
    }
    const firstPage=store.page(new URLSearchParams({task:'124'}),0,1);
    const secondPage=store.page(new URLSearchParams({task:'124'}),1,1);
    assert.equal(firstPage.total,2);assert.equal(secondPage.total,2);
    assert.notEqual(firstPage.exchanges[0].id,secondPage.exchanges[0].id);
    for(const task of ['', '0','-1','abc','124 OR 1=1','9007199254740993','999']){
      const result=store.page(new URLSearchParams({task}),0,25);
      assert.equal(result.total,0,task);assert.deepEqual(result.exchanges,[]);
    }
  }finally{store.close();await rm(directory,{recursive:true,force:true});}
});
