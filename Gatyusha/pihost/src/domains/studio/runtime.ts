/** Read-only observers of real hosted sessions. Never schedules or owns execution. */
export interface StudioLiveActor {
 taskId:number; worker:string; kind:string; businessId:string; sessionId:string;
 nodeId?:number; conversationId?:number; streaming:boolean; tool?:string; startedAt:string;
}
const sessions=new Map<symbol,()=>StudioLiveActor>();
export function observeStudioSession(read:()=>StudioLiveActor):()=>void {
 const key=Symbol();sessions.set(key,read);return()=>{sessions.delete(key);};
}
export function studioLiveActors(taskIds:readonly number[]):StudioLiveActor[]{
 const allowed=new Set(taskIds),result:StudioLiveActor[]=[];
 for(const read of sessions.values()){try{const value=read();if(allowed.has(value.taskId))result.push(value);}catch{/* disposed observer cannot break task reads */}}
 return result;
}
