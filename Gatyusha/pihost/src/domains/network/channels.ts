import {lookup} from 'node:dns/promises';
import {AsyncLocalStorage} from 'node:async_hooks';
import {packetGateway} from './packets.ts';
import {spawn,type ChildProcess} from 'node:child_process';
import {execFileSync} from 'node:child_process';
import {createServer,connect,BlockList,isIP} from 'node:net';
import {randomBytes,timingSafeEqual} from 'node:crypto';
import type {IncomingMessage} from 'node:http';
import type {Socket} from 'node:net';
import {mkdir,readFile,writeFile,chmod,rm,rename} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import path from 'node:path';
import type {Pool,PoolClient} from 'pg';
import {zipSync,strToU8} from 'fflate';
import {TrafficProxy} from '../traffic/proxy.ts';
import type {TrafficRuntime} from '../traffic/runtime.ts';
import type {NetworkScope} from './context.ts';
export class ChannelError extends Error{constructor(message:string,public status=400){super(message);}}
export interface Channel{ id:string;name:string;server_host:string;control_port:number;socks_port:number;version:number;scopes:string[];enabled:boolean;parent_channel_id?:string|null;entry_port?:number|null;relay_listen:string;full_network:boolean;packet_port?:number|null;probe_url?:string; }
interface Secret{token:string;relay:string;user:string;password:string;}
const quote=(s:string)=>JSON.stringify(s);
const frpRoot=()=>process.env.GATYUSHA_FRP_DIR??'/opt/gatyusha/network/frp-0.72.0';
export function channelAllows(scopes:string[],url:URL){
 const host=url.hostname.replace(/^\[|\]$/g,'').toLowerCase();
 return scopes.some(raw=>{
  const value=raw.toLowerCase();
  if(value.includes('/')){const [ip,prefix]=value.split('/');const family=isIP(ip!);if(!family||!/^\d+$/.test(prefix??''))return false;try{const list=new BlockList();list.addSubnet(ip!,Number(prefix),family===6?'ipv6':'ipv4');return !!isIP(host)&&list.check(host,isIP(host)===6?'ipv6':'ipv4');}catch{return false;}}
  return value.startsWith('*.')?host.endsWith(value.slice(1))&&host!==value.slice(2):host===value;
 });
}
function scopesOf(value:unknown){if(!Array.isArray(value)||!value.length||value.length>100||value.some(v=>typeof v!=='string'||v.length>253))throw new ChannelError('请填写 1–100 个域名、IP 或网段');
 const scopes=[...new Set(value.map(v=>String(v).trim().toLowerCase()))];for(const v of scopes){if(v.includes('/')){const [ip,p]=v.split('/');if(v.split('/').length!==2||!isIP(ip!)||!/^\d+$/.test(p??'')||Number(p)>(isIP(ip!)===6?128:32))throw new ChannelError('无效网段：'+v);}else if(!isIP(v)&&!/^(\*\.)?[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(v))throw new ChannelError('无效域名或 IP：'+v);}return scopes;}
async function freePort(){const s=createServer();await new Promise<void>((r,j)=>s.once('error',j).listen(0,'127.0.0.1',r));const port=(s.address() as {port:number}).port;await new Promise<void>(r=>s.close(()=>r()));return port;}
export class NetworkChannels{
 private children=new Map<string,ChildProcess>();private gateways=new Map<number,Promise<{proxy:TrafficProxy;scope:NetworkScope}>>();
 private timer:ReturnType<typeof setInterval>|undefined;private stopping=false;
 private starting=new Map<string,Promise<void>>();private restarts=new Map<string,ReturnType<typeof setTimeout>>();private revisions=new Map<string,number>();
 private relaySockets=new Set<Socket>();private packets=new Map<number,Awaited<ReturnType<typeof packetGateway>>>();
 private configurationContext=new AsyncLocalStorage<{client:PoolClient;active:boolean}>();
 private get db(){const context=this.configurationContext.getStore();return context?.active?context.client:this.pool;}
 private mutationTail:Promise<void>=Promise.resolve();
 private async configurationOperation<T>(fn:()=>Promise<T>):Promise<T>{
  const previous=this.mutationTail;let release!:()=>void;
  this.mutationTail=new Promise<void>(resolve=>{release=resolve;});
  await previous;let client:PoolClient|undefined,context:{client:PoolClient;active:boolean}|undefined;
  try{client=await this.pool.connect();await client.query("SELECT pg_advisory_lock(hashtext('gatyusha-network-config'))");context={client,active:true};return await this.configurationContext.run(context,fn);}
  finally{if(context)context.active=false;try{if(client){try{await client.query("SELECT pg_advisory_unlock(hashtext('gatyusha-network-config'))");}finally{client.release();}}}finally{release();}}
 }
 private probeAddress(value:unknown,scopes:string[]){
  const raw=String(value??'').trim();if(!raw)return '';
  let url:URL;try{url=new URL(raw);}catch{throw new ChannelError('测试地址须为完整 HTTP/HTTPS URL');}
  if(raw.length>2048||!['http:','https:'].includes(url.protocol)||url.username||url.password||!channelAllows(scopes,url))throw new ChannelError('测试地址须位于允许范围内，且不含账号密码');
  url.hash='';if(url.href.length>2048)throw new ChannelError('测试地址过长');return url.href;
 }
 private graphChain(row:Channel,rows:Channel[]):Channel[]{
  const map=new Map(rows.map(r=>[String(r.id),r])),chain=[row],seen=new Set([String(row.id)]);
  while(chain[0]!.parent_channel_id){
   const id=String(chain[0]!.parent_channel_id),parent=map.get(id);
   if(!parent||seen.has(id))throw new ChannelError('上级关系不能形成循环');
   if(!parent.relay_listen)throw new ChannelError('上级通道需要设置下级接入监听');
   seen.add(id);chain.unshift(parent);if(chain.length>8)throw new ChannelError('最多 8 级跳板');
  }
  return chain;
 }
 private async writeSecret(id:string,value:Secret){
  const file=path.join(this.folder(id),'secret.json'),temp=file+'.'+randomBytes(6).toString('hex')+'.tmp';
  try{await writeFile(temp,JSON.stringify(value),{mode:0o600});await rename(temp,file);}
  finally{await rm(temp,{force:true});}
 }
 readonly dir:string;
 constructor(readonly pool:Pool,private traffic:TrafficRuntime,dataDir:string,private readonly entryPort=18887){this.dir=path.join(dataDir,'network-channels');}
 async start(){await mkdir(this.dir,{recursive:true,mode:0o700});for(const row of (await this.db.query('SELECT * FROM network_channels WHERE enabled')).rows)await this.startChannel(row).catch(()=>console.warn('[network] 通道 '+row.id+' 启动失败'));
  this.timer=setInterval(()=>void this.sweep().catch(()=>{}),5000);this.timer.unref();}
 private folder(id:string){if(!/^\d+$/.test(id))throw new ChannelError('无效通道');return path.join(this.dir,id);}
 private async secret(id:string):Promise<Secret>{return JSON.parse(await readFile(path.join(this.folder(id),'secret.json'),'utf8'));}
 private async row(id:number|string):Promise<Channel>{const row=(await this.db.query('SELECT * FROM network_channels WHERE id=$1',[id])).rows[0];if(!row)throw new ChannelError('通道不存在',404);return {...row,id:String(row.id)};}
 private async event(id:string,type:string){await this.db.query("INSERT INTO business_events(business_kind,business_id,event_type,payload) VALUES('network_channel',$1,$2,'{}')",[id,type]);}
 async create(input:Record<string,unknown>){return this.configurationOperation(()=>this.createChannel(input));}
 private async createChannel(input:Record<string,unknown>){
  const name=String(input.name??'').trim(),host=String(input.server_host??'').trim();
  if(!name||name.length>100)throw new ChannelError('通道名称需为 1–100 个字符');
  if((!isIP(host)&&host.split('.').some(part=>!/^([a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)$/.test(part)))||!host||host.includes('/')||host.includes('@')||/[\s:#]/.test(host)||host.length>253)throw new ChannelError('填写现场机器可访问的服务端 IPv4 或域名，不含协议和端口');
  const parentId=input.parent_channel_id==null?null:Number(input.parent_channel_id);
  if(parentId!==null&&(!Number.isSafeInteger(parentId)||parentId<=0))throw new ChannelError('无效的上级通道');
  const parent=parentId?await this.row(parentId):undefined;
  if(parent&&(!parent.enabled||!parent.relay_listen))throw new ChannelError('上级通道需要启用中继监听');
  if(parent&&(await this.chain(parent)).length>=8)throw new ChannelError('最多 8 级跳板');
  const relay=String(input.relay_listen??'').trim();
  if(relay&&!/^(?:[a-zA-Z0-9.-]+|\[[a-fA-F0-9:]+\]):[0-9]{4,5}$/.test(relay))throw new ChannelError('中继监听使用 IP:端口格式');
  if(relay&&(Number(relay.split(':').at(-1))<1024||Number(relay.split(':').at(-1))>65535))throw new ChannelError('中继端口范围为 1024–65535');
  if(input.full_network!==undefined&&typeof input.full_network!=='boolean')throw new ChannelError('完整网络开关应为布尔值');
  const entryPort=parent?Number(parent.relay_listen.split(':').at(-1)):this.entryPort;
  const scopes=scopesOf(input.scopes),probeURL=this.probeAddress(input.probe_url,scopes);if(!existsSync(path.join(frpRoot(),'frps')))throw new ChannelError('尚未安装跳板连接组件',503);
  if(Number((await this.db.query('SELECT count(*)::int n FROM network_channels WHERE enabled')).rows[0].n)>=8)throw new ChannelError('最多启用 8 个跳板通道');
  const [control,socks,packet]=await Promise.all([freePort(),freePort(),freePort()]);if(new Set([control,socks,packet]).size!==3)throw new ChannelError('端口分配冲突，请重试',503);
  const row=(await this.db.query('INSERT INTO network_channels(name,server_host,control_port,socks_port,scopes,parent_channel_id,entry_port,relay_listen,full_network,packet_port,probe_url) VALUES($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10,$11) RETURNING *',[name,host,control,socks,JSON.stringify(scopes),parentId,entryPort,relay,input.full_network===true,packet,probeURL])).rows[0];
  const id=String(row.id),folder=this.folder(id);await mkdir(folder,{mode:0o700});
  try{
   const secret:Secret={token:randomBytes(32).toString('hex'),relay:randomBytes(32).toString('hex'),user:'gatyusha-'+id,password:randomBytes(24).toString('hex')};
   await writeFile(path.join(folder,'secret.json'),JSON.stringify(secret),{mode:0o600});
   execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-sha256','-days','365','-keyout',path.join(folder,'server.key'),'-out',path.join(folder,'ca.pem'),'-subj','/CN=gatyusha-network-channel','-addext','subjectAltName=DNS:gatyusha-network-channel','-addext','basicConstraints=critical,CA:TRUE'],{stdio:'ignore'});
   await chmod(path.join(folder,'server.key'),0o600);await this.startChannel(row);await this.event(id,'channel_created');
   return this.describe(await this.row(id));
  }catch(e){await this.db.query('UPDATE network_channels SET enabled=false WHERE id=$1',[id]);throw e;}
 }
 private scheduleRestart(id:string){
  if(this.stopping||this.restarts.has(id))return;
  const revision=this.revisions.get(id)??0;
  const timer=setTimeout(()=>{this.restarts.delete(id);void (async()=>{
   const row=await this.row(id);
   if(this.stopping||!row.enabled||(this.revisions.get(id)??0)!==revision)return;
   await this.startChannel(row);
  })().catch(()=>{if(!this.stopping&&(this.revisions.get(id)??0)===revision)this.scheduleRestart(id);});},2000);
  timer.unref();this.restarts.set(id,timer);
 }
 private async startChannel(row:Channel){
  if(this.stopping||!row.enabled)return;
  const id=String(row.id),pending=this.starting.get(id);if(pending)return pending;
  if(this.children.get(id)?.exitCode===null)return;
  const revision=this.revisions.get(id)??0;
  const work=this.openChannel(row,revision);this.starting.set(id,work);
  try{await work;}finally{if(this.starting.get(id)===work)this.starting.delete(id);}
 }
 private async openChannel(row:Channel,revision:number){
  const id=String(row.id);
  const folder=this.folder(id),secret=await this.secret(id);
  const config=`bindAddr = "127.0.0.1"
bindPort = ${row.control_port}
proxyBindAddr = "127.0.0.1"
allowPorts = [{ single = ${row.socks_port} }${row.packet_port?', { single = '+row.packet_port+' }':''}]
maxPortsPerClient = 2
auth.method = "token"
auth.token = ${quote(secret.token)}
transport.tls.force = true
transport.tls.certFile = ${quote(path.join(folder,'ca.pem'))}
transport.tls.keyFile = ${quote(path.join(folder,'server.key'))}
log.to = "console"
log.level = "error"
`;
  await writeFile(path.join(folder,'frps.toml'),config,{mode:0o600});
  if(this.stopping||(this.revisions.get(id)??0)!==revision)return;
  const child=spawn(path.join(frpRoot(),'frps'),['-c',path.join(folder,'frps.toml')],{stdio:['ignore','ignore','pipe']});
  child.stderr?.resume();const lost=()=>{if(this.children.get(id)!==child)return;this.children.delete(id);this.scheduleRestart(id);};child.on('error',lost);child.on('exit',lost);this.children.set(id,child);
  await new Promise<void>((resolve,reject)=>{const timer=setTimeout(resolve,300);child.once('error',e=>{clearTimeout(timer);reject(e);});child.once('exit',()=>{clearTimeout(timer);reject(new ChannelError('跳板接入端口启动失败',503));});});
 }
 private async online(row:Channel){if(!row.enabled||!this.children.has(String(row.id)))return false;
  const secret=await this.secret(String(row.id));
  return new Promise<boolean>(resolve=>{const socket=connect(row.socks_port,'127.0.0.1');let stage=0,buf=Buffer.alloc(0),done=false;
   const deadline=setTimeout(()=>finish(false),1800);const finish=(ok:boolean)=>{if(done)return;done=true;clearTimeout(deadline);socket.destroy();resolve(ok);};socket.on('end',()=>finish(false));socket.on('close',()=>finish(false));socket.setTimeout(1500,()=>finish(false));socket.on('error',()=>finish(false));
   socket.on('connect',()=>socket.write(Buffer.from([5,1,2])));
   socket.on('data',chunk=>{buf=Buffer.concat([buf,chunk]);if(buf.length<2)return;if(stage===0){if(buf[0]!==5||buf[1]!==2)return finish(false);stage=1;buf=buf.subarray(2);const u=Buffer.from(secret.user),p=Buffer.from(secret.password);socket.write(Buffer.concat([Buffer.from([1,u.length]),u,Buffer.from([p.length]),p]));}else finish(buf[0]===1&&buf[1]===0);});
  });
 }
 async chain(row:Channel):Promise<Channel[]>{const rows=[row],seen=new Set([String(row.id)]);while(rows[0]!.parent_channel_id){const parent=await this.row(rows[0]!.parent_channel_id!);if(seen.has(String(parent.id))||rows.length>=8)throw new ChannelError('跳板链配置无效',409);seen.add(String(parent.id));rows.unshift(parent);}return rows;}
 private async fullReady(row:Channel){if(!row.full_network||!row.enabled||!row.packet_port)return false;const secret=await this.secret(String(row.id));
  return new Promise<boolean>(resolve=>{const socket=connect(row.packet_port!,'127.0.0.1');let data='',done=false;const finish=(ok:boolean)=>{if(done)return;done=true;clearTimeout(timer);socket.destroy();resolve(ok);};const timer=setTimeout(()=>finish(false),1500);
   socket.on('connect',()=>socket.write(JSON.stringify({op:'status',token:secret.token})+'\n'));socket.on('error',()=>finish(false));socket.on('end',()=>finish(false));socket.on('data',b=>{data+=b;if(data.length>8192)return finish(false);if(data.includes('\n')){try{const r=JSON.parse(data.split('\n')[0]!);finish(r.ok===true&&r.full_network===true);}catch{finish(false);}}});
  });
 }
 async describe(row:Channel){
  const chain=await this.chain(row);
  const suggested=(await this.db.query("SELECT web_targets FROM tasks WHERE network_channel_id=$1 AND deleted_at IS NULL AND jsonb_array_length(web_targets)>0 ORDER BY id DESC LIMIT 20",[row.id])).rows.flatMap(r=>r.web_targets as string[]);
  const suggestedProbe=suggested.find(target=>{try{return channelAllows(row.scopes,new URL(target));}catch{return false;}})??'';
  const dependent=Number((await this.db.query("WITH RECURSIVE affected AS (SELECT id FROM network_channels WHERE id=$1 UNION ALL SELECT c.id FROM network_channels c JOIN affected a ON c.parent_channel_id=a.id) SELECT count(*)::int n FROM tasks WHERE network_channel_id IN(SELECT id FROM affected) AND status IN('created','running','paused') AND deleted_at IS NULL",[row.id])).rows[0].n);
  return {...row,probe_url:row.probe_url??'',suggested_probe_url:row.probe_url||suggestedProbe,
   full_network_ready:await this.fullReady(row),entry_port:row.entry_port??this.entryPort,
   chain:chain.map(c=>({id:String(c.id),name:c.name})),status:!row.enabled?'disabled':(await Promise.all(chain.map(c=>this.online(c)))).every(Boolean)?'online':'offline',
   last_checked_at:new Date().toISOString(),dependent_tasks:dependent,
   active_tasks:Number((await this.db.query("SELECT count(*)::int n FROM tasks WHERE network_channel_id=$1 AND kind='pentest' AND NOT archived AND status IN ('created','running','paused') AND deleted_at IS NULL",[row.id])).rows[0].n)};
 }
 async list(){const rows=(await this.db.query('SELECT * FROM network_channels ORDER BY id DESC')).rows;return Promise.all(rows.map(r=>this.describe({...r,id:String(r.id)})));}
 async forTask(id:number,version:number){
  const row=await this.row(id);if(Number(row.version)===Number(version))return this.describe(row);
  const record=(await this.db.query('SELECT config FROM network_channel_versions WHERE channel_id=$1 AND version=$2',[id,version])).rows[0];
  if(!record)throw new ChannelError('历史通道配置不存在',404);
  return {...record.config,historical:true,current_version:row.version,status:'offline',full_network_ready:false,active_tasks:0};
 }
 async update(id:number,patch:Record<string,unknown>){return this.configurationOperation(()=>this.updateChannel(id,patch));}
 private async updateChannel(id:number,patch:Record<string,unknown>){
  const allowed=['name','enabled','server_host','parent_channel_id','relay_listen','full_network','scopes','probe_url','expected_version'];
  if(Object.keys(patch).some(k=>!allowed.includes(k)))throw new ChannelError('不支持的通道设置项');
  const row=await this.row(id);
  if(patch.expected_version!==undefined&&Number(patch.expected_version)!==Number(row.version))throw new ChannelError('通道已被更新，请刷新后重新编辑',409);
  if(patch.enabled!==undefined&&typeof patch.enabled!=='boolean')throw new ChannelError('启用状态应为布尔值');
  if(patch.full_network!==undefined&&typeof patch.full_network!=='boolean')throw new ChannelError('完整网络开关应为布尔值');
  if(patch.name!==undefined&&typeof patch.name!=='string')throw new ChannelError('名称应为字符串');
  const name=patch.name===undefined?row.name:String(patch.name).trim(),host=patch.server_host===undefined?row.server_host:String(patch.server_host).trim();
  if(!name||name.length>100)throw new ChannelError('名称需为 1–100 个字符');
  if((!isIP(host)&&host.split('.').some(part=>!/^([a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)$/.test(part)))||!host||host.includes('/')||host.includes('@')||/[\s:#]/.test(host)||host.length>253)throw new ChannelError('接入地址填写 IPv4 或域名，不含协议和端口');
  const parentId=patch.parent_channel_id===undefined?(row.parent_channel_id==null?null:Number(row.parent_channel_id)):patch.parent_channel_id==null?null:Number(patch.parent_channel_id);
  if(parentId!==null&&(!Number.isSafeInteger(parentId)||parentId<=0))throw new ChannelError('无效的上级通道');
  const relay=patch.relay_listen===undefined?row.relay_listen:String(patch.relay_listen).trim();
  if(relay&&(!/^(?:[a-zA-Z0-9.-]+|\[[a-fA-F0-9:]+\]):[0-9]{4,5}$/.test(relay)||Number(relay.split(':').at(-1))<1024||Number(relay.split(':').at(-1))>65535))throw new ChannelError('下级监听填写 IP:端口，端口范围 1024–65535');
  const scopes=patch.scopes===undefined?row.scopes:scopesOf(patch.scopes),enabled=patch.enabled===undefined?row.enabled:Boolean(patch.enabled);
  const all=(await this.db.query('SELECT * FROM network_channels ORDER BY id')).rows.map(r=>({...r,id:String(r.id)})) as Channel[];
  const parent=parentId===null?undefined:all.find(c=>Number(c.id)===parentId);
  if(parentId!==null&&!parent)throw new ChannelError('上级通道不存在',404);
  if(parentId!==null&&parentId!==Number(row.parent_channel_id)&&!parent?.enabled)throw new ChannelError('请选择已启用的上级通道');
  if(enabled&&!row.enabled&&all.filter(c=>c.enabled).length>=8)throw new ChannelError('最多启用 8 个跳板通道');
  const next:Channel={...row,name,server_host:host,parent_channel_id:parentId==null?null:String(parentId),relay_listen:relay,scopes,enabled,
   entry_port:parent?Number(parent.relay_listen.split(':').at(-1)):this.entryPort,
   full_network:patch.full_network===undefined?row.full_network:Boolean(patch.full_network),
   probe_url:String(patch.probe_url===undefined?row.probe_url??'':patch.probe_url??'')};
  const configFields=['server_host','parent_channel_id','relay_listen','full_network','entry_port'] as const;
  const changed=configFields.some(key=>String(next[key]??'')!==String((key==='entry_port'?row.entry_port??this.entryPort:row[key])??''))||
   JSON.stringify([...scopes].sort())!==JSON.stringify([...row.scopes].sort());
  const proposed=all.map(c=>c.id===String(id)?next:c);
  for(const candidate of proposed)this.graphChain(candidate,proposed);
  const affected=all.filter(c=>this.graphChain(c,all).some(p=>p.id===String(id)));
  if(changed){
   const active=(await this.db.query("SELECT id FROM tasks WHERE network_channel_id=ANY($1::bigint[]) AND status IN('created','running','paused') AND deleted_at IS NULL ORDER BY id LIMIT 10",[affected.map(c=>c.id)])).rows;
   if(active.length)throw new ChannelError('通道或下级仍有关联的未结束任务：'+active.map(t=>'#'+t.id).join('、')+'；结束任务后可修改连接配置，名称和测试地址可直接修改',409);
  }
  if(patch.probe_url===undefined){try{next.probe_url=this.probeAddress(next.probe_url,scopes);}catch{next.probe_url='';}}
  else next.probe_url=this.probeAddress(patch.probe_url,scopes);
  const backups=new Map<string,Secret>();const client=this.configurationContext.getStore()!.client;let committed=false;
  try{
   await client.query('BEGIN');
   if(changed){
    for(const old of affected){
     const snapshot={...old,chain:this.graphChain(old,all).map(c=>({id:c.id,name:c.name,version:c.version}))};
     await client.query('INSERT INTO network_channel_versions(channel_id,version,config) VALUES($1,$2,$3::jsonb) ON CONFLICT DO NOTHING',[old.id,old.version,JSON.stringify(snapshot)]);
    }
    for(const old of [...affected].reverse())await this.stopChannel(old.id);
    for(const [task,pending]of this.gateways){const gateway=await pending.catch(()=>undefined);if(gateway&&affected.some(c=>Number(c.id)===gateway.scope.channelId))await this.stopTask(task);}
    for(const old of affected){
     backups.set(old.id,await this.secret(old.id));
     await this.writeSecret(old.id,{token:randomBytes(32).toString('hex'),relay:randomBytes(32).toString('hex'),user:'gatyusha-'+old.id,password:randomBytes(24).toString('hex')});
    }
   }
   await client.query("UPDATE network_channels SET name=$2,server_host=$3,parent_channel_id=$4,entry_port=$5,relay_listen=$6,full_network=$7,scopes=$8::jsonb,enabled=$9,probe_url=$10,version=version+$11,updated_at=now() WHERE id=$1",
    [id,next.name,next.server_host,parentId,next.entry_port,next.relay_listen,next.full_network,JSON.stringify(next.scopes),next.enabled,next.probe_url,changed?1:0]);
   if(changed)for(const child of affected.filter(c=>c.id!==String(id))){
    const immediate=Number(child.parent_channel_id)===id;
    const entry=immediate?Number(relay.split(':').at(-1)):child.entry_port;
    const relayHost=(address:string)=>{const host=address.slice(0,address.lastIndexOf(':'));return host.startsWith('[')&&host.endsWith(']')?host.slice(1,-1):host;};
    const oldHost=relayHost(row.relay_listen),newHost=relayHost(relay);
    // Preserve customer NAT/DNS addresses. Only follow an address that exactly
    // matched the old listener; wildcard listeners never become dial addresses.
    const host=immediate&&child.server_host===oldHost&&newHost&&!newHost.includes(':')&&newHost!=='0.0.0.0'?newHost:child.server_host;
    await client.query('UPDATE network_channels SET entry_port=$2,server_host=$3,version=version+1,updated_at=now() WHERE id=$1',[child.id,entry,host]);
   }
   await client.query('COMMIT');committed=true;
  }catch(error){
   await client.query('ROLLBACK');
   for(const [channel,secret]of backups)await this.writeSecret(channel,secret);
   throw error;
  }finally{
   if(changed)for(const current of committed?(await this.db.query('SELECT * FROM network_channels WHERE id=ANY($1::bigint[])',[affected.map(c=>c.id)])).rows:affected)
    if(current.enabled)await this.startChannel(current).catch(()=>console.warn('[network] 通道 '+current.id+' 等待恢复'));
  }
  if(!changed){if(next.enabled)await this.startChannel(next);else{
   await this.stopChannel(String(id));
   for(const [task,pending]of this.gateways){const gateway=await pending.catch(()=>undefined);if(gateway&&(await this.chain(await this.row(gateway.scope.channelId!))).some(c=>Number(c.id)===id))await this.stopTask(task);}
  }}
  await this.event(String(id),changed?'channel_reconfigured':patch.enabled!==undefined?(enabled?'channel_enabled':'channel_disabled'):'channel_updated');
  return {...await this.describe(await this.row(id)),requires_redeploy:changed,affected_channels:changed?affected.map(c=>({id:c.id,name:c.id===String(id)?name:c.name})):[]};
 }

 async connector(id:number,platform:string){return this.configurationOperation(()=>this.connectorBundle(id,platform));}
 private async connectorBundle(id:number,platform:string){
  const row=await this.row(id);if(!row.enabled)throw new ChannelError('通道已停用');
  if(!['linux_amd64','windows_amd64'].includes(platform))throw new ChannelError('请选择 Linux 或 Windows x64');
  const folder=this.folder(String(id)),secret=await this.secret(String(id)),windows=platform.startsWith('windows'),binary=path.join(frpRoot(),windows?'frpc.exe':'frpc');
  if(!existsSync(binary))throw new ChannelError('对应平台连接程序尚未安装',503);
  const config=`serverAddr = "127.0.0.1"
serverPort = ${row.control_port}
loginFailExit = false
transport.proxyURL = ${quote(`http://gatyusha-${id}:${secret.relay}@${row.server_host}:${row.entry_port??this.entryPort}`)}
auth.method = "token"
auth.token = ${quote(secret.token)}
transport.tls.enable = true
transport.tls.trustedCaFile = "ca.pem"
transport.tls.serverName = "gatyusha-network-channel"
transport.heartbeatInterval = 5
transport.heartbeatTimeout = 15
log.to = "console"
log.level = "error"
[[proxies]]
name = "gatyusha-channel-${id}"
type = "tcp"
remotePort = ${row.socks_port}
[proxies.plugin]
type = "socks5"
username = ${quote(secret.user)}
password = ${quote(secret.password)}
`;
  const packetConfig={version:row.version,listen:'127.0.0.1:'+row.packet_port,token:secret.token,scopes:row.scopes,full_network:row.full_network,relay_listen:row.relay_listen,entry:row.server_host+':'+(row.entry_port??this.entryPort),frpc:windows?'frpc.exe':'frpc'};
  const extra:Record<string,Uint8Array>=row.packet_port?{'connector.json':strToU8(JSON.stringify(packetConfig,null,2)),[windows?'gatyusha-connector.exe':'gatyusha-connector']:new Uint8Array(await readFile(path.join(frpRoot(),windows?'gatyusha-connector.exe':'gatyusha-connector')))}:{};
  const packetProxy=row.packet_port?'\n[[proxies]]\nname = "gatyusha-packets-'+id+'"\ntype = "tcp"\nremotePort = '+row.packet_port+'\nlocalIP = "127.0.0.1"\nlocalPort = '+row.packet_port+'\n':'';
  if(row.packet_port)extra['THIRD-PARTY-NOTICES.txt']=new Uint8Array(await readFile(path.join(frpRoot(),'THIRD-PARTY-NOTICES.txt')));
  if(windows&&row.full_network){extra['wintun.dll']=new Uint8Array(await readFile(path.join(frpRoot(),'wintun.dll')));extra['WINTUN-LICENSE.txt']=new Uint8Array(await readFile(path.join(frpRoot(),'WINTUN-LICENSE.txt')));}
  const launch=row.packet_port?'Linux: chmod 600 connector.json frpc.toml && chmod +x frpc gatyusha-connector && '+(row.full_network?'sudo ':'')+'./gatyusha-connector -config connector.json\nWindows'+(row.full_network?' (管理员)':'')+': .\\\\gatyusha-connector.exe -config connector.json':'Linux: chmod 600 frpc.toml && chmod +x frpc && ./frpc -c frpc.toml\nWindows: .\\\\frpc.exe -c frpc.toml';
  await this.event(String(id),'connector_downloaded');
  return zipSync({...extra,[windows?'frpc.exe':'frpc']:new Uint8Array(await readFile(binary)),'frpc.toml':strToU8(config+packetProxy),'ca.pem':new Uint8Array(await readFile(path.join(folder,'ca.pem'))),'README.txt':strToU8('通道：'+row.name+' · 配置版本 v'+row.version+'\n本配置包含连接凭据，请妥善保管。仅在指定现场机器运行。\n'+launch+'\n关闭程序即断开通道。完整网络需管理员权限、TUN 和 NAT；中继仅在所填监听地址接收下级连接。\n'),'LICENSE':new Uint8Array(await readFile(path.join(frpRoot(),'LICENSE')))});
 }
 async handleConnect(req:IncomingMessage,socket:Socket,head:Buffer){
  try{
   if(this.stopping||this.relaySockets.size>=128){socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');return;}
   const raw=req.headers['proxy-authorization'];
   const decoded=typeof raw==='string'&&raw.startsWith('Basic ')?Buffer.from(raw.slice(6),'base64').toString():'';
   const match=decoded.match(/^gatyusha-(\d+):([a-f0-9]{64})$/);
   if(!match){socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="Gatyusha channel"\r\nConnection: close\r\n\r\n');return;}
   const row=await this.row(match[1]!),secret=await this.secret(String(row.id));
   const provided=Buffer.from(match[2]!),expected=Buffer.from(secret.relay);
   if(!(await this.chain(row)).every(c=>c.enabled)||provided.length!==expected.length||!timingSafeEqual(provided,expected)||req.url!=='127.0.0.1:'+row.control_port){socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');return;}
   const upstream=connect(row.control_port,'127.0.0.1');for(const peer of [socket,upstream]){this.relaySockets.add(peer);peer.on('close',()=>{this.relaySockets.delete(peer);socket.destroy();upstream.destroy();});peer.on('error',()=>{socket.destroy();upstream.destroy();});}
   upstream.once('connect',()=>{socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');if(head.length)upstream.write(head);socket.pipe(upstream).pipe(socket);});
  }catch{socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');}
 }
 private async inheritedStopped(taskId:number){
  return !!(await this.db.query("SELECT 1 FROM business_model_runs r WHERE r.task_id=$1 AND r.trigger_kind IN ('initial','discovery') AND EXISTS(SELECT 1 FROM task_business_models m WHERE m.modeling_task_id=r.task_id) AND NOT EXISTS(SELECT 1 FROM task_business_models m JOIN tasks p ON p.id=m.task_id WHERE m.modeling_task_id=r.task_id AND p.status IN ('created','running','paused') AND NOT p.paused AND p.deleted_at IS NULL)",[taskId])).rowCount;
 }
 private async authorize(taskId:number,url:URL,humanBrowser=false){
  const t=(await this.db.query('SELECT network_channel_id,network_version,status,paused,deleted_at FROM tasks WHERE id=$1',[taskId])).rows[0];
  if(!t||t.deleted_at||await this.inheritedStopped(taskId)||(!humanBrowser&&(t.status!=='running'||t.paused))||(humanBrowser&&!['created','running'].includes(t.status)))throw new ChannelError('任务已暂停或结束',409);
  const row=await this.row(t.network_channel_id);if(!(await this.chain(row)).every(c=>c.enabled)||Number(t.network_version)!==row.version)throw new ChannelError('任务绑定的跳板通道不可用',503);
  if(!channelAllows(row.scopes,url))throw new ChannelError('目标不在跳板通道允许范围',403);
  if(!(await Promise.all((await this.chain(row)).map(c=>this.online(c)))).every(Boolean))throw new ChannelError('跳板链离线，目标访问已暂停',503);
 }
 async scope(taskId?:number,humanBrowser=false):Promise<NetworkScope>{
  if(this.stopping)throw new ChannelError('网络通道正在关闭',503);
  if(!taskId){const mode=(await this.db.query("SELECT value FROM app_settings WHERE key='settings.network_mode'")).rows[0]?.value;return {mode:mode==='jump'?'jump':'standard'};}
  const t=(await this.db.query('SELECT network_mode,network_channel_id,network_version,status,paused,kind,goal,EXISTS(SELECT 1 FROM android_device_requests r WHERE r.task_id=tasks.id) AS android_used FROM tasks WHERE id=$1 AND deleted_at IS NULL',[taskId])).rows[0];
  if(!t)throw new ChannelError('任务不存在或已删除',404);
  if(t.network_mode!=='jump'){
   if(!t.android_used&&!/\bAPK\b|安卓|Android/i.test(t.goal??''))return {taskId,mode:'standard'};
   let pending=this.gateways.get(taskId);if(!pending){pending=this.androidGateway(taskId);this.gateways.set(taskId,pending);pending.catch(()=>{if(this.gateways.get(taskId)===pending)this.gateways.delete(taskId);});}return (await pending).scope;
  }
  if(humanBrowser){
    if(!['created','running'].includes(t.status)||(t.kind==='modeling'&&await this.inheritedStopped(taskId)))throw new ChannelError('任务已结束',409);
    const row=await this.row(t.network_channel_id),secret=await this.secret(String(row.id));
    return {taskId,mode:'jump',channelId:Number(row.id),upstream:'socks5h://'+secret.user+':'+secret.password+'@127.0.0.1:'+row.socks_port,
      authorize:async(url:URL)=>this.authorize(taskId,url,true)};
  }
  if(t.status!=='running'||t.paused||(t.kind==='modeling'&&await this.inheritedStopped(taskId)))return {taskId,mode:'jump',channelId:Number(t.network_channel_id)};
  let pending=this.gateways.get(taskId);
  if(!pending){pending=this.gateway(taskId,t);this.gateways.set(taskId,pending);pending.catch(()=>{if(this.gateways.get(taskId)===pending)this.gateways.delete(taskId);});}
  const scope=(await pending).scope;if(scope.route)scope.route.capture=this.traffic.enabled()?this.traffic.store:undefined;return scope;
 }
 private async androidGateway(taskId:number){
  const blocked=new BlockList();for(const [ip,bits] of [['0.0.0.0',8],['10.0.0.0',8],['127.0.0.0',8],['169.254.0.0',16],['172.16.0.0',12],['192.168.0.0',16],['224.0.0.0',4]] as const)blocked.addSubnet(ip,bits,'ipv4');blocked.addAddress('::','ipv6');blocked.addAddress('::1','ipv6');blocked.addSubnet('fc00::',7,'ipv6');blocked.addSubnet('fe80::',10,'ipv6');// BlockList already applies IPv4 ranges to IPv4-mapped IPv6 addresses.
  const authorize=async(url:URL)=>{
   const live=(await this.db.query("SELECT 1 FROM tasks WHERE id=$1 AND status='running' AND NOT paused AND deleted_at IS NULL",[taskId])).rowCount;if(!live)throw new ChannelError('任务已停止',409);
   if(!['http:','https:'].includes(url.protocol)||!['','80','443'].includes(url.port))throw new ChannelError('安卓任务的命令仅通过HTTP出口访问公开Web端点；设备操作请用受管工具',403);
   const host=url.hostname.replace(/^\[|\]$/g,'');const addresses=await lookup(host,{all:true});if(!addresses.length||addresses.some(a=>blocked.check(a.address,a.family===6?'ipv6':'ipv4')))throw new ChannelError('命令隔离网络禁止连接宿主、ADB与内网服务；设备操作请用受管工具',403);return true;
  };
  const proxy=new TrafficProxy(this.traffic.store,0,{authorize,context:{taskId},capture:()=>this.traffic.enabled(),strictTLS:true,credential:randomBytes(24).toString('hex')});
  await proxy.start();const folder=path.join(this.dir,'android');await mkdir(folder,{recursive:true,mode:0o700});const unixSocket=path.join(folder,'task-'+taskId+'.sock');try{await proxy.startUnix(unixSocket);}catch(e){await proxy.stop();throw e;}
  const workdir=path.join(this.dir,'..','workspace','tasks',String(taskId));await mkdir(workdir,{recursive:true,mode:0o700});
  return{proxy,scope:{taskId,mode:'standard' as const,isolated:true,unixSocket,workdir,caFile:proxy.caFile,authorize:async(url:URL)=>{await authorize(url);},route:{proxy:proxy.authenticatedAddress(),caFile:proxy.caFile,capture:this.traffic.enabled()?this.traffic.store:undefined}}};
 }
 private async gateway(taskId:number,t:any){
  const row=await this.row(t.network_channel_id),secret=await this.secret(String(row.id));
  const upstream=`socks5h://${secret.user}:${secret.password}@127.0.0.1:${row.socks_port}`;
  const proxy=new TrafficProxy(this.traffic.store,0,{authorize:async(url)=>{await this.authorize(taskId,url);return true;},context:{taskId},capture:()=>this.traffic.enabled(),strictTLS:true,credential:randomBytes(24).toString('hex')});
  proxy.setUpstream(upstream);await proxy.start();
  const unixSocket=path.join(this.folder(String(row.id)),`task-${taskId}.sock`);try{await proxy.startUnix(unixSocket);}catch(e){await proxy.stop();throw e;}
  const workdir=path.join(this.dir,'..','workspace','tasks',String(taskId));await mkdir(workdir,{recursive:true,mode:0o700});
  let packetSocket:string|undefined;
  if(row.full_network&&row.packet_port){packetSocket=path.join(this.folder(String(row.id)),'task-'+taskId+'-packets.sock');
   const active=async()=>{const task=(await this.db.query('SELECT status,paused,deleted_at FROM tasks WHERE id=$1',[taskId])).rows[0];const fresh=await this.row(row.id);if(!task||task.status!=='running'||task.paused||task.deleted_at||await this.inheritedStopped(taskId)||!(await this.chain(fresh)).every(c=>c.enabled)||fresh.version!==Number(t.network_version))throw new ChannelError('任务或通道已停止',409);};
   try{this.packets.set(taskId,await packetGateway(packetSocket,row,secret.token,active));}catch(e){await proxy.stop();throw e;}
  }
  const scope:NetworkScope={taskId,mode:'jump',channelId:Number(row.id),name:row.name,unixSocket,packetSocket,workdir,caFile:proxy.caFile,
   upstream,authorize:async(url:URL)=>this.authorize(taskId,url),
   route:{proxy:proxy.authenticatedAddress(),caFile:proxy.caFile,capture:this.traffic.enabled()?this.traffic.store:undefined}};
  return {proxy,scope};
 }
 async probe(id:number,target:string,signal:AbortSignal){
  const row=await this.row(id),chain=await this.chain(row);
  if(!target.trim()){
   const checks=await Promise.all(chain.map(async c=>({id:c.id,name:c.name,status:!c.enabled?'disabled':await this.online(c)?'online':'offline'})));
   const proxyReady=checks.every(c=>c.status==='online'),fullReady=proxyReady&&row.full_network?await this.fullReady(row):false;
   return {kind:'channel',ready:proxyReady&&(!row.full_network||fullReady),proxy_ready:proxyReady,full_network:row.full_network,full_network_ready:fullReady,chain:checks};
  }
  const address=this.probeAddress(target,row.scopes);
  if(!(await Promise.all(chain.map(c=>this.online(c)))).every(Boolean))throw new ChannelError('跳板链离线',503);
  const secret=await this.secret(String(id));const {targetRequest}=await import('../traffic/network.ts');
  const response=await targetRequest(address,'GET',undefined,signal,undefined,undefined,{}, {proxy:'socks5h://'+secret.user+':'+secret.password+'@127.0.0.1:'+row.socks_port,caFile:''});
  await this.event(String(id),'connectivity_checked');return {kind:'target',reachable:true,status:response.status,target:address};
 }

 async stopTask(taskId:number,cascade=true){
  const p=this.gateways.get(taskId);this.gateways.delete(taskId);
  const g=p?await p.catch(()=>undefined):undefined;
  const packet=this.packets.get(taskId);this.packets.delete(taskId);await packet?.close();
  await g?.proxy.stop();if(g?.scope.unixSocket)await rm(g.scope.unixSocket,{force:true});
  if(cascade){const rows=(await this.db.query("SELECT m.modeling_task_id FROM task_business_models m JOIN business_model_runs r ON r.task_id=m.modeling_task_id WHERE m.task_id=$1 AND r.trigger_kind IN ('initial','discovery') AND NOT EXISTS(SELECT 1 FROM task_business_models l JOIN tasks owner ON owner.id=l.task_id WHERE l.modeling_task_id=m.modeling_task_id AND owner.status IN ('created','running','paused') AND NOT owner.paused AND owner.deleted_at IS NULL)",[taskId])).rows;await Promise.all(rows.map(r=>this.stopTask(Number(r.modeling_task_id),false)));}
 }
 private async stopChannel(id:string){this.revisions.set(id,(this.revisions.get(id)??0)+1);clearTimeout(this.restarts.get(id));this.restarts.delete(id);await this.starting.get(id)?.catch(()=>{});const child=this.children.get(id);this.children.delete(id);if(!child)return;await new Promise<void>(resolve=>{const timer=setTimeout(()=>{child.kill('SIGKILL');resolve();},2000);child.once('exit',()=>{clearTimeout(timer);resolve();});child.kill('SIGTERM');});}
 private async sweep(){if(this.stopping)return;for(const task of this.gateways.keys()){const row=(await this.db.query("SELECT status,paused,deleted_at,EXISTS(SELECT 1 FROM android_login_assistance a WHERE a.state IN('pausing','active','resuming') AND (a.task_id=$1 OR EXISTS(SELECT 1 FROM jsonb_array_elements(a.paused_children) child WHERE child->>'id'=($1::bigint)::text))) AS manual_hold FROM tasks WHERE id=$1",[task])).rows[0];if(!row||row.status!=='running'||(row.paused&&!row.manual_hold)||row.deleted_at)await this.stopTask(task);}}
 async close(){this.stopping=true;for(const timer of this.restarts.values())clearTimeout(timer);this.restarts.clear();await Promise.allSettled([...this.starting.values()]);for(const socket of this.relaySockets)socket.destroy();if(this.timer)clearInterval(this.timer);await Promise.allSettled([...new Set([...this.gateways.keys(),...this.packets.keys()])].map(id=>this.stopTask(id)));await Promise.allSettled([...this.children.keys()].map(id=>this.stopChannel(id)));}
}
