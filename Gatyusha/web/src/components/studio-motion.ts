import * as React from "react";
import type {StudioActor, TaskStudio} from "@/lib/types";

export type Point = {x:number; y:number};
type Bounds = readonly [left:number, top:number, right:number, bottom:number];
type Desk = {seat:Point; exit:Point; aisle:number; rear:boolean; keyboardY:number; monitor:Bounds; chairBack:Bounds};
const desk = (x:number, y:number, exitY:number, aisle:number, keyboardY:number, monitor:Bounds, chairBack:Bounds, rear=false):Desk =>
 ({seat:{x,y},exit:{x,y:exitY},aisle,rear,keyboardY,monitor,chairBack});

// Furniture bounds are in room-floor-v4 pixels. Seat and aisle positions are percentages.
export const desks = [
 desk(28.8,57.8,61.6,36.5,495,[411,425,506,481],[416,501,498,573]),
 desk(73.4,57.8,61.6,65.5,495,[1113,425,1209,481],[1125,501,1210,573]),
 desk(18.1,57.8,61.6,36.5,495,[239,426,334,482],[249,501,330,574]),
 desk(83.85,57.8,61.6,65.5,495,[1280,424,1376,480],[1290,501,1373,573]),
 desk(14.51,94.0,97.3,36.5,857,[176,809,286,863],[186,862,277,936]),
 desk(27.22,94.0,97.3,36.5,857,[375,809,488,863],[389,862,477,935]),
 desk(29.05,39.45,42.62,36.5,327,[418,257,505,312],[425,333,498,393],true),
 desk(73.2,39.45,42.62,65.5,326,[1115,256,1200,312],[1127,332,1199,393],true),
 desk(18.43,39.45,42.62,36.5,327,[249,257,336,313],[253,333,330,393],true),
 desk(83.52,39.45,42.62,65.5,326,[1278,256,1364,312],[1288,332,1362,393],true),
 desk(14.37,78.03,81.22,36.5,696,[172,616,280,680],[187,704,273,775],true),
 desk(27.25,78.03,81.22,36.5,696,[380,616,488,680],[390,703,476,773],true),
];
export const teaSeats:Point[]=[{x:82.3,y:85.1},{x:88.0,y:86.0},{x:93.5,y:87.0}];
const aisleHubY=48.5;
export type Place =
 | {kind:"desk"; slot:number}
 | {kind:"tea"; slot:number}
 | {kind:"board"; slot:number}
 | {kind:"table"; slot:number};
export const placeKey=(p:Place)=>p.kind+":"+p.slot;

export function point(p:Place):Point {
 switch(p.kind){
  case "desk":return desks[p.slot].seat;
  case "tea":return teaSeats[p.slot];
  case "board":return [{x:39,y:38},{x:46,y:42},{x:52,y:43},{x:58,y:42}][p.slot];
  case "table":return [{x:47.4,y:65.6},{x:54.7,y:65.6}][p.slot];
 }
}

function approach(p:Place):Point[] {
 const end=point(p);
 switch(p.kind){
  case "desk": {
   const d=desks[p.slot];
   return [{x:d.aisle,y:aisleHubY},{x:d.aisle,y:d.exit.y},d.exit,end];
  }
  case "tea":return [{x:65.5,y:aisleHubY},{x:65.5,y:91},{x:end.x,y:91},end];
  case "board":return [{x:52,y:aisleHubY},{x:52,y:46},{x:end.x,y:46},end];
  case "table":return [{x:52,y:aisleHubY},{x:end.x,y:aisleHubY},end];
 }
}
export function walkingRoute(from:Place,to:Place):Point[] {
 const out=approach(from).reverse(), inward=approach(to);
 const last=out[out.length-1], next=inward[0];
 if(last.x===next.x&&last.y===next.y)inward.shift();
 return [...out,...inward].filter((p,i,a)=>i===0||p.x!==a[i-1].x||p.y!==a[i-1].y);
}

type CueItem={id:string;target:string;intent:string;summary:string;fact?:string};
type Cue={kind:"board"|"table";source:string;items:CueItem[]};
export type Stage=Cue&{phase:"approach"|"present"|"return"};
const approachMs=2400, presentMs=3150, returnMs=2400;

