# 跳板网络模式

配置 → 系统设置 → 网络访问模式。选择常规模式或跳板代理模式；默认设置仅用于新任务。单任务和批量任务均可选择通道，创建后固定通道、版本和上级链。已有任务不会随默认配置改换出口。

## 通道和多级接入

新增通道时填写名称、接入地址和可访问的域名/IP/CIDR，每行一项。

- 直接接入 Gatyusha：接入地址填写现场机器可访问的 Gatyusha 服务端地址。
- 经上级通道接入：先在上级通道设置“下级接入监听”，再选择该上级；接入地址填写深层机器能访问的上级机器地址。端口取自上级监听。
- 下级接入监听：可选，填写现场本机 IP:端口；只需叶子跳板访问目标时留空。
- 完整网络：启用 TCP、UDP、ICMP 和原始报文工具，需要管理员权限。关闭时仍支持 HTTP/HTTPS 和遵循代理的客户端。

例如 Gatyusha ← 现场 A ← 深层 B：A 直接接入 Gatyusha，监听 192.168.10.5:18888；B 选择 A，接入地址填写 192.168.10.5。两台机器分别运行各自下载的连接包。B 的目标请求由 B 发出，A 负责中继 B 的连接。支持最多 8 级、8 条启用通道；通道支持编辑。名称和目标测试地址立即生效；修改连接地址、范围、上级关系或完整网络等参数会生成新配置版本，需重新下载并重启受影响通道及下级的连接器。修改上级监听会同步下级端口；下级接入地址与旧监听一致时跟随更新，自定义 DNS/NAT 地址保留。未结束任务使用的通道链禁止修改连接参数，历史任务保留原版本快照，不自动换出口。停用任意上级会阻断整个下级链。

任务列表显示跳板标识，详情显示通道状态和多级路径。在线表示代理握手成功；“三层网络待就绪”表示完整网络服务未就绪。“检测连接”点击即检查整条通道及完整网络状态，不需要填写 IP，也不会访问目标服务。“目标访问”为可选的额外检查，自动带出保存的测试地址或同通道任务中的目标；点击后发送一次无重定向 GET，避免填写有副作用的接口。

## 安装

服务端 Linux 运行 pihost/scripts/install-network-runtime.sh；或用 GATYUSHA_FRP_DIR 指向已部署目录。Linux 连接包使用 CGO_ENABLED=0 构建，避免依赖构建机的 glibc 版本。旧内核可用于只承载上级中继的通道；完整网络出口仍须满足 SO_NETNS_COOKIE 等内核要求。frp 固定 0.72.0，连接器依赖由 network-runtime/go.mod、go.sum 固定。Windows Wintun 0.14.1 下载自官方站点并验证 SHA-256，连接包附带其发行许可。

服务端命令隔离需要 root、unshare、mount、ip、setpriv、python3 和 /dev/net/tun。现场 Linux 完整网络连接器需要 root、ip、iptables、ip6tables、TUN 及内核 SO_NETNS_COOKIE 支持；现场 Windows 需要管理员权限、WinNAT 和同目录的官方 wintun.dll。Windows 已有其他 WinNAT 时不覆盖其配置，须由管理员整合。Linux 提供 IPv4/IPv6 NAT；Windows WinNAT 默认提供 IPv4，IPv6 不会静默改用直连。

下载连接包后进入解压目录：

Linux：
chmod 600 connector.json frpc.toml
chmod +x gatyusha-connector frpc
sudo ./gatyusha-connector -config connector.json

Windows 管理员终端：
.\gatyusha-connector.exe -config connector.json

连接器启动失败或 frpc 意外退出时返回非零退出码；主动停止会回收子进程并正常退出。新下载的连接包在服务端尚未就绪或链路暂时中断时保持重试，服务恢复后重新连接，不自动重放测试请求。旧包需重新下载才能获得新的启动与重试配置。服务端会恢复意外退出的转发子进程；主动停用通道、关闭服务不会触发自动拉起。

