# 备份与恢复

数据库与运行文件共同构成持久化状态，必须在同一停止窗口内备份。

在项目根目录执行 `sh scripts/backup.sh ./backups`。脚本短暂停止应用，备份 PostgreSQL 与 runtime 卷，最后启动应用。使用多个 Compose 覆盖文件时，通过 COMPOSE_FILE（冒号分隔）指定与实际部署相同的文件；COMPOSE_PROJECT_NAME、环境文件和镜像选择也应一致。

恢复用于新的空实例：准备相同版本源码和镜像，为 `.env` 设置目标数据库密码，并使用独立 Compose 项目名和端口。执行：

```sh
export COMPOSE_PROJECT_NAME=gatyusha-restore
export GATYUSHA_PORT=18888
sh scripts/restore.sh /absolute/path/to/backup
```

脚本拒绝向已有业务表或已有运行文件的目标恢复。恢复后核对登录、任务、模型配置、证据文件及关键页面。生成的运行配置会按目标环境重建；模型、登录签名密钥、会话及其他运行文件保留。外部服务和工具链不包含在备份内，需要重新提供可达地址与工具镜像。

备份文件包含凭据、证据及会话内容，按实例数据管理。正式更新前先备份，数据迁移后的回退使用完整配套备份。
