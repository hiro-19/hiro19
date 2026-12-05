import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
export function candidates(code,year,quarter){
 if(typeof code!=='string'||!code||code.length>100||!/^[0-9]{4}$/.test(String(year))||![1,2,3,4].includes(Number(quarter)))throw new Error('Provide observed code, four-digit year and quarter 1..4');
 const full=String(year)+'q'+Number(quarter),upper=String(year)+'Q'+Number(quarter);
 const ordered=[code+'-'+full,code+'_'+full,code+full,code+'-'+upper,code+'_'+upper,code+upper];
 return [...new Set(ordered)].map((value,i)=>({rank:i+1,value,candidate_hash:createHash('sha256').update(value,'utf8').digest('hex')}));
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const [code,year,q]=process.argv.slice(2);
 console.log(JSON.stringify(candidates(code,year,q),null,2));
}
