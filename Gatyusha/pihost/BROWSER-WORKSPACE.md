# 任务浏览器工作区

入口：任务详情 → 任务浏览器。无需等待 Worker 打开；任务已创建、排队或暂停时，用户也可在登记的 Web 目标内打开页面。

## 使用

- 按需创建环境，可自由命名。环境之间隔离浏览器状态；环境内标签页共用 Cookie/localStorage，sessionStorage 遵循浏览器的标签页语义。
- 地址栏、前进/后退、刷新、点击、键盘、滚动、粘贴和中文输入均由服务端 Chromium 执行。目标 HTML 不会注入 Gatyusha 页面。
- 接管/交还控制当前标签页；登录或切换身份时选择“登录 / 切换身份”，该环境的 Agent 操作等待用户交接。
- “交给 Agent”保存当前页面线索与说明，通知当前编排，不创建新任务、不自动恢复暂停任务、不自动启动排队任务。

## Worker 接入

task_browser(action=list) 读取环境/标签页目录；environment_id / tab_id 选择已有环境；new_tab 创建共享状态的标签页；new_environment 创建隔离环境。

waiting_for_user 应继续其他独立检查，等待交接，不循环重试。

http_request(browser_environment=<id>) 在当前任务中使用指定环境的 Cookie 和浏览器已观察到的 Authorization。不猜测 localStorage 中的 Token；页面内存、sessionStorage、动态签名仍可通过对应页面执行。HTTP 合法 Set-Cookie 同步回环境；浏览器认证已经变化时丢弃旧请求的状态回写。

工具参数无需原始 Cookie，结果包含环境标识与认证修订摘要。浏览器流量保留任务/环境标识，并沿用任务 MITM、资产规则与网络通道。

## 生命周期与边界

- Worker 完成后释放页面控制权，保留环境；单个 Worker 取消不销毁其他环境。
- 暂停中断正在执行操作的 Agent 页面，将空闲页面交给人工，保留环境认证；人工浏览走独立的浏览器网络准入，普通 Worker 发包仍被暂停控制阻止。
- 任务停止、完成、删除、服务关闭或空闲 15 分钟后回收环境。不跨任务共享，不保证服务重启后保留登录态。
- 全局最多 3 个环境，每个环境最多 8 个标签页，超限返回明确提示。
- 沿用运行时限制：阻止 WebSocket、Service Worker，不接受下载；SSO 域名需登记为任务目标。此实现不声称支持所有桌面浏览器功能。

## 验证

    npm run typecheck
    GATYUSHA_CONFIG=<test-config> node --import tsx --test tests/browser-workspace.test.ts tests/task-web-targets.test.ts
    GATYUSHA_CONFIG=<test-config> GATYUSHA_NETWORK_INTEGRATION=1 node --import tsx --test tests/network-mode.test.ts

加 GATYUSHA_BROWSER_LIVE=1 可使用开发机已配置模型执行两个已登录环境的真实 Worker/HTTP/事实回写验收。所有这些测试使用独立数据库 schema。

网络集成测试包含真实 FRP、网络命名空间、登录流量、暂停后人工浏览以及无直连回退。

浏览器运行机器需要中文字体。开发机 openEuler 已通过 dnf install -y wqy-microhei-fonts 安装，并用 fc-list :lang=zh 核对。其他发行版应安装其发行源的中文字体包。
