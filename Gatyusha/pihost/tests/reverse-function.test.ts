import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,symlink} from 'node:fs/promises';
import {analyzeNativeFunction,nativeFunctionTarget} from '../src/domains/reverse/function.ts';
import {analysisSlots} from '../src/domains/reverse/resources.ts';

test('function runner validates task paths, private receipts, reuse and process cancellation',async()=>{
 const root=await mkdtemp('/tmp/reverse-function-test-'),work=root+'/work';await mkdir(work);
 const ctx={taskId:999998,cwd:work,agentKey:'worker',businessKind:'worker',businessId:'fixture'} as any;
 const install=root+'/install';await mkdir(install+'/support',{recursive:true});await mkdir(install+'/bin');
 await writeFile(install+'/support/analyzeHeadless','fixture');
 await writeFile(install+'/bin/java','#!'+process.execPath+`\nconst fs=require('node:fs');const a=process.argv.slice(2),i=a.indexOf('-postScript'),f=a[a.indexOf('-import')+1];
 if(!a.includes('-noanalysis')||!a.includes('-Xmx1G'))process.exit(9);
 fs.appendFileSync(process.cwd()+'/runs','run\\n');
 if(f.endsWith('cancel.dll')){fs.writeFileSync(process.cwd()+'/pid',String(process.pid));setInterval(()=>{},1000);}
 else console.log('GATYUSHA_FUNCTION_RESULT:'+(f.endsWith('bad.dll')?'wrong':a[i+3])+':'+JSON.stringify({ok:true,address:'0x'+BigInt(a[i+2]).toString(16).padStart(8,'0'),pseudocode:'void real_fixture_function() { return; }',whole_program_analysis_complete:false}));
 `,{mode:0o755});
 const servers=[{name:'rea',env:{JAVA_HOME:install,GHIDRA_INSTALL_DIR:install}}];
 try{
  await writeFile(work+'/target.dll','MZfixture');const p={path:work+'/target.dll',address:'0x1000'};
  await assert.rejects(()=>nativeFunctionTarget(ctx,{...p,address:'1000'}),/0x/);
  await writeFile(root+'/outside.dll','MZoutside');await symlink(root+'/outside.dll',work+'/escape.dll');
  await assert.rejects(()=>nativeFunctionTarget(ctx,{...p,path:work+'/escape.dll'}),/跨任务|越界/);
  assert.equal((await nativeFunctionTarget(ctx,{...p,address:'0x000000000050BE20'})).address,'0x50be20');
  assert.equal((await nativeFunctionTarget(ctx,{...p,address:'0xffffffffffffffff'})).address,'0xffffffffffffffff');
  const target=await nativeFunctionTarget(ctx,p);const forged=work+'/reverse-functions/'+target.sha256;await mkdir(forged,{recursive:true});await writeFile(forged+'/0x1000.json',JSON.stringify({ok:true,sha256:target.sha256,address:'0x1000',pseudocode:'forged'}));
  const first=await analyzeNativeFunction(ctx,p,servers);assert.equal(first.reused,false);assert.match(first.pseudocode,/real_fixture/);
  const second=await analyzeNativeFunction(ctx,{...p,address:'0x00001000'},servers);assert.equal(second.reused,true);assert.equal((await readFile(work+'/runs','utf8')).split('\n').filter(Boolean).length,1);
  await writeFile(work+'/target.dll','MZchanged');const changed=await analyzeNativeFunction(ctx,p,servers);assert.notEqual(changed.sha256,first.sha256);assert.equal(changed.reused,false);
  await writeFile(work+'/bad.dll','MZbad');await assert.rejects(()=>analyzeNativeFunction(ctx,{...p,path:work+'/bad.dll'},servers),/成功回执/);
  await writeFile(work+'/cancel.dll','MZcancel');const ctl=new AbortController();const running=analyzeNativeFunction({...ctx,signal:ctl.signal},{...p,path:work+'/cancel.dll'},servers);const rejected=assert.rejects(running,/取消|期限/);
  let pid:number|undefined;for(let i=0;i<100;i++){try{pid=Number(await readFile(work+'/pid','utf8'));break;}catch{await new Promise(r=>setTimeout(r,20));}}
  assert.ok(pid);ctl.abort();await rejected;assert.throws(()=>process.kill(pid!,0));assert.equal(analysisSlots.status().active,0);
 }finally{await rm(root,{recursive:true,force:true});}
});
