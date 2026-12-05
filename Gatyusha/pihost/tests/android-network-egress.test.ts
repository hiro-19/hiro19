import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {request} from 'node:http';
import {NetworkChannels} from '../src/domains/network/channels.ts';

test('APK task egress permits public IPv4 and blocks internal IPv4 and mapped IPv6',async()=>{
 const dir=await mkdtemp('/tmp/android-egress-');let active=true;
 const db={query:async()=>({rows:[{network_mode:'standard',goal:'Owned APK',status:'running',paused:false}],rowCount:active?1:0})};
 const channels=new NetworkChannels(db as any,{store:{dir:dir+'/traffic'},enabled:()=>false} as any,dir);
 try{
  const scope=await channels.scope(1);assert.equal(scope.isolated,true);
  for(const ip of ['157.148.54.66','220.194.118.225','8.8.8.8','[2606:4700:4700::1111]','[::ffff:157.148.54.66]'])await scope.authorize!(new URL('https://'+ip+'/'));
  for(const ip of ['127.0.0.1','10.10.10.163','172.16.0.1','192.168.1.1','169.254.169.254','[::1]','[fc00::1]','[::ffff:127.0.0.1]','[::ffff:10.10.10.163]'])await assert.rejects(()=>scope.authorize!(new URL('https://'+ip+'/')),/禁止连接/);
  await assert.rejects(()=>scope.authorize!(new URL('http://157.148.54.66:5555/')),/公开Web端点/);
  // CONNECT proves the actual proxy accepts the public address, without
  // establishing TLS or sending any request to that external target.
  const proxy=new URL(scope.route!.proxy);
  const code=await new Promise<number>((resolve,reject)=>{
   const r=request({host:proxy.hostname,port:proxy.port,method:'CONNECT',path:'157.148.54.66:443',headers:{'proxy-authorization':'Basic '+Buffer.from(decodeURIComponent(proxy.username)+':'+decodeURIComponent(proxy.password)).toString('base64')}});
   r.on('connect',(res,socket)=>{socket.destroy();resolve(res.statusCode!);});r.on('error',reject);r.setTimeout(5000,()=>r.destroy(new Error('CONNECT timed out')));r.end();
  });assert.equal(code,200);
  active=false;await assert.rejects(()=>scope.authorize!(new URL('https://157.148.54.66/')),/任务已停止/);
 }finally{await channels.close();await rm(dir,{recursive:true,force:true});}
});
