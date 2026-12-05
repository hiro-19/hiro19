---
name: gatyusha-proto-reverse
description: 二进制/私有协议逆向的可选工具链——从 pcap 重组 TCP 流、切成报文、统计出字段候选（长度字段、枚举、CRC、熵分区、类型与状态转移），再用 Construct 生成可运行的解析/封包代码并做逐字节往返校验。适合 WebSocket、私有 TCP、工控/游戏/IM 这类非 HTTP 协议。
---

# 协议逆向（可选）

先调用 analysis_capabilities 确认本机能力；未配置或缺少组件时按返回状态处理，不假定所有后端都可用。

遇到非 HTTP 的私有协议（二进制帧、自定义 TCP、WebSocket 应用层消息），这套工具能把"猜字段"变成"验字段"。**用不用、用到哪一步由你判断**；很多场景自己写脚本扒字节也更快。

## 它能给你什么

- **重组**：按连接实例把 TCP 段拼回两个方向的字节流；乱序、重传、缺口、冲突、截断都记账
- **切分**：按长度前缀/分隔符把流切成报文，并标注哪些报文跨越缺口
- **候选**：长度字段位置、CRC 算法与位置、恒定偏移、高熵区、类型判别位、类型转移
- **验证**：用 Construct 定义做 parse→build，**逐字节**和原报文比对

它只给事实和候选，不下结论。**候选经常不止一个**（`segment` 的 `candidates` 字段会列出来），要靠往返验证和真实交互排除。

## 前提

| 情况 | 判断 |
| --- | --- |
| 流量是 TLS 且拿不到密钥 | 先解决解密，别对密文逆向 |
| `hints` 标出大片高熵区 | 可能是压缩或加密层，先剥离 |
| 只有一两条报文 | 样本太少，统计没意义 |
| WebSocket | TCP 流里是 WS 帧，不是应用消息；先看下面"入口" |

## 入口（两条路径，别混）

**A. 已经拿到解码后的消息**（浏览器 MCP 抓的 WS 消息、你自己代理里打印的报文、对端导出的包）：
每条消息存成 `msgs/0001.bin`、`0002.bin`……然后**直接用 `hints` 和 `verify`**，不需要 pcap，也不需要 `extract`/`segment`。

**B. 只有原始 TCP 抓包**：走下面四步。注意 `packet` 模式切的是 TCP 分段，不是 WebSocket 消息边界；WS 的掩码、分片、控制帧需要先自行解帧（本工具不做），解出来的消息再按 A 的方式处理。

```bash
proto-re extract --pcap cap.pcap --port 9000 --out flows/
proto-re segment --dir flows/ --frame auto --out msgs/
proto-re hints   --dir msgs/flow01/a2b --json
proto-re verify  --spec spec.py --dir msgs/flow01/a2b
```

`extract` 的产物：`<方向>.bin`（字节流）、`<方向>.meta.json`（缺口/冲突/重传/截断）、`<方向>.segments.json`（每包偏移）、`manifest.json`。

## 数据完整性

- 缺口位置补零，但会写进 `meta.json` 的 `gap_ranges`；`segment` 把跨缺口的报文标成 `incomplete` 并写入 `quality.json`
- 流里有**重传冲突**、**缺口列表被截断**、**超出预算**、**开头数据早于基线**时，整条流的所有报文都会标不完整（保守处理）
- `hints` 和 `verify` **默认跳过不完整样本**，递归分析上层目录也会读到子目录的 `quality.json`；跳过数量会打印出来，确实要算加 `--include-incomplete`
- 每次 `extract`/`segment` 都会写带**运行标识**的 `outputs.json`：运行根记 `run/root/inputs`，叶产物记 `run/owner`（属于哪次输出）。读取时**只有运行根能授权文件**——叶清单只是标记，不自行作数。运行根之间按 `inputs` 判断上下游，取最近的一份：嵌套输出（如 `flows/msgs/`）用 msgs 的根，而上一轮遗留的方向因为不在当前根的文件表里，直接读会明确报“没有可用样本”
- 每次 `extract` 用**独立的** `.spool-<pid>-<时间>` 暂存目录，失败重试不会读到上一次的残留；其他 `.spool-*` 目录不会被自动删除
- 单方向超过上限（默认 64 MiB）或总量超预算（默认 512 MiB）会置 `truncated` 并记 `budget_skipped_bytes`
- 各级都有上限：连接数 5000、单方向逐包偏移 20 万条、**单条流报文数 10 万条**、**逐字节分析 8192 个偏移位 / 5000 条样本**、**样本总字节 256 MiB**
- 到上限时不会硬撑：报文数超限只切前面部分并把余量写进 `remainder.bin`，同时在 `frames.json` 标 `messages_truncated`；分析超限会标 `analysis_truncated` 和 `analyzed_offsets`
- 上限都可以用环境变量覆盖（测试用）：`PROTO_MAX_INSTANCES`、`PROTO_MAX_SEGMENTS`、`PROTO_MAX_MESSAGES`、`PROTO_MAX_ANALYZE_OFFSETS`、`PROTO_MAX_ANALYZE_SAMPLES`、`PROTO_MAX_SAMPLE_BYTES`
- 元信息文件存在但解析失败会直接报错，不会默认当成“没问题”

