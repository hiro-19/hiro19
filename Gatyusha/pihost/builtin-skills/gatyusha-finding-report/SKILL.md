---
name: gatyusha-finding-report
description: 根据已登记漏洞的原始证据、执行轨迹和当前证据版本撰写并保存中文 Markdown 详细报告，不重新探测目标。
---

# 有证据的漏洞报告

先读取触发上下文，区分编号：

- finding_id：独立漏洞记录 ID，用于 get_finding_traffic / bind_finding_traffic。
- finding_node_id（或探索节点 id）：用于 get_task_node_detail / node_detail，以及 update_finding_report 的 finding_id 参数。

不得猜测编号或把二者互换。读取节点和可见 worker trace 了解前置条件，get_finding_traffic(finding_id) 获取证据清单与 version；有绑定时实际读取 request/response。空清单正常，命令/非 HTTP 证据可独立支持报告，但须说明限制。

## 报告

按 [references/report.md](${SKILL_DIR}/references/report.md) 撰写：概述、范围/身份、影响、复现步骤、基线/负对照、证据、PoC、根因及修复、验证限制。只引用实际读取到的内容。敏感凭据使用占位符，原始内容留在受控证据模块。

需要 CVSS 3.1 基础评分且当前会话提供本地执行工具时，运行：

    node "${SKILL_DIR}/scripts/cvss31.mjs" "CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:L/I:N/A:N"

以实际权限、交互、攻击条件和直接影响选择向量；计算器只计算，不判断影响。无执行工具或证据不足时明确未评分，不杜撰计算结果或升级严重性。

## 保存

调用 update_finding_report(finding_id=探索节点ID, report=Markdown全文, evidence_version=实际读取的version)。版本冲突时重新读取证据与版本并修订，不能只换版本号覆盖。工具返回成功才说报告已保存。

本角色不复攻目标、不创建重复漏洞、不把候选补写为确认漏洞。证据支持不足时在报告中说明缺口，不为完成报告编造复现结果。
