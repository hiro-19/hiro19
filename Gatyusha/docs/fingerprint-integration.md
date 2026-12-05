# 指纹适配

Gatyusha 保留规则管理、数据导入导出、匹配引擎调用、任务级材料与快照、识别证据及规划联动。

基础版不携带完整规则库或匹配引擎，不在启动时自动导入数据。安装与配置见 [可选扩展](extensions.md)。无引擎时仍可管理规则，已安装引擎和有效规则同时存在才执行识别。

代码入口：`pihost/src/domains/fingerprints/`、`pihost/fingerprint-engine/`、`pihost/src/api/fingerprints.ts`。

规则修订与任务快照分开保存；实际识别结果是产品线索，不能直接作为漏洞证据。
