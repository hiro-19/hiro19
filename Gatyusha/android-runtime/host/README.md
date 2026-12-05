# ReDroid 开发运行节点

ReDroid 官方项目：https://github.com/remote-android/redroid-doc 。这是 Linux 容器中的真实 Android，不需要 KVM。SDK/AVD 执行器继续使用原有 KVM 路径。平台仍然只使用设备管理选定的设备。

## 本次开发主机

- openEuler，Linux `6.6.0-145.0.3.144.oe2403sp2.x86_64`，VMware 未开放 VMX/KVM。
- Android 12 / API 31，720×1280，软件渲染。
- 固定镜像：`redroid/redroid@sha256:52332b2d74f337982d5ac281a8020ec297fb1ea05cbdcdaaa9c19a2065ae1adc`。
- 本地内容摘要：`sha256:1d90a707222373ec44613bca5a89da39c01fa0a0b2f8c98aeef7dc26139f4d11`。
- 实测 ABI：x86_64、arm64-v8a、x86、armeabi-v7a、armeabi。ARM 原生库已随真实 APK 启动验证；不以 ABI 列表代替实际兼容测试。
- 节点和凭据目录：`/root/.local/share/gatyusha-agent/android-host/`，凭据不进入仓库。
- `gatyusha-android-binder.service` 加载模块；`gatyusha-android-node.service` 持续运行连接器。两个服务已设开机运行，设备绑定不设定失效时间。
- 每台设备独立容器、数据目录、ADB 回环端口；默认 3 GiB 内存和 3 CPU 上限。ADB 不暴露到外部网络。容器按官方运行要求使用 privileged。

## 节点准备

安装 Docker、Node 22 和 Google Platform Tools。发行版有 Binder 时使用发行版模块：

```bash
modprobe binder_linux devices=binder,hwbinder,vndbinder
docker pull redroid/redroid:12.0.0-latest
```

本机内核关闭了 CONFIG_ANDROID_BINDER_IPC，因此编译了与当前内核匹配的外部模块。`build-binder.py` 下载并校验 Linux v6.6 的 Binder 源码，使用本目录兼容文件构建；不更换内核、不重启。已实际编译和加载的源码及 `.ko` 同时保存在开发主机的 android-host/binder 目录。

```bash
dnf install kernel-devel-$(uname -r) gcc make elfutils-libelf-devel
python3 build-binder.py --output /path/to/binder-build --proxy http://你的代理
insmod /path/to/binder-build/binder_linux.ko devices=binder,hwbinder,vndbinder
```

兼容层在初始化时解析未导出函数，调用原内核 Binder 安全钩子，不替换或省略这些检查。缺少任一符号即拒绝加载。内核更新后需重新构建相匹配的模块。

## 平台接入

在运行环境生成平台节点码，然后运行：

```bash
node connector.mjs enroll --url http://平台:18887 --code 平台节点码 --adb /path/to/adb
node connector.mjs validate-profile --key redroid12 --name Android12 --redroid-image redroid/redroid:12.0.0-latest
node connector.mjs run
```

validate-profile 必须真实创建、启动、读取 SDK/ABI/身份并销毁验证实例。运行时固定本地镜像 ID，标签移动不影响已验证版本；平台只接受镜像验证节点自己的回环 ADB 描述，不接受任意远程地址。

可选 Frida：主机独立 Python 环境安装匹配版本的 frida，下载官方 Android x86_64 frida-server。validate-profile 加 `--frida-server /absolute/path/to/frida-server`，run 加 `--frida-python /absolute/path/to/python`，或在节点配置保存 frida_python。该配置只为本节点拥有的专用容器启用其内置 adbd root，不应用于接入手机。服务端只监听容器回环 27042；目标脚本仍由会话控制并在交接/清理时卸载。

创建后回设备管理明确「设为使用设备」，上传 APK 开始测试。创建、改选和发起任务各有独立幂等标识。结束会话卸载本会话测试包，保留这台平台设备供下次申请。

## 恢复与诊断

```bash
systemctl status gatyusha-android-binder gatyusha-android-node
journalctl -u gatyusha-android-node --since '10 minutes ago'
node connector.mjs doctor --state /path/to/connection.json
```

容器身份由节点目录摘要标签、设备 ID 标签、实际镜像 ID 共同验证；销毁使用确切容器 ID，只清理当前实例目录。容器启动代次加入 PID 1 的启动时刻，解决容器重启共享宿主 boot_id 的问题。账本保留未知结果，重启后检查原容器，禁止盲建第二个实例。不要删除 connection.json 或 ledger 来绕过清理。

Linux Binder 上游源码为 GPL-2.0，源码下载版本和 SHA-256 记录在 binder-compat/sources.json；兼容层为 GPL-2.0-only。Google Platform Tools、ReDroid、Frida 使用各自上游许可证，不把二进制文件或本机凭据打进连接器 ZIP。
