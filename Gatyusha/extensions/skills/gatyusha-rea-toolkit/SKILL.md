---
name: gatyusha-rea-toolkit
description: REA 逆向引擎在 Linux 上的完整能力——原生二进制反编译与交叉引用、Android APK 结构与类分析、JS 反混淆、Go/Rust/PE/固件/抓包等格式识别、证据包。需要看二进制、so、APK、固件或抓包时不靠猜不靠黑盒，用这里的工具提取证据并继续验证。
mcps: [rea]
---

# REA 工具箱

先调用 analysis_capabilities 确认本机能力；未配置或缺少组件时按返回状态处理，不假定所有后端都可用。

后端以 analysis_capabilities 和实际调用结果为准。工具目录包含可选设备及商业提供方，工具可检索不表示依赖均已部署。原生会话按 Worker 隔离，默认限一个同时驻留；完成后调用 close_binary，释放分析资源。空闲会话会关闭，继续分析需重新 open_binary。

加载本 Skill 后：

- `SearchExtraTools {query}` 检索工具，**所有词都要命中**（AND）。用工具名里的词：`android package`、`procedure pseudo`、`evidence bundle`、`javascript`
- `ExecuteExtraTool {tool_name: "mcp__rea__<名字>", params}` 执行，参数严格按检索返回的 schema

**大结果不会直接返回。** REA 把分析结果留在证据库，超出 MCP 响应预算时报 `resource_constraint`。这时用 `get_evidence_bundle {detail:"summary"}` 取摘要，再按 `evidence_id` 取细节。

但 `resource_constraint` 有两个来源，别混为一谈：

- **结果投递超预算**：分析确实完成了，结果在证据库里（有 `evidence_id` 可读）；
- **执行资源失败**：JVM 内存不足、原生线程创建失败、容量不足等，分析**没有完成**，此时不要向用户承诺“结果都在证据库”，按错误里的 resource/diagnostics/limitations 处理，必要时缩小任务重试。

## 一、原生二进制（ELF / .so / PE）

同时只开一个，后续调用作用于"当前 app"，不需要传 `document`。

| 目的 | 调用 | 实测 |
| --- | --- | --- |
| 打开 | `open_binary {path}` | 按样本与硬件变化，返回 format / kind / sha256 / architecture |
| 全局概览 | `binary_overview` | 按样本与硬件变化 |
| 函数表 | `list_procedures` | 104ms |
| 反编译单个函数 | `procedure_pseudo_code {procedure:"0x102000"}` | 59ms |
| 函数细看 | `analyze_function {procedure}` | 106ms |
| 交叉引用 | `xrefs {address}` | 45ms |
| 调用图 | `get_call_graph {address}` | 50ms |
| 找字符串 | `search_strings {pattern, mode}` | mode 只能是 `literal` 或 `regex` |
| 找字节 | `search_bytes {pattern:"7f454c46"}` | 66ms |
| 读内存 | `read_bytes {address, length}` | 48ms |
| 段表 | `list_segments` | 85ms |
| 内存布局 | `inspect_binary_layout {path}` | 697ms（pwntools） |
| objdump | `inspect_with_objdump {path, operation}` | 385ms |

`operation` 取值：`file_headers`、`section_headers`、`symbols`、`relocations`、`dwarf`、`disassemble`、`disassemble_all`、`architectures`。

还有：`list_names`、`set_comment`、`comment`、`set_bookmark`、`address_to_file_offset`、`resolve_containing_procedure`、`batch_decompile {addresses:[...]}`、`compare_functions`。

典型用途：`libxxx.so` 里找通信加密、签名校验、反调试，看它引用了哪些系统调用和字符串。

## 二、Android APK

