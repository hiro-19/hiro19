/** Routing hints are derived from current Skill grants, not a replacement for
 * editable Agent prompts. Revocation removes the hint on the next session. */
export const methodologySkills = [
  'gatyusha-task-intake', 'gatyusha-test-plan', 'gatyusha-test-method',
  'gatyusha-finding-report', 'gatyusha-retest', 'gatyusha-src-review',
] as const;

const routing: Record<string, { primary: string; when: string }> = {
  auto: { primary: 'gatyusha-task-intake', when: '用户要求创建、推进安全测试或代码审计任务时' },
  mainagent: { primary: 'gatyusha-task-intake', when: '用户要求创建、调整安全测试任务或交接测试线索时' },
  goals: { primary: 'gatyusha-test-plan', when: '拆解安全测试任务目标和操作约束前' },
  planner: { primary: 'gatyusha-test-plan', when: '规划安全测试的探索意图或判断目标达成前' },
  worker: { primary: 'gatyusha-test-method', when: '执行安全测试意图前' },
  pentest: { primary: 'gatyusha-test-method', when: '执行安全测试或代码审计前' },
  reporter: { primary: 'gatyusha-finding-report', when: '撰写或更新漏洞详细报告前' },
  retester: { primary: 'gatyusha-retest', when: '开始漏洞复测前' },
};

export function methodologyGuidance(agentKey: string, visible: readonly string[]): string {
  const route = routing[agentKey];
  if (!route || !visible.includes(route.primary)) return '';
  const lines = [
    '## Gatyusha 测试方法技能',
    route.when + '，调用 Skill(name="' + route.primary + '") 加载方法；已在本会话成功加载时不重复调用。普通闲聊、页面操作和无关任务不需要加载。',
    'Skill 只指导方法，不扩张任务授权、工具权限或执行预算；暂停、取消、审批、超时及任务归属仍由宿主控制。加载失败时明确报告，不宣称已按该方法完成。',
  ];
  if (visible.includes('gatyusha-src-review'))
    lines.push('仅当任务明确属于 SRC 挖掘或白盒源码审计时，按需加载 Skill(name="gatyusha-src-review")；不在每轮默认加载专项知识。');
  return '\n\n' + lines.join('\n');
}