## 手工切分

```bash
--frame length:6:2:be:payload:2    # offset 6、2 字节、大端、payload 长度、尾部 2 字节非长度
--frame length:0:2:le:total        # 长度字段含整帧，小端
--frame delim:0d0a                 # 按分隔符
--frame packet                     # 按 TCP 分段

参数会被校验：`SIZE` 只能是 1/2/4，`OFF`/`TRAILER` 不能为负，端序只能是 be/le，模式只能是 payload/remaining/total；写错直接报错，不会静默解析成错的东西。
```
尾部切不干净时，剩余字节会写进同目录的 `remainder.bin`（偏移记在 `remainder.json`），并在输出里提示——那通常说明长度字段或 trailer 猜错了。

## Construct 定义

一份定义同时给 parse 和 build，所以能验。要让校验和真的“重算”，头部要单独定义一次，用当前字段值重新序列化：

```python
from construct import *

def crc16(data: bytes) -> int:
    crc = 0xFFFF
    for byte in data:
        crc ^= byte << 8
        for _ in range(8):
            crc = ((crc << 1) ^ 0x1021) & 0xFFFF if crc & 0x8000 else (crc << 1) & 0xFFFF
    return crc

HEADER = Struct(
    "magic"   / Const(b"\xa5\x5a"),
    "type"    / Int8ub,
    "flags"   / Int8ub,
    "seq"     / Int16ub,
    "length"  / Int16ub,
    "payload" / Bytes(this.length),
)

MSG = Struct(
    "head" / HEADER,
    # parse：校验；build：按当前 head 的字段值重算
    "crc"  / Checksum(Int16ub, crc16, lambda ctx: HEADER.build(ctx.head)),
)
```

要点：

- `Checksum(字段, 算法, 取字节的函数)` 三个参数的顺序不能换；第三个必须返回**待校验的字节**
- 不要用 `Int16ub` 顶替 `Checksum`：那样只是把旧值搬回去，往返也能过，但你并没有验证会算校验
- 坏 CRC 在 `parse` 阶段就会被拒绝；所以“把样本 CRC 改坏看能不能过”不是有效测试——正确的验证是**改一个字段后 build，检查 CRC 是否随之变化**

## 验收标准

**全部样本逐字节一致**才算通过；不通过会给第一个不一致的偏移和两侧十六进制。
输出里会分开报 `发现 / 已加载 / 未完整跳过 / 因预算未验证` 四个数：只要有样本因预算没验证，就只算**部分验证**，退出码非零，`--json` 里 `complete=false`。但注意：

> 往返一致只说明样本能无损重构，**不证明字段语义正确、校验是这么算的、新报文能构造**。语义要靠 `types`/`transitions` 和真实交互确认。

## 有状态的部分

`transitions` 按"流/方向"分组、按报文序号自然序统计，能给"先 A 后 B"的线索；它不是状态机。握手、token 轮换、递增序号要结合交互顺序自己画。

## 成本

`extract`/`segment`/`hints` 是纯本地确定性计算，开销随样本量和流长度增长（几 MB 级样本通常在秒级以内）；真正贵的是让模型解释候选、写 Construct 定义。建议**按每条流分析一次**，不要把所有流一次性丢进去。

## pcap 从哪来

- 本机可抓：`tcpdump -i lo -w cap.pcap port 9000`
- 你自己写的代理：把字节留档，再拼成 pcap（需要合法的 IP/TCP 记录，`extract` 只认 pcap 内容）
- 浏览器：WS 消息通常已经解码，直接走入口 A

## 常见错误

| 现象 | 原因 |
| --- | --- |
| `没有解析到任何 TCP 载荷` | pcap 链路层类型不支持，或过滤条件写错 |
| 重组后字节比预期多 | 缺口补零；看 `meta.json` 的 `gap_ranges`，说明抓包丢包 |
| 自动切分只剩 1 条 / `candidates` 为空 | 长度字段不在前 8 字节，或长度语义是别的模式；手工 `--frame` |
| 大量样本被跳过 | 它们跨了缺口，默认不算；确认影响面再加 `--include-incomplete` |
| 往返 0% | 字段顺序/宽度错，看第一个不一致偏移 |
| 往返 100% 但语义不对 | 字节对上了不等于理解对了；结合交互确认 |
| `--frame length` 报参数错误 | 按上面的取值检查 SIZE/OFF/端序/模式 |
| 提示“分段记录过多已被截断” | 单方向包数超过 `PROTO_MAX_SEGMENTS`，`--frame packet` 会退化成整条流 |
| `messages_truncated: true` | 单条流报文数超过 `PROTO_MAX_MESSAGES`，只切了前 10 万条，余量在 `remainder.bin` |
| `analysis_truncated: true` | 报文太长或样本太多，只分析了前若干字节位/样本；结论只覆盖这一段 |
| `verify` 报“部分验证”且退出码非零 | 有样本因读取预算没验证，不能当作全量通过；调小样本量或分批验证 |
