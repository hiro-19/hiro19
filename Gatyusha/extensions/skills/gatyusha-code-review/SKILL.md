---
name: gatyusha-code-review
description: 目标代码（源码包、tar、jar、APK、Go 可执行文件、wxapkg）可在代码分析服务启用后建立索引；用这里的工具检索源码或发起静态审计。
---

# 目标代码

先调用 analysis_capabilities 确认本机能力；未配置或缺少组件时按返回状态处理，不假定所有后端都可用。

工作区里出现的源码包、`.tar.gz`、`.jar`、`.apk`、Go 编译的可执行文件、`.wxapkg` 会被平台识别；仅在代码分析服务已配置且启用索引时建立代码索引，探索图里会出现「已建立代码索引」。

文件可以直接用 `download_file` 落到工作区，下载始终可用，索引需要服务可用。

## 工具

| 工具 | 作用 |
| --- | --- |
| `download_file(url, name?)` | 流式下载任意文件到工作目录，返回路径、大小、sha256、类型；大文件不进上下文 |
| `list_target_sources()` | 代码源清单与审计状态（未审计/进行中/已审计/失败/超时） |
| `list_target_code(dir?)` | 文件清单 |
| `search_target_code(pattern, source?, limit?)` | 正则搜索（忽略大小写），返回 path:line 与匹配行 |
| `read_target_code(path, source?)` | 读单文件，`.class`/`.dll` 自动反编译 |
| `audit_target_code(source?, focus?)` | 发起静态审计，产出线索事实 |

多个代码源时先用 `list_target_sources` 看候选（每项有唯一 id）：不传 `source` 只会返回候选列表，不会替你猜一个；指定时把这个 id 传给 `source` 即可。只有一个源时可以不传。

## 典型用法

```text
list_target_sources                      → 有哪些代码、审过没有
search_target_code("api/orders")         → app.py:128
read_target_code("app.py")               → 看鉴权与参数处理
```

审计前先 `list_target_sources`：`done` 的不会再跑，`failed`/`timeout` 可重试，换角度复查带 `focus`。

## 注意

1. 反编译产物是线索，路径、参数、鉴权以实测为准，确认后再 `report_finding`。
2. 反编译可能有损（变量名、类型、控制流），native 库与 Go 结构体字段失真更多。
