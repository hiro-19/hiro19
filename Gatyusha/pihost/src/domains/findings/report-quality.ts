export type ReportAssessment={prerequisites:string;reproduction:string;evidence:string;verified_impact:string;limitations:string;root_cause:string;remediation:string;retest:string};
export const assessmentFields=['prerequisites','reproduction','evidence','verified_impact','limitations','root_cause','remediation','retest'] as const;
export function checkFindingReport(report:string,assessment:Partial<ReportAssessment>,sources:string[],known:Set<string>,gaps:string[]){
 const issues:string[]=[];
 for(const field of assessmentFields)if(typeof assessment[field]!=='string'||!assessment[field]!.trim())issues.push('缺少质量说明：'+field);
 const sections:{title:string;body:string}[]=[];let current:{title:string;body:string}|undefined,inFence=false;
 for(const line of report.split('\n')){
  if(line.trim().startsWith(String.fromCharCode(96).repeat(3))||line.trim().startsWith('~~~'))inFence=!inFence;
  const heading=!inFence?/^#{1,4}\s+(.+)/.exec(line):null;
  if(heading){current={title:heading[1]!,body:''};sections.push(current);}else if(current)current.body+=line+'\n';
 }
 for(const [name,pattern]of [
  ['复现条件',/身份|前置|条件|权限/],['复现步骤',/复现|步骤/],['证据',/证据|请求|响应|输出/],
  ['影响边界',/影响|危害/],['根因分析',/根因|原因/],['修复建议',/修复|整改/],['复测方法',/复测|验收/],
 ] as const)if(!sections.some(s=>pattern.test(s.title)&&s.body.trim()))issues.push('报告缺少有正文的'+name+'章节');
 const observed=sections.filter(s=>/概述|已验证影响|影响与危害/.test(s.title)).flatMap(s=>s.body.split(/[。；;\n]/)).filter(line=>!/(未验证|未测试|未实际|尚未|不将|不能|无法|不应)/.test(line)).join('\n');
 if(/无限(?:放大|获利|退款|充值|增长)|无上限(?:退款|充值|获利|金额)/.test(observed))issues.push('已验证影响使用无限或无上限表述，请改为实际观察的对象、金额和次数，将推断与未知边界分开');
 if(/(?:循环|重复).{0,12}(?:未|尚未).{0,12}(?:验证|执行|测试)/.test(report)&&/(?:可重复|可循环|循环放大)/.test(observed))issues.push('正文同时写循环未验证和可重复放大，请删除相互矛盾的已证实结论');
 if(/跨(?:用户|账号|租户).{0,18}(?:未|没有).{0,8}(?:测试|验证)/.test(report)&&/任意(?:账号|账户|用户|租户)|所有(?:用户|租户)/.test(observed))issues.push('未验证跨主体，却将影响写为任意主体；请收紧到实际测试身份');
 if(/基于已登记证据整理。影响范围|待结合实际根因补充修复措施/.test(report))issues.push('仍包含基础模板占位说明');
 if(/(?:-b|--cookie|Authorization:)\s*['"]?(?:\.\.\.|…)(?:['"\s]|$)/i.test(report))issues.push('复现认证参数使用省略号，应说明可替换凭据及获取方式');
 if(!sources.length||sources.some(s=>!known.has(s)))issues.push('必须引用本次实际读取的证据编号');
 if(!report.trim())issues.push('报告内容为空');
 return {passed:issues.length===0,issues,status:issues.length?'invalid':gaps.length?'needs_evidence':'completed'};
}
