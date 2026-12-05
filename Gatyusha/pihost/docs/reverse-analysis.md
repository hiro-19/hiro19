# 逆向与代码分析

本模块保留本地分析工具与独立代码服务的接入。基础镜像不携带完整逆向工具链，也不会启动或自动注册 REA。

- 使用 compose.analysis.yaml 构建可选镜像，可通过 ANALYSIS_COMPONENTS 选择 rea、js、native、android、protocol。
- 通过 npm run extensions 显式安装对应 Skill，再在 MCP 页面配置、检测并授权服务。
- 本地目录通过 GATYUSHA_TOOLS_DIR 指定；CLI 与能力检测使用同一路径。
- 原生、Android、协议后端独立检测；远程 REA 不要求应用容器同时安装本地引擎。
- 外部白盒服务通过地址、令牌、索引和审计开关配置，服务实现不在此仓库中。

完整命令、路径与数据接入说明见根目录 docs/extensions.md。文件存在、连接成功和实际分析完成分别验证，静态线索仍需测试证据确认。
