export function transientDatabaseError(error:unknown):boolean{
 const e=error as {code?:string;message?:string;cause?:unknown};
 if(['55P03','40001','40P01','53300','57P01','57P02','57P03'].includes(e?.code??'')||(e?.code??'').startsWith('08'))return true;
 return /timeout exceeded when trying to connect|Connection terminated|connection timeout|connection refused|ECONNRESET|ECONNREFUSED|canceling statement due to (lock|statement) timeout/i.test(String(e?.message??error))||!!(e?.cause&&transientDatabaseError(e.cause));
}
export async function databaseWait(signal:AbortSignal,ms:number){if(signal.aborted)return;await new Promise<void>(resolve=>{const done=()=>{clearTimeout(timer);signal.removeEventListener('abort',done);resolve();},timer=setTimeout(done,ms);signal.addEventListener('abort',done,{once:true});});}
/** Control operations only: never wraps a network request or tool execution. */
export async function recoverControl<T>(operation:()=>Promise<T>,signal:AbortSignal,state:(waiting:boolean,error?:unknown)=>Promise<void>|void=()=>{},delay=500):Promise<T>{
 let failed=false,backoff=delay;
 while(!signal.aborted){
  try{const value=await operation();if(failed)await state(false);return value;}
  catch(error){if(!transientDatabaseError(error))throw error;if(!failed){failed=true;await state(true,error);}await databaseWait(signal,backoff);backoff=Math.min(10000,backoff*2);}
 }
 throw new Error('database recovery cancelled');
}

/** Restart only host control loops after a successful DB probe, never an intent/tool effect. */
export async function recoverLoop(operation:()=>Promise<void>,probe:()=>Promise<unknown>,signal:AbortSignal,state:(waiting:boolean,error?:unknown)=>Promise<void>|void){
 let delay=500;
 while(!signal.aborted){
  try{await operation();return;}
  catch(error){
   if(!transientDatabaseError(error))throw error;
   await state(true,error);await databaseWait(signal,delay);
   await recoverControl(probe,signal,()=>{},delay);
   if(signal.aborted)return;
   await state(false);delay=Math.min(10000,delay*2);
  }
 }
}
