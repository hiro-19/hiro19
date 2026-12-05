# 安卓运行节点与电脑连接器

需要 Node.js 22+。连接手机的电脑还需安装 Android SDK Platform Tools，并确保 `adb devices -l` 能看到已授权设备。下载的 ZIP 解压后，在本目录运行下面命令。

## 接入自己的手机

1. 手机开启开发者选项和 USB 调试，连接电脑并确认手机上的调试授权。
2. 平台进入「系统管理 → 设备管理 → 安卓设备管理 → 接入手机」，生成绑定码。
3. 运行（平台地址使用浏览器能访问的地址）：

```bash
node connector.mjs enroll --url http://你的平台地址:18887 --code 页面显示的绑定码
node connector.mjs doctor
node connector.mjs run
```

若 adb 不在 PATH：在 enroll、doctor、run 后加 `--adb /绝对路径/adb`。enroll 会保存指定路径。绑定码仅供首次兑换；兑换后绑定保留，run 无需再次输入绑定码。

4. 页面选择对应电脑，确认导入手机，再点击「设为使用设备」。导入和改选是两步。
5. 点击「开始 APK 测试」，上传单 APK、填写目标。上传完成后才启动 Worker。

电脑连接器可管理多台手机，但每次测试严格使用设备管理选定的那一台；不使用 `adb` 的默认设备、第一台 USB 手机或备用设备。无线 ADB 由电脑先完成 Android 官方配对，连接器只发现已连接并授权的序号，不保存无线配对口令。

## 接入平台虚拟节点

虚拟节点有两种执行器：ReDroid 容器需要 Linux、Docker、Binder 和 ADB，无需 KVM；Android SDK/AVD 需要 Linux、可读写的 `/dev/kvm` 和预装系统镜像。节点镜像由本地管理员配置，模型不能传入 Docker 参数。手机模式不需要 KVM。

在平台「安卓运行环境」生成**平台节点**绑定码；普通手机连接器绑定码不能注册虚拟镜像。

```bash
node connector.mjs enroll --url http://你的平台地址:18887 --code 平台节点绑定码 --adb /opt/android-sdk/platform-tools/adb
node connector.mjs validate-profile --key api34 --name API34测试镜像 --sdk-root /opt/android-sdk --avd-dir /home/operator/.android/avd/test.avd --adb /opt/android-sdk/platform-tools/adb
node connector.mjs run
```

上述 SDK/AVD 路径会检查 KVM、计算镜像摘要、启动独立验证实例、读取真实 SDK/ABI/启动标识、停止验证实例，然后保存验证记录。验证失败不会注册可用镜像。run 将验证清单上报；回设备页可从档案创建虚拟设备。

每个逻辑设备有独立的 AVD 配置、数据目录、端口、进程记录。创建和销毁都有持久作业，收到启动/停止证明才推进状态。镜像变化后需要重新验证。关闭电脑或模拟器导致离线时不切换到其他设备。

没有 KVM 的 Linux 主机可使用 ReDroid：

```bash
node connector.mjs validate-profile --key redroid12 --name Android12 --redroid-image redroid/redroid:12.0.0-latest --adb /path/to/adb
node connector.mjs run
```

可选参数 `--frida-server /absolute/path/to/frida-server` 会校验文件摘要并在本节点拥有的专用容器启动服务。主机 Python 使用 `run --frida-python /path/to/python`。普通手机连接器不会执行这套容器 root/服务初始化。

容器同样必须真实启动和销毁验证实例。运行时固定镜像 ID，容器标签/镜像/节点归属不一致时拒绝操作。每台设备单独数据目录和回环 ADB 端口；清理会话保留设备，移除设备才销毁容器。容器重启用独立启动代次拒绝旧动作，并恢复已配置的容器 Frida 服务。详见 `../host/README.md`。

APK 安装按设备实测 ABI 列表匹配，支持经过镜像实现的 ARM 翻译；仍需以实际安装和启动结果判断兼容性。

## Frida（可选）

电脑 Python 环境安装与手机 frida-server 相匹配的 Frida Python 包；设备端服务由设备所有者预先配置。连接器不会自行 root 手机、替换 APK 或安装/启动不明守护进程。

