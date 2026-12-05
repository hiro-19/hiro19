# 证据与结论

## 一条可复核测试记录

在 record_fact 的 detail 中记录：

- hypothesis：可否定的安全不变量。
- target / identities：目标与测试主体，仅用标签和非敏感标识。
- baseline / control / changed_variable：合法基线、负对照、唯一改变。
- observed：真实响应、对象归属或命令结果；与预期分开。
- evidence_refs：真实 traffic ID、工具调用/输出引用、工作空间文件路径与 hash。
- outcome：supported / rejected / inconclusive / blocked（方法标签，不改平台枚举）。
- coverage：采集/已测试/未测边界；tries、停止原因和 reopen_when。

summary 一句话，evidence 保留最有证明力片段；不要把全部 token、Cookie、密码和原始敏感正文复制到摘要/报告，完整内容由已有受控证据模块保管。

## 排除假阳性

同请求协议下，随机不存在标识也产生相同差分 → 不支持枚举。仅无效请求返回 400 → 不支持 authz bypass。路径变体只返回首页 HTML → 不支持控制器到达。配置/版本/CVE 命中 → 只形成候选，不支持 report_finding。

## 影响边界

能访问一个测试对象，只报告证实的对象与身份边界，不推断无限读取、远程执行或全租户影响。验证受任务约束、审批和预算限制；无法完成时记录“缺少什么及满足什么条件可重开”，不承诺未经依据的完成时间。

HTTP 使用 traffic_search 定位后 traffic_get 核实；截断的大正文按当前可见工具读取，不伪装成完整取证。引用的流量必须对应本实验。没有捕获时可以保留真实文字/命令证据，明确证据限制，不为补包重新执行有副作用的操作。
