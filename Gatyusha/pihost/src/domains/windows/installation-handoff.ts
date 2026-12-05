import path from 'node:path';

function executable(value:unknown){const text=String(value??'').trim();return text.startsWith('"')?/^"([^"]+)"/.exec(text)?.[1]??'':text.replace(/,\s*-?\d+$/,'');}
function normalized(value:string){return path.win32.normalize(value.trim().replace(/^"|"$/g,'')).toLowerCase();}
/** Select only an unambiguous registry candidate associated with the requested entry.
 * The connector must still verify the installer source, signatures and exact executable. */
export function launchInstallationCandidate(candidates:any[],entry?:string){
 const matches=candidates.filter(c=>{
  const icon=executable(c.display_icon);if(!entry)return !!icon&&path.win32.isAbsolute(icon);
  const requested=normalized(entry);if(icon&&normalized(icon)===requested)return true;
  const location=String(c.location??'').trim().replace(/^"|"$/g,'');if(!path.win32.isAbsolute(location))return false;
  const relative=path.win32.relative(normalized(location),requested);
  return !!relative&&!relative.startsWith('..\\')&&relative!=='..'&&!path.win32.isAbsolute(relative)&&requested.endsWith('.exe');
 });
 return matches.length===1?{key:String(matches[0].key),entry:entry??executable(matches[0].display_icon)}:undefined;
}