export function useStudioStage(
 scope:string,
 data:TaskStudio|null,
 visible:StudioActor[],
 canPlay:boolean,
):Stage|null{
 const [playing,setPlaying]=React.useState<{scope:string;stage:Stage}|null>(null);
 const playback=React.useRef<{scope:string;initialized:boolean;seen:Set<string>;queue:Cue[];timer:ReturnType<typeof setTimeout>|null}>(
  {scope:"",initialized:false,seen:new Set(),queue:[],timer:null}
 );
 React.useEffect(()=>{
  const session={scope,initialized:false,seen:new Set<string>(),queue:[] as Cue[],timer:null as ReturnType<typeof setTimeout>|null};
  playback.current=session;
  setPlaying(null);
  return ()=>{if(session.timer!==null)clearTimeout(session.timer);};
 },[scope,canPlay]);

 React.useEffect(()=>{
  if(!data||!canPlay)return;
  const session=playback.current;
  if(session.scope!==scope)return;
  const ids=new Set(visible.filter(a=>!["paused","stopped","blocked","done"].includes(a.state)).map(a=>a.id));
  const now=Date.parse(data.observed_at);
  const recent=(at:string|undefined)=>!!at&&now-Date.parse(at)<30000;
  let briefing:Cue|undefined;
  for(const claim of data.briefings??[]){
   const key="board:"+claim.id;
   if(session.seen.has(key))continue;
   session.seen.add(key);
   if(!session.initialized||!recent(claim.claimed_at)||!ids.has(claim.source_actor)||!ids.has(claim.target_actor))continue;
   if(!briefing)briefing={kind:"board",source:claim.source_actor,items:[]};
   if(briefing.items.length<3&&!briefing.items.some(i=>i.target===claim.target_actor))
    briefing.items.push({id:claim.id,target:claim.target_actor,intent:claim.intent_id,summary:claim.summary});
  }
  if(briefing?.items.length)session.queue.push(briefing);
  for(const link of data.handoffs){
   if(!link.source_actor||!link.target_actor||link.source_actor===link.target_actor)continue;
   const key="table:"+link.id;
   if(session.seen.has(key))continue;
   session.seen.add(key);
   if(!session.initialized||!recent(link.at)||!ids.has(link.source_actor)||!ids.has(link.target_actor))continue;
   session.queue.push({kind:"table",source:link.source_actor,items:[{id:link.id,target:link.target_actor,intent:link.target_intent,summary:link.summary,fact:link.fact_id}]});
  }
  session.initialized=true;
  if(session.queue.length>3)session.queue.length=3;
  if(session.seen.size>120)session.seen=new Set([...session.seen].slice(-90));
  const play=()=>{
   const next=session.queue.shift();
   if(!next){session.timer=null;setPlaying(null);return;}
   setPlaying({scope,stage:{...next,phase:"approach"}});
   session.timer=setTimeout(()=>{
    setPlaying({scope,stage:{...next,phase:"present"}});
    session.timer=setTimeout(()=>{
     setPlaying({scope,stage:{...next,phase:"return"}});
     session.timer=setTimeout(play,returnMs);
    },presentMs);
   },approachMs);
  };
  if(session.timer===null&&session.queue.length)play();
 },[scope,data,visible,canPlay]);

 return canPlay&&playing?.scope===scope?playing.stage:null;
}

export function useTeaSeats(scope:string,data:TaskStudio|null,visible:StudioActor[],allowsRest:boolean){
 const [assignments,setAssignments]=React.useState<{scope:string;slots:Record<string,number>}>({scope:"",slots:{}});
 const eligible=visible.filter(actor=>{
  if(!allowsRest||actor.state!=="idle"||actor.live||!actor.last_activity_at||!data)return false;
  return Date.parse(data.observed_at)-Date.parse(actor.last_activity_at)>=45000;
 }).map(a=>a.id);
 const key=eligible.join("|");
 React.useEffect(()=>{
  setAssignments(previous=>{
   const slots:Record<string,number>={};
   const used=new Set<number>();
   if(previous.scope===scope)for(const id of eligible){
    const slot=previous.slots[id];
    if(slot!==undefined){slots[id]=slot;used.add(slot);}
   }
   for(const id of eligible){
    if(slots[id]!==undefined)continue;
    const slot=teaSeats.findIndex((_,i)=>!used.has(i));
    if(slot<0)break;
    slots[id]=slot;used.add(slot);
   }
   return {scope,slots};
  });
 // Eligibility changes only with actual room, actor or idle changes.
 // eslint-disable-next-line react-hooks/exhaustive-deps
 },[scope,key]);
 return assignments.scope===scope&&allowsRest?assignments.slots:{};
}

export function useReducedStudioMotion(){
 const [reduce,setReduce]=React.useState(false);
 React.useEffect(()=>{
  const media=window.matchMedia("(prefers-reduced-motion: reduce)");
  const update=()=>setReduce(media.matches);
  update();media.addEventListener("change",update);
  return ()=>media.removeEventListener("change",update);
 },[]);
 return reduce;
}
