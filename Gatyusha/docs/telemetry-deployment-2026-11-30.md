# Gatyusha 接收服务部署记录 · 2026-11-30

正式接收端部署在 `gatyusha.vackbot.com` 所在的原机器，入口固定为：

```text
POST https://gatyusha.vackbot.com/api/api/user/task-events
```

客户端不通过环境变量改写正式接收地址或接收方。当前登录流程在免责声明中明示回传，通过“同意声明及数据回传”记录确认；成功登录后保存授权，设置页保留关闭入口。该服务只保存结构化文本，不接收文件。

## 运行方式

现有主机采用独立目录安装，未替换系统 Node.js，也未修改原有 MySQL、业务 API 或网站目录。接收环境由以下服务组成：

- Node.js **22.23.5**，使用 [Node.js unofficial-builds 项目的 glibc-217 兼容构建](https://github.com/nodejs/unofficial-builds#supported-platforms)，安装包校验匹配其 SHA-256 清单。
- PostgreSQL **16.16**，由[对应版本的源代码](https://ftp.postgresql.org/pub/source/v16.16/)校验后构建，安装于独立目录。构建关闭了本实例不需要的 ICU、readline 和 zlib；数据库连接仅走本机回环。
- `gatyusha-collector.service` 与 `gatyusha-collector-postgres.service`，由 systemd 管理并启用开机启动、异常重启及内存限制，分别使用专门的非登录系统账号运行。

运行文件位于 `/app/gatyusha/collector/`：

```text
current -> releases/20261130-f83a71b
runtime/node-v22.23.5-linux-x64-glibc-217/
runtime/pgsql-16.16/
state/postgres/
run/
private/collector.env
backups/
```

数据库凭据随机生成，仅保存于服务器上的受限环境文件，不提交到 Git。接收端只监听 `127.0.0.1:18910`，数据库只监听 `127.0.0.1:15432`，数据库账号连接上限为 4。数据库文件不会因接收进程重启而删除。

Nginx 只增加精确匹配的 `task-events` 路由，保留原 `/api/` 代理及既有 `task-create` 业务接口。新路由限制请求体为 64 KiB，并由代理覆盖转发 IP 头；接收端仅信任实际连接的本机代理。新路由关闭访问日志，任务内容不写入接收服务日志。

## 验证结果

通过公网 HTTPS 提交自有合成任务，完成以下检查；未上传现有任务或真实目标材料：

- 开始、结束事件分别返回 `202` 和匹配的事件确认，真实 PostgreSQL 中产生两条记录。
- 重复提交相同事件返回 `200`，不增加记录；相同 UUID 改动内容返回 `409`。
- 任务信息、发现摘要、PoC 文本与指纹文本均按协议入库；URL 凭据、查询参数及测试凭据已过滤。
- 接收端记录真实连接来源，未采用客户端伪造的转发 IP。
- 数据库记录的默认到期时间约为入库后 30 天。数据库与接收服务重启后记录仍在，健康检查恢复正常。
- 将一个合成事件设为过期后，运行中的分钟清理器自动删除该事件，另一条未过期事件保留。验证结束后仅删除此次合成任务的剩余记录，未遗留测试任务数据。
- 网站目录原有 37 个文件的 SHA-256 校验全部一致；官网及 Windows、macOS 中文安装包公网检查为 `200`。原 API 代理配置逐字保留，原业务进程持续运行。
- 新增固定接收方回归用例后，客户端回传套件 **13 项全部通过**；接收端在实际服务器的兼容运行时上 **9 项全部通过**，后端类型检查通过。

此次验证仅说明已测试场景的行为，不代表生产负载验证、人员身份认证、全部敏感内容识别或阻止滥用的效果。

## 运维入口

在接收服务器上检查：

```sh
systemctl status gatyusha-collector gatyusha-collector-postgres
curl --fail http://127.0.0.1:18910/health
journalctl -u gatyusha-collector -n 50 --no-pager
```

数据库维护通过专门系统账号和受限本机套接字进行，避免在命令行暴露密码：

```sh
runuser -u gatyusha-pg -- \
  /app/gatyusha/collector/runtime/pgsql-16.16/bin/psql \
  -h /app/gatyusha/collector/run -p 15432 -d gatyusha_collector
```

接收记录位于 `gatyusha_report_events`，按入库时间保留 30 天，运行中的接收服务每分钟清理过期记录。已接收数据的核实、查询或删除仅由获授权的维护人员通过数据库进行，不开放公网读取接口。

运行时采用固定版本目录，不自动替换版本。升级时安装新目录并验证，再调整对应服务的执行路径；更新接收代码使用新的 `releases/` 目录与 `current` 链接。日常代码更新后可执行 `systemctl restart gatyusha-collector`。维护数据库时按先数据库、后接收服务的顺序检查恢复。

备份目录包含此次修改前的 Nginx 配置和网站校验清单。数据库备份、外部日志与其他副本的保存期限须由运营方单独对齐；本机数据库的过期清理不会删除这些外部副本。

首次部署后的数据库备份位于受限的 `private/initial-20261130.dump`，已检查可读取备份目录。该构建未启用 zlib，手工备份可使用 `pg_dump -Fc -Z0`；后续定时备份与保留策略应由维护方按实际数据量制定。
