---
name: gatyusha-native-review
description: IPA/Mach-O、ELF/PE 可执行文件、APK、.NET 程序集、固件包的逆向分析。通过 REA MCP 按实际安装的后端分析。
mcps: [rea]
---

# 二进制与移动端逆向

先调用 analysis_capabilities 确认本机能力；未配置或缺少组件时按返回状态处理，不假定所有后端都可用。

REA 提供统一工具入口，具体格式与操作取决于已安装后端。Android/JEB/设备调试等分支不能仅凭工具名判断已具备；按能力检测和执行结果处理。

用法：`SearchExtraTools` 按工具名或用途搜索，拿到 schema 后用 `ExecuteExtraTool` 执行。

## 制品 → 入口

| 制品 | 入口 |
| --- | --- |
| IPA / Mach-O | `extract_artifact` 解包 → `open_binary` 主程序 |
| ELF / PE 可执行 | `open_binary` |
| APK | `inspect_android_package` → `decode_android_resources`、`inspect_android_class`、`decompile_jeb_item` |
| .NET 程序集 | `inspect_managed_artifact`、`inspect_managed_members` |
| Go / Rust 编译产物 | `inspect_go_binary`、`inspect_rust_binary` |
| 固件 / 未知容器 | `extract_artifact`、`inspect_artifact` |

## 打开之后

| 目的 | 工具 |
| --- | --- |
| 总览（架构、段、函数数、字符串数） | `binary_overview` |
| 反编译伪代码 | `procedure_pseudo_code` |
| 汇编 | `procedure_assembly` |
| 函数清单 / 按名搜索 | `list_procedures`、`search_procedures` |
| 字符串 / 符号 | `list_strings`、`list_names` |
| 调用关系 | `get_call_graph`、`trace_call_path`、`procedure_callers`、`procedure_callees` |
| 交叉引用 | `xrefs`、`procedure_references` |
| 读内存或文件字节 | `read_bytes` |
| 收尾 | `close_binary` |

## IPA

IPA 是 zip。`extract_artifact` 解开后主程序位于 `Payload/<Name>.app/` 下，文件名以包内 `Info.plist` 的 `CFBundleExecutable` 为准（通常与 `.app` 目录同名，但不总是），其余是 Framework 和 `.dylib`。

`open_binary` 该 Mach-O 即可分析——Ghidra 自带 Mach-O loader 和 AARCH64 反编译器。

## 本机能力边界

macOS 专属操作在 Linux 上返回 `unsupported_host`：

`inspect_macho`、`list_architectures`、`demangle_swift`、`inspect_signature`、`inspect_plist`、`observe_native_calls`、`capture_native_ui_scenario`

Ghidra 路径覆盖等效信息（段、符号、字符串、伪代码）。Swift 符号保持 mangled 形式。

## 产物特性

1. 伪代码不是原始源码，变量名、类型、控制流可能失真；结论须在真实目标上验证后再 `report_finding`。
2. 分析在临时项目中完成，`close_binary` 后标注与注释不保留，二进制原文件不被修改。
3. App Store 分发的 IPA 经 FairPlay 加密，`__TEXT` 段为密文，静态分析只能看到外壳。
