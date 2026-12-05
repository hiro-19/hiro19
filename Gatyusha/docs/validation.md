# Gatyusha 0.1.0 验收记录

日期：2026-11-14（Asia/Shanghai）。验收环境：Docker Desktop Linux x86_64，Docker Engine 29.9.2、Node.js 22.23.2、PostgreSQL 16.15。后端使用 Pi 1.5.2，前端使用 Next.js 16.4.6。

## 结论

本次交付范围内的核心平台、Docker 部署、业务建模及默认可选分析工具链已完成验收。123 个 TypeScript 测试文件的最终结果为 **537 项通过、0 项失败、2 项跳过**。两项跳过均为需要真实模型供应商凭据的测试，未计为通过。

逐文件结果、测试源码散列和原始日志散列见 [acceptance-results.json](acceptance-results.json)。修复后对失败项及受影响流程进行了重验；该文件记录最终结果。未将最初失败的运行计作验收通过。

## 范围与证据

| 范围 | 验证内容 | 主要测试文件或检查 |
| --- | --- | --- |
| 全新项目与品牌 | Gatyusha 名称、系统提示词、环境配置、Cookie、通知、下载包、提供的 Logo；无旧产品命名兼容入口 | extensions、auth-username、notification-branding；源码扫描与页面截图 |
| Docker 与初始化 | 空数据库迁移、首次账号、自定义用户名、登录及凭据持久化、健康检查、容器更新 | fresh-install、auth-settings；独立 Compose 项目实测 |
| Agent 执行 | 真实 Pi SDK 会话与工具执行器、模型池与切换、预算、停止/暂停、并发槽、重试、会话恢复和模型原文录制 | vertical-real、approval-native-matrix、llm-*、run-budget-native、task-*、process-recovery |
| 业务建模 | 草稿、提交与完成、版本、入口验证、并行建模、主任务持续执行、超时草稿保留 | modeling 26 项、modeling-parallel 5 项、modeling-validation 1 项 |
| 资产与证据 | 公司与范围、资产关联和去重、发现验证、路径图、报告、流量证据、归档及清理 | assets、finding-*、exploration-*、traffic-*、storage-*、task-archives |
| 审批与取消 | 允许/拒绝、人工审批、超时处理、审批后参数变更、停止时阻断副作用 | approval-*、intercept-*、tool-gate*、vertical-approval |
| 截止收尾 | 到期阻断新请求和命令；受控保存已有事实；最终目标证明；显式停止不被收尾覆盖 | deadline-native、deadline-coordinator、task-report-finalization |
| PoC 与指纹 | 基础部署无内置完整数据、显式导入、规则识别、固定快照、数据源关闭后已有任务的快照边界 | poc-*、fingerprints、fingerprint-orchestration、fresh-install |
| 网络与浏览器 | 实际 Linux 连接器、两跳、范围隔离、DNS 与缓存过期、TCP/UDP/ICMP/IPv6/SYN、断线恢复、真实 Chromium 工作空间 | network-*、browser-workspace；network-full 15 项全部通过 |
| Skill 与扩展 | 缺失能力过滤、执行前复查、显式安装、保留用户编辑、授权、MCP 实际连接与资源回收 | extensions、methodology-*、mcp-*、reverse-analysis |
| ScopeSentry 客户端 | 实际 MCP HTTP 握手与认证、工具发现、分页、公司和资产写入、去重、错误传播及禁用后不再请求 | scopesentry-contract 6 项；受控兼容服务 |
| 外部白盒客户端 | 认证、导入/查询/审计契约、取消、配置密钥不回显、实际 MITM 下载 | reverse-analysis；受控兼容服务 |
| REA/Ghidra/JS | 实际编译 ELF、Ghidra 反编译算术函数、JS 源码还原与格式化、Linux PTY、Skill 解锁和资源回收；跳板内实际运行 | reverse-runtime、reverse-analysis、network-full；无分析分支跳过 |
| Android | 编译本地 JAR，经 JADX MCP 加载、列类和反编译；Apktool 构建并解码本地 APK | android-runtime 3 项通过 |
| 协议工具 | 实际安装 dpkt/construct，协议脚本自测；隔离工作空间内执行 | Python 自测 51 项通过；network-full |
| 备份恢复 | 停止应用后一致性备份，恢复到另一套空数据库与运行卷；原账号登录和运行文件校验 | scripts/backup.sh、restore.sh 实际执行；恢复后应用健康且版本正确 |
| 前端 | Next.js 静态构建、初始化深浅色/手机尺寸、Logo、扩展页与业务建模入口；无浏览器脚本错误 | release-ui 页面检查与截图 |

后端类型检查、前端生产构建、网络组件 Go 测试、Linux/Windows 连接器构建均通过。通知模板的 Linux/Windows Go 执行器已从当前 Gatyusha 模块重新构建，并更新散列。

## 依赖检查

四份 npm 审计均为零告警，记录在 [dependency-audits](dependency-audits/)：后端、前端、REA 默认安装配置（不含另选的 Frida）、JavaScript 工具包。此结论针对对应锁文件的 npm 公告检查，不代表操作系统包、所有外部服务或完整产品安全审计结论。

Pi 升级后的 transcript 上下文、工具/提示词统计、轮次完成钩子、取消和收尾已完成适配与回归。完整测试没有直接改写 SDK 私有循环状态。

## 已明确的验证边界

- 模型驱动集成测试使用本地确定性供应商，真实工具、副作用、数据库及恢复流程实际执行；未提供真实模型 API 凭据。glm-e2e 和 real-model-recording 共两项跳过，未声称验证真实模型的效果、费用或性能。
- ScopeSentry 与白盒服务的客户端契约已通过受控服务验证；仓库不包含这些独立服务，未验证用户实际部署的服务版本及凭据。
- 分析扩展的默认组件 rea/js/native/android/protocol 已安装和实测。Frida 作为单独选装项保留，未对真实进程做动态插桩验收。
- Windows 连接器和模板执行器完成交叉构建；没有在真实 Windows 中转机完成连接器端到端验收。交付服务器镜像的验证平台为 Linux x86_64。
- 项目级开源许可证按维护者要求暂不选择。本次未发布到远程仓库或镜像仓库。

## 交付与复验

[交付说明](release.md) 包含源码包、离线镜像、校验和及启动方法。基础隔离测试使用根目录 compose.acceptance.yaml；完整分析测试使用 Docker 的 test-analysis 目标，详见 [测试说明](../pihost/docs/reference-tests.md)。

原始日志、截图和测试备份位于本地 artifacts/validation/；其中测试配置与备份可能含凭据，已从源码包和 Docker 构建上下文排除。公开结果文件仅保留计数、测试名称及散列。
