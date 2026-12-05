import {existsSync,realpathSync,statSync} from 'node:fs';
import path from 'node:path';

type Server={name?:string;args?:string[];env?:Record<string,string>};
/** Probe the configured installation before the packaged and legacy locations. */
export function reverseInstallation(servers:Server[],present:(file:string)=>boolean=existsSync){
 const root=process.env.GATYUSHA_TOOLS_DIR??'/opt/gatyusha/tools',rea=servers.filter(s=>s.name==='rea');
 const pick=(files:(string|undefined)[])=>files.find((p):p is string=>!!p&&path.isAbsolute(p)&&present(p));
 const env=(name:string)=>rea.map(s=>s.env?.[name]).filter((p):p is string=>!!p);
 const script=pick([...rea.flatMap(s=>(s.args??[]).filter(p=>path.basename(p)==='rea.mjs')),root+'/rea/node_modules/rea-agents/scripts/rea.mjs','/root/.local/share/gatyusha-rea/node_modules/rea-agents/scripts/rea.mjs']);
 const ghidra=pick([...env('GHIDRA_INSTALL_DIR').map(p=>path.join(p,'support/analyzeHeadless')),root+'/ghidra/support/analyzeHeadless','/opt/ghidra/support/analyzeHeadless']);
 const java=pick([...env('JAVA_HOME').map(p=>path.join(p,'bin/java')),root+'/jdk/bin/java','/opt/java21/bin/java']);
 const protocolPython=pick([...env('REA_PROTO_PYTHON'),root+'/proto-py/bin/python','/opt/gatyusha-tools/proto-py/bin/python']);
 const protocolScript=pick([...env('REA_PROTO_RE_SCRIPT'),root+'/proto-re/proto_re.py','/opt/gatyusha-tools/proto-re/proto_re.py']);
 const jadx=pick([...env('REA_JADX_MCP_JAR'),root+'/extras/jadx-headless-mcp-0.7.1-all.jar','/opt/gatyusha-tools/rea-extras/jadx-headless-mcp-0.7.1-all.jar']);
 const apktool=pick([root+'/extras/apktool_3.0.3.jar','/opt/gatyusha-tools/rea-extras/apktool_3.0.3.jar']);
 return {script,ghidra,java,protocolPython,protocolScript,jadx,apktool};
}

/** A configured REA script needs its package and dependency tree inside the task namespace. */
export function reverseDependencyMounts(server:Server):string[]{
 if(server.name!=='rea')return [];
 const mounts=new Set<string>();
 for(const arg of server.args??[]){
  if(!path.isAbsolute(arg)||path.basename(arg)!=='rea.mjs')continue;
  const marker=arg.indexOf('/node_modules/');
  if(marker<0)continue;
  const modules=arg.slice(0,marker)+'/node_modules';
  try{const target=realpathSync(modules),s=statSync(target);if(s.isDirectory()&&s.uid===0&&(s.mode&0o022)===0)mounts.add(target);}catch{}
 }
 return [...mounts];
}
