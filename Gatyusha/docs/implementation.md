# Gatyusha 首版改造

## 产品边界

业务建模及原有任务、浏览器、流量、发现、证据、报告、审批、网络、通知与归档功能保留。重型分析工具、外部白盒服务及完整 PoC/指纹数据改为用户选择接入。项目仅面向全新安装，没有旧产品的环境变量、账号别名或浏览器存储迁移。

## 代码入口

- `pihost/src/main.ts`：服务组装、核心初始化与扩展状态探针。
- `pihost/src/domains/extensions/availability.ts`：服务/数据可用性、任务固定快照、工具与 Skill 装配。
- `pihost/src/domains/tools/assembly.ts` / `gate.ts`：按可用性过滤工具，并在实际执行前再次检查；原有授权、范围与审批继续生效。
- `pihost/src/domains/tasks/engine.ts` / `pihost/src/pi/session-host.ts`：保留编排与单会话运行时边界，按实际可用性提供知识指导。
- `pihost/src/domains/pocs/` / `fingerprints/`：取消启动自动导入，支持没有数据或引擎时启动；已有任务保留固定快照。
- `pihost/src/domains/skills/seed-builtin.ts` / `pihost/scripts/extensions.ts`：核心 Skill 初始化与显式选装，保留操作者编辑和授权撤销。
- `web/src/app/(main)/system/extensions/page.tsx`：可选能力状态与原配置入口。
- `Dockerfile` / `compose*.yaml`：核心、指纹与分析镜像，以及 Linux 网络能力覆盖文件。
- `scripts/backup.sh` / `restore.sh`：数据库与运行文件配套备份，向独立空实例恢复。

## 品牌与资源

产品显示名为 Gatyusha，技术命名使用 gatyusha/GATYUSHA。系统提示词、Skill、Cookie、存储、通知、报告和下载文件统一更名。Logo 保留用户原图，SVG 包装提供透明背景和深浅色版本。

Linux 内核对象存在长度限制，网卡前缀使用 gty，防火墙链使用 GATYUSHA_FWD_GUARD。深层工作目录中的 UNIX socket 通过目录 fd 寻址，避免品牌和目录长度导致接口失效。

提示词 Go/WASM 桥已重新编译并记录构建元数据。压缩检查点及制品帧使用 Gatyusha 自有命名；不提供旧产品格式兼容。

完整第三方数据、内部交付档案和旧来源对照测试不随新项目发布。原始材料保存在项目外备份，第三方许可和来源声明继续保留。
