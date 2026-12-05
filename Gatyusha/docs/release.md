# Gatyusha 0.1.0 交付说明

这是独立的 Gatyusha 项目。保留业务建模及核心功能，外部白盒、重型分析工具、PoC 与指纹数据按需接入，不支持旧产品命名空间、账号别名或历史迁移接口。

## 文件

运行 scripts/package-release.py 后，artifacts/releases/ 包含：

- Gatyusha-0.1.0-source.zip：完整发布源码、测试、Docker/Compose、文档、Logo 及第三方许可；内含逐文件 MANIFEST.sha256。
- Gatyusha-0.1.0-linux-amd64.docker.tar：基础应用 gatyusha:0.1.0 和 postgres:16-alpine 的离线镜像。
- SHA256SUMS：上述交付文件的 SHA-256。
- release.json：版本、文件大小、散列及实际镜像 ID。

运行数据、测试凭据、内部材料和完整第三方 PoC/指纹数据不在源码包中。基础镜像已包含 Chromium，不包含重型逆向工具。

## 启动

使用 Docker 的 Linux 容器模式，在解压后的源码根目录执行。先加载离线镜像，再复制配置：

```sh
docker load -i /absolute/path/Gatyusha-0.1.0-linux-amd64.docker.tar
cp .env.example .env
```

编辑 .env，为 POSTGRES_PASSWORD 设置独立密码；GATYUSHA_IMAGE 保持 gatyusha:0.1.0。然后执行：

```sh
docker compose up -d --no-build --pull never
docker compose ps
```

打开 http://127.0.0.1:18887/setup/ 创建管理员。没有预设管理员密码；模型供应商在应用中自行配置。PostgreSQL 未向主机发布端口，应用默认只监听本机。

从源码构建则执行 docker compose up -d --build。可选扩展和网络 namespace 配置见 [扩展安装](extensions.md) 与 README。

## 更新、备份与验收

更新镜像前执行 sh scripts/backup.sh；恢复需使用新的空实例，见 [备份恢复](backup.md)。不要用 down -v 作为日常停止命令。

本次完成 123 个测试文件，537 项通过、0 项失败、2 项真实模型测试跳过。协议脚本另有 51 项自测通过，四份 npm 审计为零告警。完整范围与边界见 [验收记录](validation.md)。

项目原创代码现采用 [AGPL-3.0-only](../LICENSE)，第三方许可继续单独保留。本页的交付与验收数据记录首版交付时的状态，后续变更见 [更新记录](update-2026-11-16.md)。
