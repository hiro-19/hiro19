/** PostgreSQL text/jsonb reject NUL and isolated UTF-16 surrogates. Normal
 * Unicode and literal backslash escapes must remain unchanged. */
export function postgresText(value:string):string {
  return value.replace(/[\u0000\uD800-\uDFFF]/gu,'\uFFFD');
}
export function postgresJson(value:unknown):string {
  return JSON.stringify(value).replace(/\\(?:u[0-9a-fA-F]{4}|.)/g,escape=>
    /^\\u(?:0000|d[89a-f][0-9a-f]{2})$/i.test(escape)?'\\ufffd':escape);
}
export interface JsonEncoding {
  format:'json-utf8-base64-v1';
  paths:string[];
  original_json_base64:string;
}
/** The display value is JSONB-safe; the exact JSON is retained separately.
 * Serialize first to honor Date, Buffer and custom toJSON implementations. */
export function prepareDatabaseJson(input:unknown):{value:any;json:string;encoding:JsonEncoding|null}{
  const original=JSON.stringify(input??null)??'null',paths:string[]=[];
  const text=(value:string,pointer:string)=>{
    const safe=value.replace(/[\u0000\uD800-\uDFFF]/gu,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'));
    if(safe!==value)paths.push(postgresText(pointer));
    return safe;
  };
  const visit=(value:any,pointer:string):any=>{
    if(typeof value==='string')return text(value,pointer);
    if(Array.isArray(value))return value.map((v,i)=>visit(v,pointer+'/'+i));
    if(value&&typeof value==='object'){
      const keys=new Set<string>();
      return Object.fromEntries(Object.entries(value).map(([key,v])=>{
        const escaped=text(key,pointer+'/<key>');let safe=escaped;
        for(let n=2;keys.has(safe);n++)safe=escaped+'#'+n;
        keys.add(safe);return [safe,visit(v,pointer+'/'+key.replace(/~/g,'~0').replace(/\//g,'~1'))];
      }));
    }
    return value;
  };
  const value=visit(JSON.parse(original),'');
  return {value,json:JSON.stringify(value),encoding:paths.length?{format:'json-utf8-base64-v1',paths,original_json_base64:Buffer.from(original).toString('base64')}:null};
}
