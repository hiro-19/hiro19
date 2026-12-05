# 测试配置

Gatyusha 使用自身源码和隔离数据库验证行为，不依赖旧产品的冻结源码。原内部来源对照夹具不随新项目发布。

基础测试使用 `GATYUSHA_CONFIG` 指向测试配置，其中数据库、dataDir 和 pi.agentDir 必须独立于运行实例。

- `npm run typecheck`：后端类型检查。
- `npm test`：当前测试套件；需要对应测试库和工具依赖。
- `npm run test:acceptance`：使用 `GATYUSHA_ACCEPT_ADMIN_DSN` 指定独立 PostgreSQL 实例，逐文件创建和删除临时测试库。不得指向工作实例；测试环境账号需要 CREATE DATABASE 权限。推荐使用根目录 `compose.acceptance.yaml` 的隔离数据库。
- `GATYUSHA_MODELING_TEST_DSN`：业务建模集成测试，库名须以 modeling_test 开头。
- `GATYUSHA_POC_TEST_DSN`：PoC、批量任务和关联场景，库名须以 gatyusha_poc_test 开头。
- `GATYUSHA_FINGERPRINT_TEST_DSN`：指纹集成与编排测试，需要匹配引擎。
- `GATYUSHA_FRESH_TEST_DSN`：全新初始化和未安装扩展测试，不安装指纹引擎。

模型流程的集成测试使用本地模拟供应商及本地目标，不需要真实模型凭据。需额外环境的测试应按其要求配置，不能把跳过测试当成已验证。

分析工具链可通过 Docker 的 `test-analysis` 构建目标验收，并设置 `GATYUSHA_REVERSE_INTEGRATION=1`；基础 `test` 目标不安装 Ghidra/JADX 等重型工具，但包含受控测试所需指纹引擎。无引擎初始化测试会单独指定缺失路径。

`GATYUSHA_ACCEPT_OUTPUT` 指定日志及 results.json 输出目录，`GATYUSHA_ACCEPT_TIMEOUT_MS` 设置每个文件的超时。可在命令末尾传测试文件名（不含 `.test.ts`）只运行指定套件。`GATYUSHA_ACCEPT_RESUME=1` 会保留上次通过的结果并重跑未通过文件；更换代码或依赖后，应明确选择需重验的套件。
