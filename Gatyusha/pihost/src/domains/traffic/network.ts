import {currentNetwork,taskNetworkScope} from '../network/context.ts';
import {HttpProxyAgent} from 'http-proxy-agent';
import {HttpsProxyAgent} from 'https-proxy-agent';
import {SocksProxyAgent} from 'socks-proxy-agent';
import {request as httpRequest,type IncomingHttpHeaders} from 'node:http';
import {request as httpsRequest} from 'node:https';
import {checkServerIdentity,type PeerCertificate} from 'node:tls';
import {readFileSync} from 'node:fs';
import {decodeTargetBody,decodeTargetBytes} from './decode.ts';
import {randomUUID} from 'node:crypto';
import {CONTEXT_HEADER,issueCapture,revokeCapture,type CaptureContext} from './context.ts';
import type {CapturedExchange} from './store.ts';
export interface TargetRoute {reverseProxyId?:string;proxy:string;caFile:string;capture?:{record(x:CapturedExchange):string;receipt(requestId:string,view:string):string|undefined}}
let resolver:()=>TargetRoute=()=>({proxy:'',caFile:''});
export function bindTargetRoute(fn:(()=>TargetRoute)|null){resolver=fn??(()=>({proxy:'',caFile:''}));}
export function targetRoute():TargetRoute{
 const scoped=currentNetwork();
 if(scoped?.mode==='jump'||scoped?.isolated){if(!scoped.taskId||!scoped.route)throw new Error('跳板模式需要关联测试任务');return scoped.route;}
 return resolver();
}
export function validateGlobalProxy(raw:string):string|null{
  raw=raw.trim();if(!raw)return null;
  const scheme=/^([A-Za-z][A-Za-z0-9+.-]*):/.exec(raw)?.[1]??'';
  if(!scheme)return `代理 ${JSON.stringify(raw)} 缺少协议(用 http://、https:// 或 socks5://)`;
  if(!['http','https','socks5'].includes(scheme))return `不支持的代理协议 ${JSON.stringify(scheme)}(用 http、https 或 socks5)`;
  if(!raw.startsWith(scheme+'://')||!raw.slice(scheme.length+3).split(/[/?#]/)[0])return `代理 ${JSON.stringify(raw)} 缺少主机地址`;
  try{const u=new URL(raw);if(!u.hostname)return `代理 ${JSON.stringify(raw)} 缺少主机地址`;}catch{return `解析代理地址 ${JSON.stringify(raw)}: 无效的代理地址`;}
  return null;
}
export function proxyAgent(proxy:string,secure:boolean,options:Record<string,unknown>={}){
  const u=new URL(proxy);if(['socks5:','socks5h:','socks:'].includes(u.protocol))return new SocksProxyAgent(u,options);
  if(!['http:','https:'].includes(u.protocol))throw new Error('unsupported upstream proxy protocol');
  return secure?new HttpsProxyAgent(u,options):new HttpProxyAgent(u,options);
}
export function targetEnvironment():NodeJS.ProcessEnv{
  const {proxy,caFile}=targetRoute();if(!proxy)return{};
  return{http_proxy:proxy,HTTP_PROXY:proxy,https_proxy:proxy,HTTPS_PROXY:proxy,all_proxy:proxy,ALL_PROXY:proxy,
    no_proxy:'',NO_PROXY:'',...(caFile?{SSL_CERT_FILE:caFile,CURL_CA_BUNDLE:caFile,REQUESTS_CA_BUNDLE:caFile,NODE_EXTRA_CA_CERTS:caFile}:{})};
}
/** Only target traffic uses this route. Provider/DB/notification transports never inherit it. */
/** 原始响应最多收这么多字节：普通探测不该把整个安装包读进内存。 */
const MAX_RAW_RESPONSE_BYTES=16*1024*1024;

export async function targetRequest(url:string,method:string,body:string|undefined,signal:AbortSignal,proxyOverride?:string,context?:Omit<CaptureContext,'requestId'|'view'>,headers:Record<string,string>={},routeOverride?:TargetRoute):Promise<{status:number;headers:IncomingHttpHeaders;body:string;bytes:Buffer;request_id?:string;capture_id?:string;wire_capture_id?:string;truncated?:boolean;undecoded?:boolean;decode_error?:string}>{
  const scoped=(context?.taskId?await taskNetworkScope(context.taskId):undefined)??currentNetwork();
  if(scoped?.mode==='jump'&&!scoped.route)throw new Error('跳板任务当前不可发起网络访问');
  const u=new URL(url),route=routeOverride??scoped?.route??targetRoute(),proxy=proxyOverride||route.proxy,tls=route.caFile?{ca:readFileSync(route.caFile),checkServerIdentity:(_host:string,cert:PeerCertificate)=>checkServerIdentity(u.hostname.replace(/^\[|\]$/g,''),cert)}:{},agent=proxy&&!proxyOverride?proxyAgent(proxy,u.protocol==='https:',tls):false;
  const requestId=randomUUID(),wire:CaptureContext={...context,requestId,view:'wire',reverse:!!proxyOverride};
  const ticket=route.capture&&context?.taskId?issueCapture(wire):'';
  const outgoing={'user-agent':'GATYUSHA-SecurityTest/1.0',...headers,...(body!==undefined?{'content-length':String(Buffer.byteLength(body))}:{}),...(ticket?{[CONTEXT_HEADER]:ticket}:{})};
  try{return await new Promise((resolve,reject)=>{
    // Managed crypto proxies consume an absolute URI, including HTTPS targets; CONNECT would hide the plaintext.
    const send=proxyOverride?httpRequest:u.protocol==='https:'?httpsRequest:httpRequest;
    const req=send(proxyOverride?new URL(proxyOverride):u,{method,...(proxyOverride?{path:u.href,agent:false}:{agent,...tls}),signal,headers:outgoing},res=>{
      const chunks:Buffer[]=[];let size=0,truncated=false;
      res.on('data',(c:Buffer)=>{
        if(size+c.length>MAX_RAW_RESPONSE_BYTES){
          truncated=true;const room=Math.max(0,MAX_RAW_RESPONSE_BYTES-size);
          if(room>0)chunks.push(c.subarray(0,room));
          size=MAX_RAW_RESPONSE_BYTES;
          // 已经够了：主动停止接收，避免把大包读完
          res.removeAllListeners('data');res.destroy();
          deliver();               // destroy 之后 end 不会再触发，这里直接交回受限前缀
          return;
        }
        size+=c.length;chunks.push(c);
      });
      // 主动截断会 destroy 流，end 不会再触发：收尾必须只做一次且由截断分支直接调用
      let settled=false;
      const deliver=()=>{if(settled)return;settled=true;try{
        if(res.headers['x-gatyusha-network-error'])throw new Error(decodeURIComponent(String(res.headers['x-gatyusha-network-error'])));
        const raw=Buffer.concat(chunks),encoding=String(res.headers['content-encoding']??'');
        let bytes: Buffer<ArrayBufferLike> = raw,text='',undecoded=false,decodeError:string|undefined;
        if(truncated&&encoding){
          // 截断的压缩流本来就不完整，解压只会得到一个看不懂的错误
          undecoded=true;
        }else{
          try{bytes=decodeTargetBytes(raw,encoding);text=decodeTargetBody(bytes,'',String(res.headers['content-type']??''));}
          catch(e){undecoded=true;decodeError=String((e as Error)?.message??e).slice(0,200);}
        }
        const status=res.statusCode??0,wireId=route.capture?.receipt(requestId,'wire');let plainId:string|undefined;
        if(proxyOverride&&route.capture&&context?.taskId&&!wireId)throw new Error('逆向请求没有经过 MITM，不能作为已采集的检查证据；请核对适配器与路由');
        if(proxyOverride&&route.capture&&context?.taskId)plainId=route.capture.record({url,method,status,requestType:headers['content-type']??'',contentType:String(res.headers['content-type']??''),reqHead:method+' '+u.pathname+u.search+'\n'+Object.entries(outgoing).filter(([k])=>k!==CONTEXT_HEADER).map(([k,v])=>k+': '+v).join('\n'),respHead:'HTTP '+status+'\n'+Object.entries(res.headers).map(([k,v])=>k+': '+v).join('\n'),reqBody:Buffer.from(body??''),respBody:bytes,context:{...wire,view:'plaintext'}});
        resolve({status,headers:res.headers,body:text,bytes,request_id:requestId,capture_id:plainId??wireId,wire_capture_id:wireId,
          ...(truncated?{truncated:true}:{}),...(undecoded?{undecoded:true}:{}),...(decodeError?{decode_error:decodeError}:{})});
      }catch(e){reject(e);}};   // settled 已在入口置位，这里直接拒绝，不能再被条件挡住
      res.on('error',e=>{if(settled)return;settled=true;reject(e);});
      res.on('end',deliver);
    });req.on('error',reject);req.end(body);
  });}finally{if(agent)agent.destroy();if(ticket)revokeCapture(ticket);}
}