```bash
node connector.mjs run --frida-python /path/to/python-with-frida
```

Worker 的 `android_frida` 支持 probe、load、events、unload。probe 使用绑定的确切设备 ID；脚本仅附着本会话已安装、启动的目标包 PID。load 返回脚本 ID 与 SHA-256；events 保存有界 JSON 产物。Java 桥是否可用取决于所用 Frida 版本和脚本构建，服务可达不代表所有 Hook 都成功。

交还/接管控制权前会卸载旧附着脚本；会话清理时卸载并 detach。辅助进程异常退出的动作可成为 unknown_outcome，请查询原 operation，不能盲目重新加载。

## 文件、恢复和清理

默认配置：Linux/macOS `$XDG_CONFIG_HOME/gatyusha-android/connection.json` 或 `~/.config/gatyusha-android/connection.json`；Windows 使用 Node.js homedir。可用 `--state /绝对路径/connection.json` 指定位置，后续所有命令保持一致。

配置和账本按 0600 原子写入；状态文件包含节点凭据，不要上传、截图或分发。`status` 不显示令牌。节点地址改变时重新 enroll，避免把令牌发送到其他站点。

`run` 遇到短暂断网或平台暂不可达会退避重连，保留同一运行实例和 `.ledger.json`；丢失回执时查询原操作，不重放已产生副作用的动作。凭据被撤销或连接代次失效时停止连接，不能通过重连抢回旧控制权。终端关闭、电脑休眠或租约到期会停止续约与设备执行；重新联网不自动恢复已暂停的任务。重启继续使用同一配置与账本，不能删除账本绕过未知操作。

本会话新安装的目标包在结束时停止并卸载；先校验设备身份、目标 APK 摘要，避免删除被用户替换的应用。手机上已存在同包名应用时拒绝自动覆盖，建议用专用测试手机或先自行处理已有测试安装。一个会话只管理一个目标包。

离线、清理失败、进程身份改变或应用被用户替换时，平台保留隔离状态。恢复原电脑/手机与原账本后，在任务安卓面板重试清理。不要通过删除数据库租约强行释放设备；无法证明资源归属时需检查现场。

## 当前明确限制

- 任务中的画面通过固定版本 scrcpy 3.3.3 实时传输 H.264，最高 720×1280 / 30 fps（实际帧率取决于画面变化、设备编码及浏览器性能）。浏览器软件解码兼容局域网 HTTP，可全屏查看；实时通道失败时可刷新证据截图。
- 实时人工操作支持点击、拖动、长按、滚轮、键盘以及中文粘贴；账号输入框不保留输入历史。Worker 原有自动文本动作仍仅支持可打印 ASCII。
- “协助登录”和“人工接管”均暂停整个任务及其独占建模子任务，保留设备、应用和数据。关闭浏览器只结束投屏，不自动恢复任务；用户点击完成按钮后才交还 Worker。只有明确选择协助登录时才向 Planner 注入“用户已协助登录成功”。
- 投屏使用平台认证的 WebSocket 转发，ADB 和模拟器端口不会暴露给浏览器。节点仍需连到平台的 /api/android/live/node；反向代理部署需支持 WebSocket Upgrade。
- 使用设备自身网络，任务跳板网络尚未接入。`android_capture` 可按需为 root 设备安装会话专用 CA、设置临时代理，仅采集任务声明域名的 HTTP/HTTPS；不绕过应用证书绑定，不支持的流量明确报错。stop/release 会核对并恢复代理、删除本会话 CA 和转发。`android_cdp` 仅枚举和执行当前目标 WebView；调试设备条件不能作为普通应用可达证据。未采集的流量仍须记录未覆盖。
- 仅单 APK；split APK/APKS/XAPK 多包安装未交付。
- 卸载新安装测试包会移除该包测试数据。设备和已保存的选择不会随会话清理消失。

协议2令牌HTTP RPC支持局域网开发；公网部署应由已有网关提供 HTTPS。绑定是持续配置；心跳窗口用于停止失联任务，不是设备绑定有效期。
