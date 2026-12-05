import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Pool} from 'pg';
import {AuthService} from '../src/auth/service.ts';
import {disclaimer,DISCLAIMER_LOCALES} from '../src/auth/disclaimer.ts';
import {loadConfig} from '../src/config.ts';
import {runMigrations} from '../src/db/migrate.ts';
import {routeRequest} from '../src/api/server.ts';
test('login and initialization require explicit current notice confirmation; record only successful acceptance locally',async()=>{
 const config=loadConfig(),schema='disclaimer_'+Date.now(),admin=new Pool({connectionString:config.database.dsn});await admin.query('CREATE SCHEMA '+schema);
 const pool=new Pool({connectionString:config.database.dsn,options:'-c search_path='+schema}),dir=await mkdtemp(path.join(tmpdir(),'gatyusha-disclaimer-'));
 const auth=new AuthService(pool,path.join(dir,'jwt.key')),server=createServer((req,res)=>void routeRequest(req,res,{pool,auth,config} as any));
 try{
  await runMigrations(pool);await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+(server.address() as any).port;
  const post=async(route:string,body:unknown)=>{const r=await fetch(base+'/api/auth/'+route,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});return {status:r.status,body:await r.json()};};
  const response=await fetch(base+'/api/auth/disclaimer');assert.equal(response.status,200);const notice=await response.json() as typeof disclaimer;assert.deepEqual(notice,disclaimer);assert.equal((notice.content.match(/^## 第/gm)||[]).length,14);assert.match(notice.content,/商业使用与许可合规/);
  const credentials={username:'notice_admin',password:'fixture-password-123'},yes={disclaimer_accepted:true,disclaimer_version:notice.version};
  for(const acceptance of [{},{...yes,disclaimer_accepted:false},{...yes,disclaimer_accepted:'true'},{...yes,disclaimer_version:'2026-11-19'},{disclaimer_accepted:true},null]){
   const result=await post('init',acceptance===null?null:{...credentials,...acceptance});assert.equal(result.status,400);assert.equal(result.body.code,'disclaimer_required');assert.ok(!result.body.token);assert.equal(await auth.initialized(),false);
  }
  const init=await post('init',{...credentials,...yes});assert.equal(init.status,200);assert.ok(init.body.token);
  const receipt=async()=>JSON.parse((await pool.query("SELECT value FROM app_settings WHERE key='auth.disclaimer.last_acceptance'")).rows[0].value);
  const initial=await receipt();assert.equal(initial.action,'init');assert.equal(initial.username,'notice_admin');assert.equal(initial.version,notice.version);assert.ok(initial.accepted_at);assert.ok(!JSON.stringify(initial).includes(credentials.password));
  assert.equal((await post('login',credentials)).status,400);assert.deepEqual(await receipt(),initial);
  assert.equal((await post('login',{...credentials,...yes,password:'wrong'})).status,401);assert.deepEqual(await receipt(),initial);
  assert.equal((await post('login',{...credentials,...yes,disclaimer_version:'outdated'})).status,400);
  const login=await post('login',{...credentials,...yes});assert.equal(login.status,200);assert.ok(login.body.token);assert.equal((await receipt()).action,'login');
  for(const locale of DISCLAIMER_LOCALES){
   const response=await fetch(base+'/api/auth/disclaimer?locale='+locale),localized=await response.json() as typeof disclaimer;
   assert.equal(localized.locale,locale);
   const accepted=await post('login',{...credentials,disclaimer_accepted:true,disclaimer_version:localized.version,disclaimer_locale:locale});
   assert.equal(accepted.status,200);assert.equal((await receipt()).locale,locale);assert.equal((await receipt()).source_version,notice.version);
   assert.equal((await post('login',{...credentials,disclaimer_accepted:true,disclaimer_version:localized.version,disclaimer_locale:locale==='zh-CN'?'en':'zh-CN'})).status,400);
  }
 }finally{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await pool.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end();await rm(dir,{recursive:true,force:true});}
});
