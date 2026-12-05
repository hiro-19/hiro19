# Gatyusha API 与 Agent 宿主

本目录负责 HTTP API、业务建模、任务编排、会话执行、工具门控、持久事件、审计、浏览器、流量及静态前端托管。

主要部署入口是根目录 [Docker Compose](../README.md)。单独开发需要 Node.js >=22.19.0、PostgreSQL、OpenSSL 和浏览器。

```sh
npm ci
npm run typecheck
GATYUSHA_CONFIG=/absolute/path/config.dev.json npm run dev
```

配置示例（配置文件和凭据不提交 Git）：

```json
{
  "listen": {"host":"127.0.0.1","port":18887},
  "database": {"dsn":"postgres://gatyusha:YOUR_PASSWORD@127.0.0.1:5432/gatyusha"},
  "dataDir":"/absolute/path/data",
  "pi": {"agentDir":"/absolute/path/agent","modelsPath":"/absolute/path/agent/models.json","provider":"","modelId":""}
}
```

首次创建 `models.json`，内容为 `{"providers":{}}`。模型配置通过页面管理。`GATYUSHA_WEB_DIST` 指定静态目录；`GATYUSHA_TOOLS_DIR` 指定本地扩展工具根目录。

- `src/api/`：路由、鉴权、SSE 和静态页面。
- `src/domains/`：业务模块；`tasks/engine.ts` 负责任务调度和取消。
- `src/pi/session-host.ts`：Pi 会话适配、模型配置、工具与事件接入。
- `src/domains/extensions/`：扩展可用性与工具装配边界。
- `migrations/`：全新数据库初始化及后续有序迁移。
- `builtin-skills/`：基础方法和 Web 工作流；可选 Skill 在根目录 `extensions/skills/`。

测试必须显式设置独立配置：

```sh
GATYUSHA_CONFIG=/absolute/path/config.test.json npm test
```

数据、模型文件、会话、工作文件、证据和流量应配套备份。暂停/停止任务与停止人机对话的语义沿用现有产品流程。
