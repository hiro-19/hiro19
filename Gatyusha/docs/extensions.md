# 可选扩展部署

基础平台不自动下载、导入或启用可选工具和完整数据包。配置、可用性与 Agent 授权分别管理；扩展异常时，任务继续其他可执行方向。

## Skill 安装

```sh
docker compose exec gatyusha npm run extensions -- list
docker compose exec gatyusha npm run extensions -- install whitebox
docker compose exec gatyusha npm run extensions -- install rea
docker compose exec gatyusha npm run extensions -- install protocol
```

安装操作复制缺失文件并为指定角色添加绑定，不覆盖用户编辑。安装 Skill 不会安装服务或工具，也不会绕过审批和资产范围。

## 白盒服务

自行部署兼容 `pihost/src/domains/codeintel/client.ts` 契约的分析服务。在“逆向与代码分析”配置地址、令牌并开启索引；自动审计可分别启用。Gatyusha 仓库不包含该服务实现，也不提供虚构镜像地址。

## REA 与本地组件

外部 REA 可按其实际支持的传输方式配置 MCP。stdio 只执行应用容器内的命令；HTTP/SSE 使用容器可达地址。分析服务需要的目标材料必须通过双方支持的文件传输或共享存储提供。

需要本地工具时，可构建可选镜像：

```sh
docker compose -f compose.yaml -f compose.analysis.yaml build --build-arg ANALYSIS_COMPONENTS=rea,js gatyusha
docker compose -f compose.yaml -f compose.analysis.yaml up -d gatyusha
```

组件可选 `rea,js,native,android,protocol`。`native` 包含 Ghidra/JDK；`android` 包含 JDK、JADX 桥与 Apktool；`protocol` 包含 Python 协议分析依赖。默认扩展镜像构建全部组件，体积与耗时较大。组件版本按脚本锁定，下载支持校验；基础镜像不携带它们。

Frida 动态插桩另行选装：构建参数加入 `frida`（例如 `ANALYSIS_COMPONENTS=rea,frida`）。默认 REA 安装保留 Linux PTY，跳过 Frida 的可选源码构建；Frida 的主机权限、目标进程和环境需自行准备。

网络较慢时可配置 `NPM_REGISTRY`、`PIP_INDEX_URL` 和 `REVERSE_DOWNLOAD_PREFIX` 构建参数。压缩包仍验证固定 SHA-256，npm 仍验证锁文件完整性。

构建后安装相应 Skill。在 MCP 页面手动添加 REA：命令 `node`，参数 `/opt/gatyusha/tools/rea/node_modules/rea-agents/scripts/rea.mjs`、`--mcp`；按 `docs/user-guide/reverse.md` 和实际后端设置环境变量，刷新工具并给 Agent 授权。平台启动不会自动建立或重新启用此连接。

## PoC 数据

在 PoC 页面导入来源包、完整知识库导出包或手动添加条目。来源包使用 `gatyusha-poc-source-v1` 格式（结构见 `pihost/src/domains/pocs/catalog.ts`），支持 nuclei 与 legacy-python 静态内容。原生 Nuclei YAML 不等于来源包，需先整理成对应导入格式。

保留数据来源、许可、内容和版本。该模块提供参考知识，不自动执行 Python 或 Nuclei 模板。库修订后，新任务使用新快照，已有任务保留已固定快照。

## 指纹

优先使用包含匹配引擎的可选镜像：

```sh
docker compose -f compose.yaml -f compose.fingerprints.yaml up -d --build
```

需要同时包含本地分析工具与指纹引擎时，将构建目标指定为 `analysis-fingerprints`；完整规则仍由用户导入。

也可以按 `pihost/fingerprint-engine/go.mod` 所需 Go 版本自行编译 Linux x86_64 产物，通过只读挂载和 `GATYUSHA_FINGERPRINT_ENGINE` 指定路径。

规则在指纹管理页面按 EHole/Goby/Wappalyzer/Fingers/FingerPrintHub/ARL 格式导入，或导入平台导出包。未安装引擎也可以管理规则，识别能力在引擎与规则均可用后启用。

通过“可选扩展”重新检测，结合实际任务确认接入。文件存在、连接成功和实际分析成功是不同检查。
