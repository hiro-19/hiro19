# 调度可靠性验证记录（2026-12-05）

本文记录发布前的本地验证，相关源码随 v0.3.0 发布。下文“未推送、未发布”等描述指验证结束时的状态；本次源码发布不包含现有运行环境升级或部署。

发布准备另通过更新器 6 项单元测试及 Linux 隔离环境中的 4 项更新接口与维护回归。Windows 无法启动 Unix socket 夹具，未将该次失败计为通过；同一测试文件在只读源码、禁止外部网络的 Linux 容器中复验通过。前后端类型检查、前端生产静态构建、八语言校验、版本一致性、Compose 默认镜像解析及差异检查通过。发布检查日志保存在本地 `outputs/release-0.3.0-update-tests-linux.log` 和 `outputs/release-0.3.0-web-build.log`。

## 本轮约束放宽及闭环复审

在前轮改造基础上完成默认执行策略清理、问题闭环与逐目标最终复审。本轮选择 31 份互不重复的测试文件，共 127 项通过；不与下方前轮 93 项叠加计算，也不是全仓库测试通过声明。

| 本轮检查 | 结果 | 日志 |
|---|---|---|
| 完成、问题、续作、证据、覆盖及恢复（12 文件） | 52/52 | `outputs/scheduler-policy-core.log` |
| 显式执行策略、门禁与技能兼容（5 文件） | 22/22 | `outputs/scheduler-policy-tools.log` |
| 真实 Pi 会话与本地模型夹具集成（8 文件） | 30/30 | `outputs/scheduler-policy-integration.log` |
| 角色提示、真实旧模板和工具升级（3 文件） | 17/17 | `outputs/scheduler-policy-prompts-upgrade.log` |
| Linux 原生审批、Go 正则兼容和后台 Bash（3 文件） | 6/6 | `outputs/scheduler-policy-linux.log` |
| TypeScript / `git diff --check` | exit 0 | 本地检查 |

关键新增验证包括：

- 全部目标 met 后仍须新一轮逐目标复审，原始请求引用、关联的有效观测证据及未解决项逐项校验；纯证据关系变更也会使复审失效。
- pending 与 dispatched 均阻止结案；接手工作结束不解决问题，Worker 只能回答当前工作接手或产生的问题。
- `complete` 拒绝剩余 next_step、blockers、过期 attempt 证据与未解决问题；两连接实验证明最终验收会等待并发问题登记提交，之后拒绝误完成。
- 具体验证缺口、方法或上下文变化可安排 recheck，保留活跃方向去重和相同复核幂等。
- 新安装停用未编辑内置规则；无显式策略不启动裁判；保存含操作样例的文本可执行，人工规则继续生效。
- 真实 `0047` SQL 默认模板及已知协作后缀升级为新契约，保留历史版本；人工正文即使包含相同措辞、被旧系统追加后缀或使用 system 作者标记，也不会误覆盖。
- 工具重置采用更新后的完成契约；人工工具描述和已编辑绑定保留。

早期 `scheduler-policy-native.log` / `scheduler-policy-prompts.log` 记录过缺少 recheck 枚举说明的提示词契约失败；修正后由上表最终日志覆盖验证。Windows 缺少可用 `/bin/bash`，对应审批和后台工具测试在隔离 Linux 镜像中通过；Go 正则对照也已实际执行。

本轮未使用真实模型或外部目标，未重跑原始对照实验；未推送、未发布、未部署。已有运行实例与任务数据未升级。测试库、容器、临时配置及专用验证镜像在验证后清理。

## 前轮基线记录

本地选定的 22 份测试文件合计 93 个不同测试用例通过，后端 TypeScript 检查及 `git diff --check` 通过。该结果不是整个仓库全部测试的通过声明。

| 检查 | 结果 |
|---|---|
| 集中状态、原生会话、来源及兼容回归 | 86 项通过；图谱文件另行修正夹具并复跑 |
| 图谱与提示词兼容复跑 | 18/18 通过，其中 12 项提示词检查与集中回归重复 |
| 最终交接、同观察不同问题、原始请求及续作复跑 | 4/4 通过，与前述用例重复计数，验证最终修改 |
| Linux 后台 Bash 排空及预算结果回归 | 1/1 通过 |
| `node node_modules/typescript/bin/tsc --noEmit` | exit 0 |
| `git diff --check` | exit 0 |

不同用例计数为 `86 + 18 - 12 + 1 = 93`。初次集中执行发现图谱测试夹具重复局部变量，修正后该文件的 6 项用例全部通过。本机 Windows 的 WSL 未安装可用 `/bin/bash`；对应旧 Bash 回归在隔离 Linux 容器中使用当前源码执行通过，未把本机失败计为通过。

## 核心行为

- 正常会话结束和预算 settlement 成功不会代替 Worker 显式验收；缺失结果、partial、blocked 和旧 attempt 均不能误落 done，完成提交后证据失效也会拒绝验收。
- 真实 Pi 会话走通“部分完成 → Planner 续作同一意图 → 沿用检查点 → 显式完成 → 目标达成”，不创建重复方向。
- 目标全部 met 仍有不可领取队列时，Planner 继续监督；排队工作先明确停止，再逐项复审，之后才允许 done。
- 条件不足先等待版本绑定的显式复审，再暂停并保存草稿；暂停提交后立即恢复的窗口不会丢失协调器。
- 新事实、消息、能力、断言、冲突、执行证据和原始输入变化均可使旧结案挑战失效；未完成工作的放弃决定不能跨新的执行轮次复用。
- pending 问题不能被旧 done ID、普通总结或通用结案确认清除；真实后继取得接手关系及问题正文。同一观察的新问题不会被事实去重吞掉。
- 持续任务同样拒绝未解决问题，未完成意图需明确处置后才能覆盖收尾。
- 普通清单、推断、历史任务、后台受理、台账工具、失败或跨任务回执不能充当本轮实测覆盖；长结果外置仍保留可见回执且不破坏正文去重。
- 验证快照经过完整归档恢复后保留；缺少 live 回执或旧包没有新增文件时兼容恢复。
- Auto 改写目标及无可信输入的 Agent 来源不能冒充用户原话；人工消息 summary 回退、系统策略及旧约束继续有效。

## 环境与复现

使用独立 PostgreSQL 16 测试容器，各集成测试建立唯一 schema 并在结束时清理；模型调用为本地 Anthropic 兼容 HTTP 夹具，执行循环使用真实 Pi SDK。Linux Bash 回归使用现有 Node 22 镜像及只读挂载的当前源码，未挂载已有运行数据。

测试入口为 `pihost/tests/` 中的 completion、scheduler、follow-up、evidence、artifact-receipt 相关新增用例，以及适配后的 exploration、planner、efficiency、adaptive、experience、run-budget、worker-integrity 等回归。复跑时须通过 `GATYUSHA_CONFIG` 指定独立测试数据库；新集成用例拒绝未标识为 test 的数据库。

本地日志保存在 `outputs/scheduler-validation-final.log`、`outputs/scheduler-final-compatibility.log`、`outputs/scheduler-final-handoff.log` 和 `outputs/scheduler-linux-final.log`。临时测试数据库容器与配置在验证后清理。

## 范围

本次没有使用真实模型或外部测试目标，未重跑原始 ARTEX 对照实验，因此不把夹具通过等同为真实任务零遗漏。未发布 Release、未推送 GitHub、未执行部署，包版本仍保留已发布的 0.2.3；后续发布时再按仓库发布规则统一确定版本和镜像引用。

接口与迁移说明见 [调度契约说明](scheduler-reliability.md)。
