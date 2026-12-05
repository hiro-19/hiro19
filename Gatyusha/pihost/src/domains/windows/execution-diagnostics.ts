function decode(value:string){
 return value.replace(/&(?:lt|gt|amp|quot|apos|#\d+|#x[\da-f]+);/gi,entity=>{
  const simple:Record<string,string>={'&lt;':'<','&gt;':'>','&amp;':'&','&quot;':'"','&apos;':"'"};
  if(simple[entity])return simple[entity];
  const n=entity.startsWith('&#x')?parseInt(entity.slice(3,-1),16):Number(entity.slice(2,-1));
  return n>0&&n<=0x10ffff&&!(n>=0xd800&&n<=0xdfff)?String.fromCodePoint(n):entity;
 }).replace(/_x([\da-f]{4})_/gi,(_,hex)=>String.fromCharCode(parseInt(hex,16)));
}
/** Decode bounded diagnostic text only. The signed/raw node receipt is untouched. */
export function executionDiagnostics(result:Record<string,any>){
 const raw=typeof result.stderr==='string'?result.stderr:'',clixml=raw.includes('#< CLIXML')||/<S\s+S="Error">/.test(raw);
 const entries=[...raw.matchAll(/<S\s+S="Error">([\s\S]*?)<\/S>/g)].map(m=>decode(m[1]!));
 const stderrText=(clixml&&entries.length?entries.join(''):raw).replace(/[\u0000\uD800-\uDFFF]/gu,char=>'\\u'+char.charCodeAt(0).toString(16).padStart(4,'0'));
 const hasErrors=entries.length>0||/FullyQualifiedErrorId\s*:|\b(?:Method invocation failed|ParserError|InvalidOperation|CommandNotFoundException)\b/i.test(stderrText);
 return {process_succeeded:typeof result.exit_code==='number'?result.exit_code===0:null,has_error_records:hasErrors,stderr_format:clixml?'clixml':'text',stderr_text:stderrText,
  diagnostic_status:result.reason==='UNKNOWN_OUTCOME'?'unknown':result.ok!==true?'failed':hasErrors?'partial':'process_completed',checks_succeeded:null,
  ...(hasErrors?{warning:'PowerShell包含错误记录；退出码为0仅代表进程结束，不能据此宣称所有子检查通过。请按stdout和错误逐项判断。'}:{})};
}
