---
name: gatyusha-web-reverse
description: 在当前 Worker 中分析 Web 加密与签名，生成宿主管理的加解密适配器，复用真实接口测试链路。
---

# Web 逆向与加解密适配

逆向属于当前 Worker，不创建额外任务或 Subagent。遵守任务范围和剩余执行预算。

1. 先查 `reverse_proxies`，同任务同接口有运行中的适配器就复用。
2. 缺登录态或普通权限失败先解决身份条件，不要误判为加密。
3. 分析 JS 和真实报文，定位算法、密钥来源、IV、签名字段。REA 等外部工具只有在当前工具列表中可用时才使用，不假设已安装。
4. 在本意图目录写 `adapter.mjs`，按 [adapter.md](adapter.md) 导出变换函数。不要自行监听端口或发送网络请求。
5. 调 `start_reverse_proxy`，传 `script_path`、目标 `url`、`method`、`usage`；默认 `mode=adapter`。端口、网络发送、MITM 路由和进程由宿主管理。
6. 用 `http_request` 的 `proxy` 发明文基线及对照请求。宿主先加密签名，再经过 MITM 发送；响应沿原路返回并解密。HTTP、HTTPS 都适用。
7. 监听成功仅代表进程启动。核对真实响应和加密签名对照后才写 `[REVERSE_READY]` 事实；不能验证时写缺口，失效则写 `[REVERSE_UNUSABLE]`。算法可用不等于漏洞成立。

流量采集开启时，明文视图与真实线上报文用同一 `request_id` 关联。`capture_id` 是供业务分析使用的视图，`wire_capture_id` 是真实 HTTP 报文。不得向日志或总结复制真实凭据、密钥。

修改参数前用 `traffic_candidates` 查看接口和已有检查，再 `claim_http_check`；未领取成功时复用结果。领取后每次 `http_request` 携带 `check_id`，最后 `complete_http_check` 保存结论及证据摘要。不要直接变异线上密文，应修改明文后重新加密签名。

代理在任务暂停、停止、超时、删除时回收。脚本保留，恢复任务后重新启动。单个代理可用 `stop_reverse_proxy` 停止。旧式自发包脚本只能显式选 `mode=legacy`，且在开启采集时会拒绝，避免静默绕过 MITM。
