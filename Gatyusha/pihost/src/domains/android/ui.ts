import {createHash} from 'node:crypto';
import {AndroidError} from './errors.ts';
export interface UiNode {ref:string;text:string;content_desc:string;resource_id:string;class_name:string;package:string;clickable:boolean;enabled:boolean;bounds:[number,number,number,number]|null}
export interface UiSnapshot {snapshot_revision:string;nodes:UiNode[];rotation:number;truncated:boolean}
const decode=(s:string)=>s.replace(/&(#x[0-9a-f]+|#[0-9]+|amp|quot|apos|lt|gt);/gi,(_,v:string)=>{if(v[0]==='#'){const n=parseInt(v.slice(v[1]==='x'?2:1),v[1]==='x'?16:10);return n>0&&n<=0x10ffff?String.fromCodePoint(n):'';}return({amp:'&',quot:'"',apos:"'",lt:'<',gt:'>'} as Record<string,string>)[v]??'';});
const attr=(tag:string,name:string)=>decode(new RegExp('(?:^|\\s)'+name+'="([^"]*)"').exec(tag)?.[1]??'');
export function parseUiXml(xml:string,limit=400):UiSnapshot{
 if(xml.length>2097152||/<!DOCTYPE|<!ENTITY/i.test(xml)||!/<hierarchy\b/.test(xml)||!/<\/hierarchy>/.test(xml))throw new AndroidError('INVALID_ARGUMENT','UI树无效或已截断',422);
 const nodes:UiNode[]=[];let count=0;
 for(const m of xml.matchAll(/<node\b[^>]*>/g)){
  const tag=m[0],bounds=attr(tag,'bounds'),b=/^\[(-?[0-9]+),(-?[0-9]+)\]\[(-?[0-9]+),(-?[0-9]+)\]$/.exec(bounds);
  const clickable=attr(tag,'clickable')==='true',text=attr(tag,'text'),desc=attr(tag,'content-desc'),id=attr(tag,'resource-id');
  if(!clickable&&!text&&!desc&&!id)continue;count++;if(nodes.length>=limit)continue;
  nodes.push({ref:'n'+nodes.length,text,content_desc:desc,resource_id:id,class_name:attr(tag,'class'),package:attr(tag,'package'),clickable,enabled:attr(tag,'enabled')!=='false',bounds:b?[Number(b[1]),Number(b[2]),Number(b[3]),Number(b[4])]:null});
 }
 return{snapshot_revision:createHash('sha256').update(xml).digest('hex'),nodes,rotation:Number(/<hierarchy[^>]*rotation="([0-3])"/.exec(xml)?.[1]??0),truncated:count>nodes.length};
}
export function uiTarget(snapshot:UiSnapshot,ref:string):{x:number;y:number}{
 const node=snapshot.nodes.find(n=>n.ref===ref);if(!node||!node.bounds||!node.enabled||!node.clickable)throw new AndroidError('INVALID_ARGUMENT','目标不存在、不可点击或被禁用',409);
 const [x1,y1,x2,y2]=node.bounds;if(x1<0||y1<0||x2<=x1||y2<=y1||x2>8192||y2>8192)throw new AndroidError('INVALID_ARGUMENT','控件坐标无效',409);
 return{x:Math.floor((x1+x2)/2),y:Math.floor((y1+y2)/2)};
}
