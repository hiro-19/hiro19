# 多步骤流程与状态分析

用于导出、文档处理、审批、成员协作、凭据恢复、配额及结算等跨步骤业务。单一端点的授权或参数结论不能代表整条流程。

## 从流量建立最小关系

从一条正常完整流程记录：主体及其独立身份证据、对象归属、操作前后状态、父对象与派生对象、一次性凭据的签发和消费。对每次处理保留输入来源、转换方式和最终使用位置。先找到正常路径，后续优先检验这条路径真正涉及的边界，不凭端点名生成全部检查。

凭据与对象关系重点核对：签发主体、消费主体、租户、用途、关联对象、版本、一次性及撤销传播。切换租户、撤销成员、取消父对象后，分别用已存在会话、重新建立的会话和已派生资源验证。被撤销对象的原所有者正常访问，不等于另一主体在撤销后仍能访问。

输入经存储、队列、模板、跳转、转换器或多次解码后使用时，记录每一阶段验证的表示与实际消费的表示。用正常输入定位最终产物，再改变一个阶段相关变量；错误提示和解析成功不是效果。查询、文件、URL、模板继续按各自专项核验，不从处理链长度推断严重性。

## 以服务端状态检验约束

由业务协议或正常流程建立预期，而不是自行假设：累计入账/退款不超过已确认来源；拆分和合并守恒；一个确认凭据只用于其绑定对象；占用、释放和消费遵循生命周期；报价版本对应当前对象；共享额度对所有消费入口共同生效。金额使用最小货币单位或 Decimal，说明舍入发生的阶段。

读前后持久记录、账本和另一授权测试主体的复读结果。需要并发时先验证串行行为，再用当前任务允许的小并发比较不同入口，最后核对实际完成次数、最终余额与资源状态。HTTP 200、回显字段、请求数量和异常延迟均不能替代最终效果。

## 离线辅助工具

`scripts/workflow_tools.py` 只处理输入文件，不联网、不加载凭据、不调度任务、不登记漏洞。调用前将原始工具结果保存在当前任务产物中，引用真实 traffic/node/artifact 编号。输出是导航或待执行计划；身份、授权、证据有效性和当前任务状态仍由 Gatyusha 核对。

```bash
python3 "${SKILL_DIR}/scripts/workflow_tools.py" correlate --input observations.jsonl --output links.json
python3 "${SKILL_DIR}/scripts/workflow_tools.py" matrix --input matrix.json --output plan.json
python3 "${SKILL_DIR}/scripts/workflow_tools.py" compare --baseline before.json --experiment after.json --control absent.json --ignore /server_time
python3 "${SKILL_DIR}/scripts/workflow_tools.py" check --input constraints.json --output checks.json
python3 "${SKILL_DIR}/scripts/workflow_tools.py" candidates --input candidates.json --output guesses.json
```

### observations.jsonl

每行一个观察：`evidence_ref`、`subject_ref`、`identity_evidence`、`method`、`url`、`status`、`request`、`response`。request/response 为实际解析数据，不填推测值。工具关联 ID、引用和凭据指纹；指纹只说明出现同一值，不证明归属。完整 Cookie、Authorization 和密码不得复制到这些文件。

### matrix.json

包含 `subjects`（id、identity_evidence）、`objects`（id、value、owner、ownership_evidence），以及 `request_evidence`、`request`、`object_pointer`。request 是正常请求的 method/url/body 或 query 对象，object_pointer 是其中已存在字段的 JSON Pointer，例如 `/body/resource_id`。不存在对象须显式设置 `exists:false` 与 `absence_evidence`。可用 `regenerate` 列出执行时需要重算的签名、CSRF 和 nonce。

工具先列正常基线、再列不存在对象对照与跨主体计划。会话由宿主按 subject_ref 绑定；当前工具不支持的字段不能硬塞进参数。携带签名或凭据的请求先替换为宿主引用，重放时用真实可见工具生成有效请求。执行计划仍受任务范围、审批和预算约束，写入实验需由对象所有者复读。

### constraints.json

`checks` 数组中的每项包含 name、kind、values、evidence_refs，可注明 unit。kind 支持 `sum_lte`（另有 limit）、`equal`、`unique`、`nondecreasing`、`bound`（另有 minimum/maximum）。值来自真实状态快照；明确累计窗口、对象边界和币种后再算。结果 holds:false 仅说明所给值不满足所给约束，不能自动证明漏洞或生成 finding。

### candidates.json

`parts` 为 2 至 8 组观察到的命名变体（每组至多 40 个短字符串），`joins` 为相邻组之间的短分隔符，可省略。工具只做笛卡尔展开并按输入顺序输出，上限 500 个，不内置任何词表；所有素材必须来自目标自身可见文本。把最可能的变体放前面的组。输出是待验证假设：按目标的真实节流节奏、经宿主可见的授权工具验证，成功后仍需以该身份实际访问受保护资源收口。

## 交接

将已确认的关系、实际效果及负例用 record_fact 写回，并关联当前 intent；候选保留缺口。跨步骤交接使用对象 ID、证据引用和下一步，不复制完整响应或凭据。沿用宿主 checkpoint 与探索图，不建立另一套独立任务状态库。
