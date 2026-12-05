/** Route public intelligence through the existing Worker Skill grants. */
export function vulnIntelGuidance(agentKey: string, visible: readonly string[]): string {
  if (!['worker', 'pentest'].includes(agentKey) || !visible.includes('gatyusha-vuln-intel')) return '';
  return '\n\n## 漏洞情报技能\n'
    + '执行当前意图时，先使用交接包中的指纹、PoC 候选和已有事实；遇到产品/版本、组件、CVE 或响应特征线索，且本地资料不足以判断验证方法或适用条件时，调用 Skill(name="gatyusha-vuln-intel") 加载情报方法；本会话已加载时直接复用。\n'
    + '按需补充公开资料并回到当前意图验证，用 record_fact 写回来源、适用条件和实际结果，供主 Agent 继续编排。已有充分资料时直接验证；检索失败或额度不足时记录缺口，继续其他可执行检查，不把检索作为任务启动或完成的前置条件。\n';
}
