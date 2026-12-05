import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp,writeFile,symlink,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {zipSync,strToU8} from 'fflate';
import {AndroidService,androidOptions} from '../src/domains/android/service.ts';
import {registerAndroidTools} from '../src/domains/android/tools.ts';
import {getTool,validateParams} from '../src/domains/tools/gate.ts';
import {parseUiXml,uiTarget} from '../src/domains/android/ui.ts';
import {manifestFixture} from './fixtures/android-manifest.ts';
import {inspectApk,parseBinaryManifest} from '../src/domains/android/apk.ts';
import {workspaceFile,imageSize} from '../src/domains/android/artifacts.ts';
// The connector modules are native ESM and do not start a process when imported.
// @ts-ignore
import {AndroidRuntime} from '../../android-runtime/connector/runtime.mjs';
// @ts-ignore
import {foregroundPackage,shellQuote,Adb} from '../../android-runtime/connector/adb.mjs';

registerAndroidTools(new AndroidService({} as any,androidOptions({enabled:true,dataDir:tmpdir()})));
test('APK contract accepts each supported input and launch, rejects contradictory/missing input',()=>{
 const tool=getTool('android_apk')!;
 for(const p of [{action:'inspect',latest:true},{action:'inspect',upload:'app.apk'},{action:'install',path:'uploads/app.apk'},{action:'install',artifact_id:randomUUID()},{action:'launch',package:'com.example.app'},{action:'launch',artifact_id:randomUUID()}])assert.equal(validateParams(tool,p),null,JSON.stringify(p));
 for(const p of [{action:'install'},{action:'inspect',latest:true,path:'x'},{action:'launch'},{action:'inspect',path:''},{action:'launch',package:'com.example.app',device_id:randomUUID()}])assert.ok(validateParams(tool,p),JSON.stringify(p));
});
test('native model tools expose object properties and action choices at the schema root',()=>{
 for(const key of ['android_apk','android_action','android_frida','android_plan']){
  const schema=getTool(key)!.schema as any;assert.equal(schema.type,'object',key);assert.equal(schema.properties.action.type,'string',key);assert.ok(schema.properties.action.enum.length>1,key);assert.deepEqual(schema.required,['action']);
 }
 assert.ok((getTool('android_apk')!.schema as any).properties.upload);
});
test('UI attributes decode entities; disabled/invalid targets and truncated/DTD documents fail',()=>{
 const s=parseUiXml('<hierarchy rotation="1"><node text="A &amp; B" enabled="true" clickable="true" bounds="[1,2][101,82]"/><node text="Disabled" enabled="false" clickable="true" bounds="[0,0][100,100]"/></hierarchy>');
 assert.equal(s.nodes[0]?.text,'A & B');assert.equal(s.rotation,1);assert.deepEqual(uiTarget(s,'n0'),{x:51,y:42});assert.throws(()=>uiTarget(s,'n1'));assert.throws(()=>parseUiXml('<hierarchy>'));assert.throws(()=>parseUiXml('<!DOCTYPE x><hierarchy></hierarchy>'));
});
test('workspace input cannot escape through a symlink, malformed APK entries do not pass validation',async()=>{
 const d=await mkdtemp(path.join(tmpdir(),'android-files-'));try{
  await writeFile(path.join(d,'outside.apk'),zipSync({'AndroidManifest.xml':strToU8('not a manifest'),'classes.dex':strToU8('not dex')}));
  const child=path.join(d,'task');await (await import('node:fs/promises')).mkdir(child);
  await symlink(path.join(d,'outside.apk'),path.join(child,'escape.apk'));await assert.rejects(()=>workspaceFile(child,'escape.apk'),/超出/);
  await assert.rejects(()=>inspectApk(d,'outside.apk'),/Manifest/);
 }finally{await rm(d,{recursive:true,force:true});}
});

