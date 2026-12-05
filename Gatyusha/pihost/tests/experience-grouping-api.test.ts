import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createServer} from 'node:http';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Pool} from 'pg';
import {loadConfig} from '../src/config.ts';
import {runMigrations} from '../src/db/migrate.ts';
import {AuthService} from '../src/auth/service.ts';
import {routeRequest,type AppContext} from '../src/api/server.ts';

test('experience grouping HTTP keeps flat compatibility, authentication and individual source controls',async t=>{
 const base=loadConfig();assert.match(new URL(base.database.dsn).pathname,/test/i);
 const schema='experience_group_api_'+process.pid+'_'+Date.now(),admin=new Pool({connectionString:base.database.dsn});
 const dir=await mkdtemp(path.join(tmpdir(),'experience-group-api-'));
 await admin.query('CREATE SCHEMA '+schema);
 const pool=new Pool({connectionString:base.database.dsn,options:'-c search_path='+schema});
 const server=createServer();
 try{
  await runMigrations(pool);
  const auth=new AuthService(pool,path.join(dir,'auth.key'));
  const token=(await auth.init('experience-fixture-password')).token!;
  server.on('request',(req,res)=>void routeRequest(req,res,{pool,auth,config:{...base,dataDir:dir}} as AppContext));
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+(server.address() as {port:number}).port;
  const call=async(route:string,method='GET',body?:unknown,authorized=true)=>{
   const response=await fetch(origin+route,{method,headers:{...(authorized?{authorization:'Bearer '+token}:{}),'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
   return {status:response.status,body:await response.json() as any};
  };
  const taskIds=(await pool.query("INSERT INTO tasks(name,goal,status,kind) VALUES('source A','local grouping fixture','done','pentest'),('source B','local grouping fixture','done','pentest') RETURNING id")).rows.map(r=>Number(r.id));
  const entryIds:number[]=[];
  for(const [index,taskId] of taskIds.entries())entryIds.push(Number((await pool.query(`INSERT INTO experience_entries(source_task_id,source_kind,method_key,scope,title,tags,prerequisites,steps,success_condition,failure_condition)
   VALUES($1,'worker',$2,'general','controlled method',ARRAY['fixture'],'controlled prerequisites','["first step","second step"]','observed success','observed boundary') RETURNING id`,[taskId,'api-'+index])).rows[0].id));

  await t.test('flat reads stay compatible and grouping does not rewrite records',async()=>{
   assert.equal((await call('/api/experiences?grouped=1','GET',undefined,false)).status,401);
   const flat=await call('/api/experiences');assert.equal(flat.status,200);assert.equal(flat.body.total,2);
   const grouped=await call('/api/experiences?grouped=1');assert.equal(grouped.status,200);
   assert.equal(grouped.body.total,1);assert.equal(grouped.body.source_total,2);assert.equal(grouped.body.items[0].source_count,2);
   assert.equal((await pool.query('SELECT count(*)::int AS n FROM experience_entries')).rows[0].n,2);
   const sources=await call('/api/experiences/'+grouped.body.items[0].id+'/sources');assert.equal(sources.status,200);
   assert.deepEqual(sources.body.items.map((e:any)=>e.id).sort((a:number,b:number)=>a-b),entryIds);
  });
  await t.test('source actions affect one row while grouped filters remain accurate',async()=>{
   assert.equal((await call('/api/experiences/'+entryIds[0],'PATCH',{enabled:false})).status,200);
   const filtered=await call('/api/experiences?grouped=1&state=disabled');assert.equal(filtered.body.total,1);
   assert.equal(filtered.body.source_total,1);assert.equal(filtered.body.items[0].state_counts.disabled,1);
   const sources=await call('/api/experiences/'+entryIds[0]+'/sources');assert.equal(sources.body.total,2);
   assert.deepEqual(sources.body.items.map((e:any)=>e.state).sort(),['candidate','disabled']);
  });
  await t.test('invalid pagination and invisible representatives are rejected',async()=>{
   for(const route of ['/api/experiences?grouped=1&offset=-1','/api/experiences?grouped=1&state=invalid','/api/experiences/'+entryIds[0]+'/sources?offset=1.5'])assert.equal((await call(route)).status,400);
   assert.equal((await call('/api/experiences/999999999/sources')).status,404);
   await pool.query('UPDATE tasks SET deleted_at=now() WHERE id=$1',[taskIds[0]]);
   assert.equal((await call('/api/experiences/'+entryIds[0]+'/sources')).status,404);
   const remaining=await call('/api/experiences?grouped=1');assert.equal(remaining.body.source_total,1);
  });
 }finally{
  server.closeAllConnections();if(server.listening)await new Promise<void>(resolve=>server.close(()=>resolve()));
  await pool.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end();await rm(dir,{recursive:true,force:true});
 }
});
