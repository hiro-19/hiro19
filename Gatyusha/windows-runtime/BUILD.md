Windows 连接器打包

发布 x64、自带 .NET 的 Gatyusha.Windows.exe 到 windows-runtime/dist/connector 后，复制 windows-runtime/README.md、启动连接器.cmd、清除旧实例并启动.cmd、enable-desktop-persistence.ps1，并保留ffmpeg及其许可和说明文件到同一目录，运行 python3 windows-runtime/package-connector.py。脚本检查八个必需文件、Windows x64 PE 头及 ZIP CRC 后，原子替换 dist/gatyusha-windows-connector.zip。下载接口直接发送此包，避免每个请求同步压缩。ConnectorRepair.ps1作为EXE资源随发布嵌入，运行repair时由EXE提取，不依赖解压目录中的外置脚本。