test('compiled Android manifest yields actual package, SDK and launch activity',()=>{
 const m=parseBinaryManifest(manifestFixture());assert.equal(m.package,'com.example.audit');assert.equal(m.min_sdk,23);assert.equal(m.target_sdk,34);assert.equal(m.launch_activity,'com.example.audit.Main');assert.throws(()=>parseBinaryManifest(Buffer.from('not binary')));
});
test('foreground parser ignores historical activities and shell quoting preserves literal metacharacters',()=>{
 assert.equal(foregroundPackage('Historical com.target.app/.Main\nmResumedActivity: ActivityRecord{abc u0 com.other.app/.Home t1}'),'com.other.app');
 assert.equal(shellQuote("a'$(id);b"),"'a'\\''$(id);b'");
});
function fixture(){
 const d=randomUUID(),sid=randomUUID();const store={value:{operations:{},devices:{},sessions:{}},save:async()=>{}} as any;let calls=0;
 const adb={device:async(_s:string,args:string[])=>{calls++;return{stdout:args.includes('getprop')?'1':'',code:0};}};
 let active:any;const client={authorize:async()=>({...active,lease_remaining_ms:30000}),serverNow:()=>Date.now()};
 const runtime=new AndroidRuntime({adb,store,client,workDir:tmpdir()});runtime.update([{device_id:d,identity:'identity',runtime_generation:1,transport:{serial:'PHONE_B'}}],[]);
 const command=(kind:string,payload:Record<string,any>={})=>{const c={command_id:randomUUID(),kind,payload:{protocol_version:2,operation_id:randomUUID(),device_id:d,identity:'identity',serial:'PHONE_B',runtime_generation:1,session_id:sid,fence_epoch:'9007199254740993',control_owner:'worker',control_revision:'1',deadline_at:new Date(Date.now()+60000).toISOString(),params_hash:'hash',...payload}};active=c;return c;};
 return{runtime,store,command,get calls(){return calls;},setActive:(c:any)=>active=c,d,sid};
}
test('node execution is idempotent concurrently and after a local ledger reload; bigint fence is preserved',async()=>{
 const f=fixture(),c=f.command('session_start');const r=await Promise.all([f.runtime.execute(c),f.runtime.execute(c)]);assert.equal(f.calls,1);assert.equal(r[0].boot_completed,'1');await f.runtime.execute(c);assert.equal(f.calls,1);assert.equal(f.store.value.devices[f.d].fence_epoch,'9007199254740993');
 const c2=f.command('session_start',{fence_epoch:'9007199254740992',session_id:randomUUID()});await assert.rejects(()=>f.runtime.execute(c2),e=>(e as any).code==='STALE_FENCE');assert.equal(f.calls,1);
});
test('adapter payloads cannot overwrite signed device/session bindings, including cached legacy results',async()=>{
 const f=fixture();f.runtime.perform=async()=>({ok:true,device_id:'127.0.0.1:15555',session_id:'adapter-value'});
 const c=f.command('frida_probe');const first=await f.runtime.execute(c);assert.equal(first.device_id,f.d);assert.equal(first.session_id,f.sid);
 f.store.value.operations[c.payload.operation_id].result.device_id='legacy-frida-serial';
 const cached=await f.runtime.execute(c);assert.equal(cached.device_id,f.d);assert.equal(cached.session_id,f.sid);
});
test('node rejects expired/wrong identity/wrong runtime before ADB side effects',async()=>{
 for(const payload of [{deadline_at:'2000-01-01T00:00:00Z'},{identity:'another'},{runtime_generation:99}]){const f=fixture();await assert.rejects(()=>f.runtime.execute(f.command('session_start',payload)));assert.equal(f.calls,0);}
});
test('cleanup rejects a replacement phone before touching its apps; control transfer detaches old hooks',async()=>{
 const f=fixture();f.store.value.sessions[f.sid]={device_id:f.d,serial:'PHONE_B',physical_identity:'original-phone',package:'com.example.original'};
 await assert.rejects(()=>f.runtime.cleanup(f.sid),e=>(e as any).code==='IDENTITY_MISMATCH');assert.equal(f.calls,1);
 let detached=0;f.runtime.frida.set(f.sid,{close:async()=>{detached++;}});
 await f.runtime.perform({kind:'session_control',payload:{session_id:f.sid,serial:'PHONE_B',control_owner:'human',control_revision:'2'}},new AbortController().signal);
 assert.equal(detached,1);assert.equal(f.runtime.frida.has(f.sid),false);
});
test('ADB reader accepts >1MiB binary output with bounded streaming and rejects output overflow',async()=>{
 const d=await mkdtemp(path.join(tmpdir(),'android-adb-'));try{
  const file=path.join(d,'adb.mjs');await writeFile(file,'#!/usr/bin/env node\nprocess.stdout.write(Buffer.alloc(1500000));',{mode:0o700});const adb=new Adb(file);const r=await adb.run([],{binary:true,maxBytes:2000000});assert.equal(r.stdout.length,1500000);await assert.rejects(()=>adb.run([],{binary:true,maxBytes:100000}),e=>(e as any).code==='OUTPUT_LIMIT');
 }finally{await rm(d,{recursive:true,force:true});}
});
