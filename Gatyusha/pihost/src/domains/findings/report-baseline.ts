export function evidenceText(value:unknown):string{
 if(typeof value==='string')return value;
 if(value&&typeof value==='object'&&'poc' in value&&typeof value.poc==='string')return value.poc;
 return value==null?'':JSON.stringify(value,null,2);
}
export function evidenceBlock(value:unknown):string{
 const text=evidenceText(value).trim();if(!text)return '尚未提供复现证据，需进一步核验。';
 const fence='`'.repeat(Math.max(3,...[...text.matchAll(/`+/g)].map(m=>m[0].length+1)));
 return fence+'\n'+text+'\n'+fence;
}
/** A durable evidence-only baseline. Reporter may replace it with analysis. */
export function baselineFindingReport(f:{name?:string;vulnclass?:string;severity?:string;summary?:string;evidence?:unknown;node_id?:string|number}):string{
 return `# ${f.name||f.vulnclass||'已登记发现'}\n\n> 基于已登记证据整理。影响范围、根因及修复方案未补充的部分仍需核验。\n\n## 漏洞概述\n\n${f.summary?.trim()||'尚未提供详细描述。'}\n\n- 严重等级（登记值）：${f.severity||'info'}\n- 类别：${f.vulnclass||'未分类'}${f.node_id?'\n- 发现路径节点：#'+f.node_id:''}\n\n## 复现步骤与证据\n\n${evidenceBlock(f.evidence)}\n\n## 影响与根因\n\n以以上实际记录为依据；未验证的影响范围及根因不作推断。\n\n## 修复与复测\n\n待结合实际根因补充修复措施，修复后按已记录步骤复测。\n`;
}