连接器负责启动 frpc、承载三层报文及可选下级中继；不要只运行 frpc，否则完整网络和下级中继不会就绪。关闭连接器会关闭其会话、TUN 和本次创建的规则；转发设置按连接器引用计数恢复。连接包含机密配置，不得公开分享。TUN 内部 IPv4 地址池为 198.18.0.0/15，客户网络应避免与该传输地址池重叠。

Gatyusha 接入复用原应用端口的 HTTP CONNECT，无额外公开 SOCKS/控制端口。Gatyusha 前置反向代理必须允许 CONNECT，或让现场直接访问 Gatyusha 接入端口。中继只接受带凭据的 CONNECT，并固定连接已配置的上级接入点，不提供网页或任意目的地转发。每级有独立接入凭据；frp 内层强制 TLS，验证包内 CA 和固定服务端身份。

## 任务执行

- http_request、浏览器、建模、指纹采集及 JS adapter 使用任务 HTTP/MITM 路由，保留任务、检查和请求关联。关闭采集仍经跳板。
- Bash、PTY、自定义 Python/命令、本地 stdio MCP 进入独立 mount/network/PID 命名空间。完整网络提供 TUN、现场 DNS 和默认路由；不要求扫描器遵循 HTTP 代理。原始 SYN、TCP 连接、UDP、ICMP 由现场内核真实发出，不把 SYN 扫描改写成 TCP connect。
- 子命令仅保留所在命名空间的 NET_RAW，不能管理路由、切回宿主网络或访问宿主服务 socket；可写文件限当前工作目录。未安装的 MCP 程序应提前安装，并配置绝对路径入口及依赖；隔离中不会借用宿主 npm 缓存。
- HTTP/SSE MCP 的接入通信经任务代理，远端 MCP 应部署在允许范围内。远端 MCP 工具的内部行为由其服务端实现；Gatyusha 的本地命名空间不约束远端服务器自身的执行环境。
- JS 逆向使用 adapter 模式：适配器在隔离进程执行，通过任务 MITM 发密文，返回明文，分别记录 wire/plaintext；拒绝 legacy 自发包模式绕过关联。
- 原始 TCP/UDP/ICMP 通过三层通道，不转换成 HTTP 采集记录；扫描结果、工具审计和本地证据仍保留。模型、搜索和平台通信维持独立出口。

服务端和现场连接器双向校验源/目的地址；域名在现场解析，已批准会话的地址在该会话存续期间固定，避免 DNS 缓存到期打断已有连接。任务停止、暂停、父任务结束或通道停用会拒绝新访问并关闭现有连接。离线不回退直连，不自动重放有副作用的请求，原任务时限继续计时；仍允许保存本地证据和报告。

## 验证

使用隔离测试数据库：
GATYUSHA_NETWORK_INTEGRATION=1 node --import tsx --test tests/network-full.test.ts

测试创建独立站点和目标网络命名空间，深层站点只能经过上级中继接入 Gatyusha；目标无默认返回路由，以真实验证现场转发和 NAT。覆盖双跳、同址任务隔离、现场 DNS、TCP/UDP、IPv4/IPv6 ICMP、Nmap connect/SYN、范围拦截的可达负对照、本地及 HTTP MCP、AES/HMAC adapter 和密文/明文采集、凭据拒绝、上级停用、进行中任务停止和远端资源回收。

tests/network-mode.test.ts 验证原代理模式、浏览器登录、采集开关、建模继承等。Windows 连接器交叉编译、驱动发行包校验和脚本静态检查不等同于 Windows 现场验收。已在 176 → 138 → 177 → 125 的 Linux / IPv4 链路完成两级跨机验收；不据此宣称 Windows 实机、跨机 IPv6 或客户实际网络已验收。

连接器生命周期回归：GATYUSHA_NETWORK_RECOVERY=1 node --import tsx --test tests/network-recovery.test.ts。使用隔离测试数据库，覆盖服务晚启动、frps 故障恢复、停用/恢复、关闭后不复活；network-runtime 的 go test 覆盖退出码、子进程回收和启动失败清理。
