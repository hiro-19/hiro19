import {test} from 'node:test';import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm,chmod}from'node:fs/promises';
import {reverseInstallation,reverseDependencyMounts}from'../src/domains/reverse/installation.ts';
test('configured REA and legacy native tools are discovered without the packaged directory',()=>{
 const script='/custom/node_modules/rea-agents/scripts/rea.mjs',files=new Set([script,'/opt/ghidra/support/analyzeHeadless','/opt/java21/bin/java']);
 const found=reverseInstallation([{name:'rea',args:[script,'--mcp']}],p=>files.has(p));
 assert.equal(found.script,script);assert.equal(found.ghidra,'/opt/ghidra/support/analyzeHeadless');assert.equal(found.java,'/opt/java21/bin/java');assert.equal(found.protocolScript,undefined);
});
test('configured tool paths take precedence and absent files never imply support',()=>{
 const files=new Set(['/configured/g/support/analyzeHeadless','/configured/j/bin/java','/opt/ghidra/support/analyzeHeadless']);
 const found=reverseInstallation([{name:'rea',env:{GHIDRA_INSTALL_DIR:'/configured/g',JAVA_HOME:'/configured/j'}}],p=>files.has(p));
 assert.equal(found.ghidra,'/configured/g/support/analyzeHeadless');assert.equal(found.java,'/configured/j/bin/java');
 assert.equal(reverseInstallation([],()=>false).script,undefined);assert.equal(reverseInstallation([],()=>false).ghidra,undefined);
});
test('REA namespace includes its dependency tree, without broadening other MCP servers',async()=>{
 const root=await mkdtemp('/tmp/rea-dependencies-');try{
  const modules=root+'/node_modules';await mkdir(modules+'/rea-agents/scripts',{recursive:true});await writeFile(modules+'/rea-agents/scripts/rea.mjs','');
  const s={name:'rea',args:[modules+'/rea-agents/scripts/rea.mjs','--mcp']};assert.deepEqual(reverseDependencyMounts(s),[modules]);
  assert.deepEqual(reverseDependencyMounts({...s,name:'other'}),[]);await chmod(modules,0o777);assert.deepEqual(reverseDependencyMounts(s),[]);
 }finally{await rm(root,{recursive:true,force:true});}
});
