import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
// @ts-ignore Connector module. The Python Frida API is mocked; this is not a real device test.
import {FridaHelper} from '../../android-runtime/connector/frida.mjs';

test('Python Frida adapter uses exact device, attaches target PID, collects real helper messages and detaches',async()=>{
 const d=await mkdtemp(path.join(tmpdir(),'android-frida-'));
 try{
  await writeFile(d+'/frida.py',`import os
__version__='fixture-only'
def log(value):
 with open(os.environ['FRIDA_FIXTURE_LOG'],'a') as f: f.write(value+'\\n')
class Script:
 def on(self,name,callback): self.callback=callback
 def load(self): self.callback({'type':'send','payload':{'test':'observed'}},None); log('load')
 def unload(self): log('unload')
class Session:
 def create_script(self,source): log('source:'+source); return Script()
 def detach(self): log('detach')
class Device:
 id='PHONE_B'
 def enumerate_processes(self): return []
 def attach(self,pid): log('attach:'+str(pid)); return Session()
def get_device(id,timeout):
 if id!='PHONE_B': raise ValueError('WRONG_DEVICE')
 log('device:'+id); return Device()
`);
  const helper=new FridaHelper('PHONE_B','python3',{...process.env,PYTHONPATH:d,FRIDA_FIXTURE_LOG:d+'/calls'});
  try{
   const probe=await helper.request({action:'probe'});assert.equal(probe.frida_device_id,'PHONE_B');assert.equal(probe.reachable,true);
   const load=await helper.request({action:'load',source:'send(1)',script_id:'script-1',pid:1234});assert.equal(load.pid,1234);
   const events=await helper.request({action:'events',cursor:0});assert.equal(events.events[0].message.payload.test,'observed');assert.equal(events.next_cursor,1);
   await helper.request({action:'load',source:'send(1)',script_id:'script-1',pid:1234});
   await helper.close();
  }finally{helper.child.kill();}
  const calls=await readFile(d+'/calls','utf8');assert.equal(calls.match(/attach:1234/g)?.length,1);assert.equal(calls.match(/\nload\n/g)?.length,1);assert.match(calls,/unload/);assert.match(calls,/detach/);
 }finally{await rm(d,{recursive:true,force:true});}
});
