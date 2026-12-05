import type {LedgerRow} from './ledger.ts';
/** Merge only adjacent deltas from the same stream/block; final messages and tools are barriers. */
export function mergeDelta(previous:LedgerRow|undefined,next:LedgerRow):boolean{
 if(!previous||previous.event_type!=='message_update'||next.event_type!=='message_update'||previous.business_kind!==next.business_kind||previous.business_id!==next.business_id)return false;
 const a=previous.payload as any,b=next.payload as any,x=a?.assistantMessageEvent,y=b?.assistantMessageEvent;
 if(!x||!y||!['text_delta','thinking_delta','toolcall_delta'].includes(x.type)||x.type!==y.type||x.contentIndex!==y.contentIndex||typeof x.delta!=='string'||typeof y.delta!=='string'||a._activity||b._activity)return false;
 if(Buffer.byteLength(x.delta)+Buffer.byteLength(y.delta)>16384)return false;
 previous.payload={...b,coalesced_events:Number(a.coalesced_events??1)+Number(b.coalesced_events??1),assistantMessageEvent:{...y,delta:x.delta+y.delta}};
 return true;
}
