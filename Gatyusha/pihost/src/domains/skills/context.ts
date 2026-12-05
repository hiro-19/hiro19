import path from 'node:path';
import {lstat,readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import type {SkillMetadata} from './service.ts';

/** Only explicitly declared files within the already granted Skill are loaded. */
export async function skillContext(skill:{dir:string;instructions:string;metadata:SkillMetadata},args=''){
  const declared=skill.metadata.context_files??[];
  if(!Array.isArray(declared)||declared.length>4||declared.some(f=>typeof f!=='string'))throw new Error('Invalid Skill context_files');
  const sources:{path:string;sha256:string}[]=[];
  let content=skill.instructions;
  for(const rel of declared as string[]){
    const parts=rel.split('/');
    if(parts.some(p=>!p||p==='.'||p==='..')||rel.includes('\\')||path.isAbsolute(rel))throw new Error('Invalid Skill context path');
    for(let i=0;i<=parts.length;i++){
      const st=await lstat(path.join(skill.dir,...parts.slice(0,i)));
      if(st.isSymbolicLink()||(i===parts.length?!st.isFile():!st.isDirectory()))throw new Error('Unsafe Skill context path');
    }
    const bytes=await readFile(path.join(skill.dir,rel));
    if(bytes.length>16384)throw new Error('Skill context file too large');
    sources.push({path:rel,sha256:createHash('sha256').update(bytes).digest('hex')});
    content+='\n\n## Loaded reference: '+rel+'\n\n'+bytes.toString('utf8');
  }
  if(Buffer.byteLength(content)>32768)throw new Error('Skill context exceeds budget');
  content=content.replaceAll('$'+'{SKILL_DIR}',skill.dir);
  if(args.trim())content+='\n\n## Additional context from the caller\n\n'+args;
  return {content,sources};
}