| 目的 | 调用 | 实测 |
| --- | --- | --- |
| 包结构 | `inspect_android_package {path}` | 7.5~按样本与硬件变化 |
| 搜类 | `search_android_classes {path, query}` | 267ms |
| 看单个类 | `inspect_android_class {path, class_name}` | 按样本与硬件变化 |
| 引用追踪 | `trace_android_references {path, class_name}` | — |
| 资源解码 | `decode_android_resources {path}` | 按样本与硬件变化 |
| 客户端自检 | `inspect_apktool_client` | 150ms，报 Apktool 3.0.3 |

对加固、混淆的 APK，这套比"反编译后 grep 文本"多一层：类关系、方法引用、资源原始值都能直接拿到。

## 三、JS / Web

| 目的 | 调用 | 实测 |
| --- | --- | --- |
| 拆包反混淆 | `recover_javascript_sources {path, output_directory}` | 按样本与硬件变化，产出 `modules/*.js` + sourcemap（Wakaru） |
| 抓页面脚本 | `analyze_web_bundle {cdp_endpoint, target_id}` | 要运行中的 CDP 页面 |
| 静态应用图 | `analyze_javascript_application {input_path}` | 只收**目录**或 `.asar`；结果走证据包 |

前端加密的完整流程见 `gatyusha-web-reverse`。

## 四、其他格式

| 格式 | 工具 | 状态 |
| --- | --- | --- |
| 任意制品识别 | `inspect_artifact` | ✅ 64ms |
| Go 二进制 | `inspect_go_binary {path}` | ✅ 142ms |
| Rust 二进制 | `inspect_rust_binary {path}` | ✅ 可用 |
| PE 资源 | `inspect_pe_resources {path}` | ✅ 可用 |
| Flutter 判定 | `identify_flutter_build {path}` | 需带 libflutter 的包 |
| Dart AOT | `inspect_dart_aot {path}` | 同上 |
| 固件区段 | `inspect_firmware_regions {path}` | ✅ 可用 |
| 固件解包 | `extract_firmware {path, output_directory}` | ✅ 可用 |
| 抓包分析 | `inspect_packet_capture {path, fields}` | 需 pcap 文件 |
| 制品对比 | `compare_artifacts {left, right}` | ✅ 可用 |
| 通用解包 | `extract_artifact {path?}` | ✅ 可用 |

## 五、证据包（取回大结果的关键）

| 工具 | 用途 |
| --- | --- |
| `get_evidence_bundle {detail:"summary"}` | 列出本次会话保留的分析记录 |
| `export_evidence_bundle {path}` | 导出成文件（实测 36ms） |
| `import_evidence_bundle {path}` | 导入现成证据，不必重跑分析 |

`analyze_javascript_application`、大规模 `batch_decompile` 这类如果回的是“结果超预算”，真正的结果在这里；如果回的是执行资源失败，这里不会有结果，要先解决资源或拆分任务。

## 六、这台机器上不可用的

不是工具坏了，是缺依赖或平台不支持。报 `capability_unavailable` 就直接换路，别反复调参：

| 分支 | 原因 |
| --- | --- |
| Android ADB 全家桶（约 24 个） | 没装 adb、没有连接设备 |
| Frida（9 个） | 没装 frida、没有设备 |
| GDB / Rizin / Cutter（11 个） | 均未安装 |
| JEB 反编译（4 个） | JEB 为商业软件 |
| iOS / macOS 相关 | 部分能力只在 macOS |
| `inspect_wasm_artifact` | 本机 wabt 1.0.39 的版本横幅不被接受 |
| `inspect_sqlite_database` | REA 对 Node SQLite 接口有额外要求 |

## 七、调用纪律

- `capability_unavailable` = 缺依赖，换路；`target_unavailable`（如 "No app is open"）= 还没 `open_binary`；`invalid_request` = 参数或目标不对
- 一次只开一个二进制，换目标先 `close_binary`
- 大文件（几十 MB 以上）先 `inspect_artifact` 看结构，别直接 `binary_overview`
- 分析结论要用 `record_fact` 写回探索图，带上文件 sha256 和关键函数地址，否则下一个 worker 得重跑
