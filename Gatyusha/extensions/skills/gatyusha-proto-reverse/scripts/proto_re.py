#!/usr/bin/env python3
"""proto-re —— 协议逆向的确定性工具层。

四个子命令，各做一件事，互不依赖模型：
  extract  从 pcap 重组 TCP 流（按连接实例、序号展开、区间缓冲、磁盘暂存）
  segment  把字节流切成一条条报文（长度前缀 / 分隔符 / 原始分段）
  hints    统计出字段候选（长度字段、校验、熵、类型与状态转移）
  verify   用 Construct 定义做 parse→build 往返比对，逐字节校验

设计原则：只给事实和候选，不下结论；数据不完整就一路标注，绝不默认完整。
"""
from __future__ import annotations

import argparse
import json
import os
import time
import math
import re
import struct
import sys
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any, Iterable

DEFAULT_MAX_MB = 64           # 单方向流上限
DEFAULT_TOTAL_MB = 512        # 整次 extract 的总载荷预算
MAX_INSTANCES = int(os.environ.get("PROTO_MAX_INSTANCES", "5000"))   # 连接实例上限
MAX_OPEN_SPOOLS = 64          # 同时打开的暂存文件上限
GAP_REPORT_LIMIT = 1000       # gap_ranges 列表上限，超出会整体标不完整
MAX_SEGMENTS = int(os.environ.get("PROTO_MAX_SEGMENTS", "200000"))  # 单方向逐包偏移上限
MAX_MESSAGES = int(os.environ.get("PROTO_MAX_MESSAGES", "100000"))  # 单条流最多切出多少条报文
MAX_ANALYZE_OFFSETS = int(os.environ.get("PROTO_MAX_ANALYZE_OFFSETS", "8192"))   # hints 最多分析多少字节位
MAX_ANALYZE_SAMPLES = int(os.environ.get("PROTO_MAX_ANALYZE_SAMPLES", "5000"))   # hints 最多用多少条样本
MAX_SAMPLE_BYTES = int(os.environ.get("PROTO_MAX_SAMPLE_BYTES", str(256 * 1024 * 1024)))


def die(message: str, code: int = 2) -> "NoReturn":
    print(f"proto-re: {message}", file=sys.stderr)
    raise SystemExit(code)


def write_json(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


def load_json(path: Path, what: str) -> Any:
    """元信息存在却解析不了，必须报错——不能悄悄当成“没问题”。"""
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception as error:
        die(f"{what} 无法解析（{path}）：{error}；确认文件完整或删掉重新生成")


def natural_key(value: str) -> list:
    return [int(part) if part.isdigit() else part for part in re.split(r"(\d+)", str(value))]


def load_outputs(path: Path) -> tuple[bool, str, str, list[str], list[str]]:
    """返回 (是否运行根, run, owner, 文件列表, 上游 run 列表)；兼容旧的纯数组格式。"""
    data = load_json(path, "outputs.json")
    if isinstance(data, list):
        return (False, "", "", [str(item) for item in data], [])
    files = [str(item) for item in (data.get("files") or [])]
    inputs = [str(item) for item in (data.get("inputs") or [])]
    is_root = str(data.get("root") or "") == str(path.parent.resolve())
    return (is_root, str(data.get("run") or ""), str(data.get("owner") or ""), files, inputs)


def new_run_id() -> str:
    return f"{int(time.time() * 1000)}-{os.getpid()}-{os.urandom(3).hex()}"


def write_outputs(root: Path, files: list[str], *, run: str,
                  inputs: tuple[str, ...] = (), owner: str = "") -> None:
    """清单分两种：运行根（inputs 记录读了哪些上游）与叶产物（owner 记录属于哪次输出）。"""
    payload: dict[str, Any] = {"run": run, "root": str(root.resolve()), "files": files}
    if owner:
        payload["owner"] = owner
    else:
        payload["inputs"] = [item for item in inputs if item]
    write_json(root / "outputs.json", payload)


def _resolve_manifest(directory: Path) -> tuple[set[Path] | None, list[str]]:
    """解析该目录的权威清单，返回 (文件集合, 用到的 run id)。

    只有**运行根**能授权文件；叶清单（带 owner）只是标记，不自行作数。
    运行根之间按“谁消费了谁”判断上下游，取最近的那一份：
    嵌套输出（flows/msgs）用 msgs 根，废弃叶目录则因为不在当前根的文件表里而读不到。
    """
    root = directory.resolve()
    roots: list[tuple[int, str, list[str], set[Path]]] = []
    legacy: set[Path] | None = None
    for base in [root, *root.parents]:
        candidate = base / "outputs.json"
        if not candidate.is_file():
            continue
        is_run_root, run_id, owner, files, inputs = load_outputs(candidate)
        listed = {target for target in ((base / name).resolve() for name in files)
                  if target == root or root in target.parents}
        if is_run_root and not owner and (root == base or base in root.parents):
            roots.append((len(base.parts), run_id, inputs, listed))
        elif legacy is None and not owner:
            legacy = listed
    if not roots:
        return legacy, []
    upstream = {item for entry in roots for item in entry[2]}
    candidates = [entry for entry in roots if entry[1] not in upstream] or roots
    candidates.sort(key=lambda entry: -entry[0])      # 层级最深 = 最近的一次产出
    chosen = candidates[0]
    return chosen[3], ([chosen[1]] if chosen[1] else [])


def find_manifest(directory: Path) -> set[Path] | None:
    return _resolve_manifest(directory)[0]


def read_samples(directory: Path, include_incomplete: bool = False) -> tuple[list[tuple[str, bytes]], list[str]]:
    """按自然序读样本；跳过任何层级被标为不完整的样本。"""
    root = directory.resolve()
    if not root.exists():
        die(f"目录不存在: {directory}")

    # 质量文件按需读：只解析当前清单里样本所在目录的 quality.json。
    # 废弃方向里的坏文件不该阻塞本次运行；真用到的坏文件仍然报错。
    qcache: dict[Path, dict[Path, list[str]]] = {}

    def incomplete_map(directory: Path) -> dict[Path, list[str]]:
        if directory in qcache:
            return qcache[directory]
        mapping: dict[Path, list[str]] = {}
        qpath = directory / "quality.json"
        if qpath.is_file():
            for entry in load_json(qpath, "quality.json"):
                if entry.get("incomplete"):
                    mapping[(directory / entry["file"]).resolve()] = (
                        entry.get("reasons") or ["已标记不完整"])
        qcache[directory] = mapping
        return mapping

    # 有运行清单就只认清单（任意层级），否则才回退到 rglob
    listed = find_manifest(root)
    if listed is not None:
        entries = [item for item in listed if item.name != "remainder.bin"]
    else:
        entries = [item.resolve() for item in root.rglob("*.bin") if item.name != "remainder.bin"]
    entries.sort(key=lambda item: natural_key(str(item.relative_to(root))))

    samples: list[tuple[str, bytes]] = []
    stats = {"discovered": 0, "missing": 0, "empty": 0, "loaded": 0, "loaded_bytes": 0,
             "skipped_incomplete": 0, "skipped_budget": 0}
    for path in entries:
        stats["discovered"] += 1
        rel = str(path.relative_to(root)) if path != root else path.name
        if not path.is_file() or path.suffix != ".bin":
            stats["missing"] += 1          # 清单里登记了、磁盘上没有/不是样本
            continue
        if incomplete_map(path.parent).get(path) and not include_incomplete:
            stats["skipped_incomplete"] += 1
            continue
        size = path.stat().st_size
        if stats["loaded_bytes"] + size > MAX_SAMPLE_BYTES:
            stats["skipped_budget"] += 1
            continue
        data = path.read_bytes()
        if not data:
            stats["empty"] += 1            # 空样本不算已加载，避免分母虚高
            continue
        stats["loaded_bytes"] += len(data)
        stats["loaded"] += 1
        samples.append((rel, data))
    if not samples:
        die(f"没有可用样本：发现 {stats['discovered']} 条，未完整 {stats['skipped_incomplete']}，"
            f"因预算跳过 {stats['skipped_budget']}: {directory}")
    return samples, stats


# ------------------------------------------------------------------ extract

def _ip_text(raw: bytes) -> str:
    import socket
    try:
        return socket.inet_ntop(socket.AF_INET6 if len(raw) == 16 else socket.AF_INET, raw)
    except Exception:
        return raw.hex()


def _l2_length(raw: bytes, linktype: int) -> int:
    """链路层头长度：以太网要跳过 VLAN/QinQ 标签，不能一律按 14 字节算。"""
    if linktype == 113:
        return 16
    if linktype == 101:
        return 0
    if linktype != 1 or len(raw) < 14:
        return 14
    offset = 12
    while offset + 4 <= len(raw) and int.from_bytes(raw[offset:offset + 2], 'big') in (0x8100, 0x88a8):
        offset += 4
    return offset + 2


def _iter_packets(pcap_path: Path) -> Iterable[dict[str, Any]]:
    import dpkt
    with open(pcap_path, "rb") as fh:
        head = fh.read(4)
        fh.seek(0)
        reader = dpkt.pcapng.Reader(fh) if head[:4] == b"\x0a\x0d\x0d\x0a" else dpkt.pcap.Reader(fh)
        linktype = reader.datalink()
        captured_short = False
        for ts, raw in reader:
            captured_short = False
            try:
                if linktype == 1:
                    ip = dpkt.ethernet.Ethernet(raw).data
                elif linktype == 101:
                    ip = dpkt.ip.IP(raw)
                elif linktype == 113:
                    ip = dpkt.sll.SLL(raw).data
                else:
                    continue
            except Exception:
                continue
            if not isinstance(ip, (dpkt.ip.IP, dpkt.ip6.IP6)):
                continue
            # 分片：首片能解成 TCP，后续片不是。工具不做 IP 重组，
            # 所以必须把“这条流可能缺载荷”标出来，不能让首片冒充完整报文。
            fragmented = False
            l2 = _l2_length(raw, linktype)
            if isinstance(ip, dpkt.ip.IP):
                fragmented = bool(ip.off & 0x2000) or (ip.off & 0x1fff) != 0
                # snaplen 截断：声明长度大于抓到的字节数，说明尾部被切掉了
                if ip.len > len(raw) - l2:
                    captured_short = True
            elif isinstance(ip, dpkt.ip6.IP6):
                # IPv6 声明长度同样要核对，否则被截短的尾包会被当成完整载荷
                if ip.plen + 40 > len(raw) - l2:
                    captured_short = True
                # IPv6：Fragment 扩展头出现即为未重组分片
                for header in getattr(ip, 'extension_hdrs', {}).values():
                    name = type(header).__name__.lower()
                    if 'fragment' in name or getattr(header, 'nxt', None) == 44:
                        fragmented = True
                        break
            tcp = ip.data
            if not isinstance(tcp, dpkt.tcp.TCP):
                continue
            yield {"ts": float(ts), "src": _ip_text(ip.src), "dst": _ip_text(ip.dst),
                   "sport": int(tcp.sport), "dport": int(tcp.dport), "seq": int(tcp.seq),
                   "syn": bool(tcp.flags & dpkt.tcp.TH_SYN), "ack": bool(tcp.flags & dpkt.tcp.TH_ACK),
                   "fin": bool(tcp.flags & dpkt.tcp.TH_FIN), "rst": bool(tcp.flags & dpkt.tcp.TH_RST),
                   "fragmented": fragmented,
                   "snaplen_truncated": captured_short,
                   "data": bytes(tcp.data or b"")}


def _unfold(raw: int, last: int | None) -> int:
    if last is None:
        return raw
    while raw < last - 0x80000000:
        raw += 0x100000000
    while raw > last + 0x80000000:
        raw -= 0x100000000
    return raw


class _Buffer:
    """区间缓冲：bytearray + 占用位，内存约为流长两倍。"""

    def __init__(self, limit: int):
        self.limit = limit
        self.buf = bytearray()
        self.seen = bytearray()
        self.conflicts = 0
        self.overlap = 0
        self.dropped = 0            # 落在基数之前的字节（正常情况下应为 0）
        self.truncated = False
        self.overflow = 0

    def write(self, offset: int, chunk: bytes) -> None:
        if not chunk:
            return
        if offset < 0:
            # 基数取的是展开后的最早序号；还有负偏移说明前面数据缺失
            self.dropped += len(chunk)
            self.truncated = True
            return
        if offset >= self.limit:
            self.truncated = True
            self.overflow += len(chunk)
            return
        if offset + len(chunk) > self.limit:
            self.overflow += offset + len(chunk) - self.limit
            chunk = chunk[: self.limit - offset]
            self.truncated = True
        end = offset + len(chunk)
        if end > len(self.buf):
            grow = end - len(self.buf)
            self.buf.extend(b"\x00" * grow)
            self.seen.extend(b"\x00" * grow)
        for i, byte in enumerate(chunk):
            pos = offset + i
            if self.seen[pos]:
                self.overlap += 1
                if self.buf[pos] != byte:
                    self.conflicts += 1
                continue
            self.buf[pos] = byte
            self.seen[pos] = 1

    def gaps(self, limit: int | None = None) -> tuple[list[list[int]], int]:
        """返回 (区间列表, 区间总数)；列表受 limit 约束，总数不受。"""
        out, pos, size, total = [], 0, len(self.seen), 0
        while pos < size:
            if self.seen[pos]:
                pos += 1
                continue
            start = pos
            while pos < size and not self.seen[pos]:
                pos += 1
            total += 1
            if limit is None or len(out) < limit:
                out.append([start, pos])
        return out, total


class _SpoolSet:
    """有上限的暂存写入器：同时打开的文件不超过 MAX_OPEN_SPOOLS。"""

    def __init__(self, directory: Path):
        self.directory = directory
        self.handles: dict[tuple[int, str], Any] = {}
        self.order: list[tuple[int, str]] = []
        self.closed = False

    def _path(self, inst: int, direction: str) -> Path:
        return self.directory / f"{inst}-{direction}.bin"

    def write(self, inst: int, direction: str, seq: int, data: bytes) -> None:
        key = (inst, direction)
        handle = self.handles.get(key)
        if handle is None:
            if len(self.handles) >= MAX_OPEN_SPOOLS:
                oldest = self.order.pop(0)
                if oldest in self.handles:
                    self.handles.pop(oldest).close()
            handle = open(self._path(inst, direction), "ab")
            self.handles[key] = handle
        if key in self.order:
            self.order.remove(key)
        self.order.append(key)
        handle.write(struct.pack(">QI", seq, len(data)))
        handle.write(data)

    def path(self, inst: int, direction: str) -> Path:
        return self._path(inst, direction)

    def flush(self) -> None:
        for handle in self.handles.values():
            try:
                handle.flush()
            except Exception:
                pass

    def close(self) -> None:
        if self.closed:
            return
        for handle in self.handles.values():
            try:
                handle.close()
            except Exception:
                pass
        self.handles.clear()
        self.order.clear()
        self.closed = True


def _new_instance(instances: list[dict], base: tuple, syn_seq: int | None) -> dict:
    inst = {"index": len(instances), "base": base, "closed": False,
            "syn_seq": syn_seq, "fin": {"a2b": False, "b2a": False}, "rst": False,
            "dirs": {d: {"packets": 0, "bytes": 0, "skipped": 0, "budget_hit": False}
                     for d in ("a2b", "b2a")},
            "boundary_uncertain": False}
    instances.append(inst)
    return inst


def cmd_extract(args: argparse.Namespace) -> int:
    pcap = Path(args.pcap)
    if not pcap.is_file():
        die(f"pcap 不存在: {pcap}")
    out = Path(args.out)
    if out.exists() and any(out.iterdir()) and not args.force:
        die(f"输出目录非空: {out}（确认要覆盖就加 --force；旧文件不会被自动删除）")
    out.mkdir(parents=True, exist_ok=True)

    limit = max(1, args.max_mb) * 1024 * 1024
    total_budget = max(1, args.total_mb) * 1024 * 1024
    # 每次运行独立暂存目录：失败重试绝不会读到上一次的残留
    spool_dir = out / f".spool-{os.getpid()}-{int(time.time() * 1000)}"
    spool_dir.mkdir(parents=True, exist_ok=False)
    spools = _SpoolSet(spool_dir)

    current: dict[tuple, dict] = {}
    instances: list[dict] = []
    budget_exhausted = False
    instances_truncated = False
    manifest: dict[str, Any] = {}
    produced: list[str] = []

    try:
        per_direction: dict[tuple[int, str], int] = defaultdict(int)
        for pkt in _iter_packets(pcap):
            if args.host and args.host not in (pkt["src"], pkt["dst"]):
                continue
            if args.port and args.port not in (pkt["sport"], pkt["dport"]):
                continue
            a = (pkt["src"], pkt["sport"])
            b = (pkt["dst"], pkt["dport"])
            base = (min(a, b), max(a, b))
            direction = "a2b" if a == base[0] else "b2a"
            has_payload = bool(pkt["data"])

            # 纯 ACK 之类不建立新实例，也不改变生命周期
            if not has_payload and not (pkt["syn"] or pkt["fin"] or pkt["rst"]):
                continue

            inst = current.get(base)
            new_syn = pkt["syn"] and not pkt["ack"]
            if new_syn:
                if inst is not None and not inst["closed"] and inst["syn_seq"] == pkt["seq"]:
                    continue                       # SYN 重传
                if inst is not None and not inst["closed"]:
                    inst["closed"] = True
                inst = None
            if inst is None or inst["closed"]:
                if len(instances) >= MAX_INSTANCES:
                    # 到上限：不再新增连接，但继续处理已有连接，避免整趟中断
                    instances_truncated = True
                    continue
                inst = _new_instance(instances, base, pkt["seq"] if new_syn else None)
                inst["boundary_uncertain"] = inst["index"] > 0 and not new_syn
                current[base] = inst

            if pkt["rst"]:
                inst["rst"] = True
                inst["closed"] = True
            if pkt["fin"]:
                inst["fin"][direction] = True
                if all(inst["fin"].values()) or inst["rst"]:
                    inst["closed"] = True
            if not has_payload:
                continue

            key = (inst["index"], direction)
            if per_direction[key] + len(pkt["data"]) > limit:
                inst["dirs"][direction]["budget_hit"] = True
                inst["dirs"][direction]["skipped"] += len(pkt["data"])
                continue
            if budget_exhausted:
                inst["dirs"][direction]["skipped"] += len(pkt["data"])
                continue
            total_written = sum(per_direction.values())
            if total_written + len(pkt["data"]) > total_budget:
                budget_exhausted = True
                inst["dirs"][direction]["skipped"] += len(pkt["data"])
                continue
            per_direction[key] += len(pkt["data"])
            if pkt.get("fragmented"):
                inst["dirs"][direction]["ip_fragmented"] = True
            if pkt.get("snaplen_truncated"):
                inst["dirs"][direction]["snaplen_truncated"] = True
            inst["dirs"][direction]["packets"] += 1
            inst["dirs"][direction]["bytes"] += len(pkt["data"])
            spools.write(inst["index"], direction, pkt["seq"] + (1 if pkt["syn"] else 0), pkt["data"])

        spools.flush()      # 第二遍要从磁盘读，先把用户态缓冲刷下去

        if not instances:
            die("没有解析到任何 TCP 载荷；确认 pcap 格式、链路层类型和过滤条件")

        manifest = {"pcap": str(pcap), "filter": {"host": args.host, "port": args.port},
                    "limits": {"max_mb_per_direction": args.max_mb, "total_mb": args.total_mb},
                    "budget_exceeded": budget_exhausted, "instances_truncated": instances_truncated,
                    "sessions": []}

        for inst in instances:
            # 扫描被连接上限提前结束时，仍未关闭的连接可能还有数据
            inst["scan_incomplete"] = instances_truncated and not inst["closed"]
            name = f"flow{inst['index'] + 1:02d}"
            flow_dir = out / name
            flow_dir.mkdir(parents=True, exist_ok=True)
            entry = {"flow": name, "a": f"{inst['base'][0][0]}:{inst['base'][0][1]}",
                     "b": f"{inst['base'][1][0]}:{inst['base'][1][1]}",
                     "boundary_uncertain": inst["boundary_uncertain"],
                     "half_closed": all(inst["fin"].values()), "directions": {}}
            for direction in ("a2b", "b2a"):
                spool = spools.path(inst["index"], direction)
                info = inst["dirs"][direction]
                if not spool.exists() or not info["packets"]:
                    continue
                buffer = _Buffer(limit)

                # 第一遍：只算展开后的最早序号和包数，不建任何列表
                base_seq: int | None = None
                last: int | None = None
                count = 0
                with open(spool, "rb") as fh:
                    while True:
                        header = fh.read(12)
                        if len(header) < 12:
                            break
                        seq, size = struct.unpack(">QI", header)
                        fh.seek(size, 1)
                        unfolded = _unfold(seq, last)
                        last = unfolded
                        base_seq = unfolded if base_seq is None else min(base_seq, unfolded)
                        count += 1
                assert base_seq is not None

                # 第二遍：装填；分段记录有上限，超了就不写明细
                highest_end = 0
                out_of_order = 0
                keep_segments = count <= MAX_SEGMENTS
                segments: list[dict[str, int]] = []
                with open(spool, "rb") as fh:
                    for _ in range(count):
                        header = fh.read(12)
                        if len(header) < 12:
                            break
                        seq, size = struct.unpack(">QI", header)
                        payload = fh.read(size)
                        unfolded = _unfold(seq, last)
                        last = unfolded
                        offset = unfolded - base_seq
                        if offset < highest_end:
                            out_of_order += 1
                        highest_end = max(highest_end, offset + size)
                        buffer.write(offset, payload)
                        if keep_segments:
                            segments.append({"offset": offset, "len": size})

                gap_ranges, gap_total = buffer.gaps(GAP_REPORT_LIMIT)
                meta = {"bytes": len(buffer.buf), "packets": info["packets"],
                        "gaps": gap_total, "gap_ranges": gap_ranges,
                        "gap_truncated": gap_total > len(gap_ranges),
                        "out_of_order": out_of_order, "retransmits": buffer.overlap,
                        "conflicts": buffer.conflicts,
                        "ip_fragmented": bool(info.get("ip_fragmented")),
                        "snaplen_truncated": bool(info.get("snaplen_truncated")),
                        "truncated": buffer.truncated or inst["scan_incomplete"]
                                     or bool(info.get("ip_fragmented"))
                                     or bool(info.get("snaplen_truncated")),
                        "scan_incomplete": inst["scan_incomplete"],
                        "overflow_bytes": buffer.overflow, "dropped_before_base": buffer.dropped,
                        "budget_skipped_bytes": info["skipped"],
                        "budget_hit": info["budget_hit"] or budget_exhausted}
                with open(flow_dir / f"{direction}.bin", "wb") as fh:
                    fh.write(buffer.buf)
                write_json(flow_dir / f"{direction}.meta.json", meta)
                if keep_segments:
                    segments.sort(key=lambda s: s["offset"])
                    write_json(flow_dir / f"{direction}.segments.json", segments)
                else:
                    write_json(flow_dir / f"{direction}.segments.json",
                               {"truncated": True, "count": count})
                produced.append(f"{name}/{direction}.bin")
                entry["directions"][direction] = {**meta, "file": f"{name}/{direction}.bin"}
            manifest["sessions"].append(entry)
    finally:
        spools.close()
        for leftover in spool_dir.glob("*.bin"):
            leftover.unlink(missing_ok=True)
        try:
            spool_dir.rmdir()
        except OSError:
            pass

    write_json(out / "manifest.json", manifest)
    write_outputs(out, produced, run=new_run_id())
    print(f"重组完成：{len(manifest['sessions'])} 条连接 → {out}")
    if instances_truncated:
        print(f"  注意：连接数达到 {MAX_INSTANCES}，新增连接被跳过（未关闭的流已标 truncated）")
    for entry in manifest["sessions"]:
        prefix = " 边界不确定" if entry["boundary_uncertain"] else ""
        for direction, info in entry["directions"].items():
            flags = []
            if info["gaps"]:
                flags.append(f"缺口 {info['gaps']}")
            if info["conflicts"]:
                flags.append(f"冲突 {info['conflicts']}")
            if info["truncated"]:
                flags.append("已截断")
            if info.get("ip_fragmented"):
                flags.append("含 IP 分片未重组")
            if info.get("snaplen_truncated"):
                flags.append("含 snaplen 截断包")
            if info["budget_skipped_bytes"]:
                flags.append(f"预算丢弃 {info['budget_skipped_bytes']}B")
            print(f"  {entry['flow']} {direction}: {info['bytes']} 字节"
                  + (f"，{'，'.join(flags)}" if flags else "，完整") + prefix)
    return 0


# ------------------------------------------------------------------ segment

def cmd_segment(args: argparse.Namespace) -> int:
    src = Path(args.dir)
    if not src.exists():
        die(f"目录不存在: {src}")
    out = Path(args.out)
    if out.exists() and any(out.iterdir()) and not args.force:
        die(f"输出目录非空: {out}（确认要覆盖就加 --force；旧文件不会被自动删除）")
    out.mkdir(parents=True, exist_ok=True)

    frames: dict[str, Any] = {}
    produced: list[str] = []
    run_id = new_run_id()
    _input_files, input_runs = _resolve_manifest(src)
    # 输入端也要遵循 extract 的清单：否则 --force 重跑会把旧 flow 文件再切一遍
    # 输入端用最近祖先的清单（含从中间目录调用的情况）
    listed = find_manifest(src)
    for stream_file in sorted(src.rglob("*.bin"), key=lambda p: natural_key(str(p))):
        if ".spool" in stream_file.parts or stream_file.name == "remainder.bin":
            continue
        if listed is not None and stream_file.resolve() not in listed:
            continue
        rel = stream_file.relative_to(src)
        data = stream_file.read_bytes()
        meta_path = stream_file.with_suffix(".meta.json")
        meta = load_json(meta_path, "meta.json") if meta_path.exists() else {}
        gaps = meta.get("gap_ranges") or []
        # 缺口列表被截断、冲突、预算超限、丢弃过数据：一律保守地整体标不完整

        frame, messages, note, candidates, remainder, cut_truncated = _cut(data, args.frame, stream_file)
        target = out / rel.parent / rel.stem
        target.mkdir(parents=True, exist_ok=True)

        quality = []
        for index, (start, end, payload) in enumerate(messages, start=1):
            name = f"{index:04d}.bin"
            (target / name).write_bytes(payload)
            produced.append(str(Path(rel.parent) / rel.stem / name))
            reasons = []
            for gap_start, gap_end in gaps:
                if start < gap_end and end > gap_start:
                    reasons.append(f"与缺口 [{gap_start},{gap_end}) 重叠")
                    break
            # 冲突与缺口列表被截断：无法定位到具体报文，只能整条流保守标注
            if meta.get("conflicts"):
                reasons.append("流内存在重传冲突，无法逐条确认")
            elif meta.get("gap_truncated"):
                reasons.append("缺口列表过长，无法逐条确认")
            # 预算/上限导致的是尾部缺失：只有贴到流末尾的那条算不完整
            stream_end = int(meta.get("bytes") or 0)
            if meta.get("budget_hit") and end >= stream_end:
                reasons.append("流量超出预算，尾部数据缺失")
            # 早于基线的数据被丢弃：只有开头那条受影响
            if meta.get("dropped_before_base") and start == 0:
                reasons.append("开头数据早于基线，不完整")
            if meta.get("ip_fragmented"):
                reasons.append("存在 IP 分片，未做重组，载荷可能不完整")
            if meta.get("snaplen_truncated"):
                reasons.append("抓包被 snaplen 截断，载荷可能不完整")
            if meta.get("truncated") and end >= meta.get("bytes", 0):
                reasons.append("流被截断，尾部数据缺失")
            quality.append({"file": name, "incomplete": bool(reasons), "reasons": reasons,
                            "start": start, "end": end})
        write_json(target / "quality.json", quality)
        write_outputs(target, [f"{index:04d}.bin" for index in range(1, len(messages) + 1)],
                      run=new_run_id(), owner=run_id)

        if remainder:
            offset, chunk = remainder
            (target / "remainder.bin").write_bytes(chunk)
            produced.append(str(Path(rel.parent) / rel.stem / "remainder.bin"))
            write_json(target / "remainder.json", {"source": str(rel), "offset": offset, "bytes": len(chunk)})

        frames[str(rel)] = {"frame": frame, "messages": len(messages), "note": note,
                            "messages_truncated": cut_truncated,
                            "incomplete": sum(1 for q in quality if q["incomplete"]),
                            "remainder": len(remainder[1]) if remainder else 0,
                            "sizes": sorted({end - start for start, end, _ in messages})[:20],
                            "candidates": candidates}

    write_json(out / "frames.json", frames)
    write_outputs(out, produced, run=run_id, inputs=tuple(input_runs))
    for name, info in frames.items():
        extra = []
        if info["incomplete"]:
            extra.append(f"其中 {info['incomplete']} 条不完整")
        if info["remainder"]:
            extra.append(f"尾部剩 {info['remainder']} 字节")
        if info["note"]:
            extra.append(info["note"])
        print(f"  {name}: {info['messages']} 条报文（{info['frame']}）" + ("；" + "；".join(extra) if extra else ""))
    return 0


def _cut(data: bytes, spec: str, stream_file: Path):
    """返回 (帧模式, [(start,end,bytes)], 说明, 其它候选, 残留, 是否因上限截断)。"""
    truncated = False

    if spec.startswith("delim:"):
        raw = spec.split(":", 1)[1]
        sep = bytes.fromhex(raw)
        if not sep:
            die("--frame delim 的分隔符不能为空")
        messages, cursor = [], 0
        while True:
            if len(messages) >= MAX_MESSAGES:
                truncated = True
                break
            idx = data.find(sep, cursor)
            if idx < 0:
                break
            if idx > cursor:
                messages.append((cursor, idx, data[cursor:idx]))
            cursor = idx + len(sep)
        remainder = (cursor, data[cursor:]) if cursor < len(data) else None
        note = f"报文数超过上限 {MAX_MESSAGES}，只处理前 {len(messages)} 条" if truncated else ""
        return spec, messages, note, [], remainder, truncated

    if spec.startswith("length:"):
        parts = spec.split(":", 1)[1].split(":")
        if len(parts) < 4:
            die("--frame length 需要 OFF:SIZE:be|le:MODE[:TRAILER]")
        try:
            offset, size, trailer = int(parts[0]), int(parts[1]), (int(parts[4]) if len(parts) > 4 else 0)
        except ValueError:
            die("--frame length 的 OFF/SIZE/TRAILER 必须是整数")
        endian, mode = parts[2].lower(), parts[3].lower()
        if offset < 0 or trailer < 0:
            die("--frame length 的 OFF 与 TRAILER 不能为负")
        if size not in (1, 2, 4):
            die("--frame length 的 SIZE 只能是 1、2、4")
        if endian not in ("be", "le", "big", "little", ">", "<"):
            die("--frame length 的端序只能是 be/le")
        if mode not in ("payload", "remaining", "total"):
            die("--frame length 的模式只能是 payload/remaining/total")
        messages, remainder_at, truncated = _cut_by_length(
            data, offset, size, endian, mode, trailer, MAX_MESSAGES)
        remainder = (remainder_at, data[remainder_at:]) if remainder_at < len(data) else None
        note = f"报文数超过上限 {MAX_MESSAGES}，只处理前 {len(messages)} 条" if truncated else (
            f"尾部剩余 {len(remainder[1])} 字节未解析" if remainder else "")
        return "length", messages, note, [], remainder, truncated

    if spec == "packet":
        meta_path = stream_file.with_suffix(".segments.json")
        if not meta_path.exists():
            return "packet", [(0, len(data), data)], "缺少分段信息，退化为整条流", [], None, False
        segments = load_json(meta_path, "segments.json")
        if isinstance(segments, dict):
            return "packet", [(0, len(data), data)], "分段记录过多已被截断，退化为整条流（可能含缺口）", [], None, False
        messages = []
        for seg in segments:
            if len(messages) >= MAX_MESSAGES:
                truncated = True
                break
            start = max(0, seg["offset"])
            end = min(len(data), start + seg["len"])
            if end > start:
                messages.append((start, end, data[start:end]))
        note = f"报文数超过上限 {MAX_MESSAGES}，只处理前 {len(messages)} 条" if truncated else ""
        return "packet", messages, note, [], None, truncated

    candidates = _length_candidates_for_cut(data)
    if candidates:
        best = candidates[0]
        messages, remainder_at, truncated = _cut_by_length(
            data, best["offset"], best["size"], best["endian"], best["mode"], best["trailer"], MAX_MESSAGES)
        remainder = (remainder_at, data[remainder_at:]) if remainder_at < len(data) else None
        note = (f"长度字段 offset={best['offset']} size={best['size']} {best['endian']} "
                f"{best['mode']} trailer={best['trailer']}；切成 {len(messages)} 条"
                + (f"，尾部剩 {len(remainder[1])} 字节" if remainder else "")
                + (f"，达到上限 {MAX_MESSAGES}" if truncated else ""))
        return "auto-length", messages, note, candidates[1:6], remainder, truncated
    return "whole", [(0, len(data), data)], "没识别出长度前缀，先当整条流；可以手工指定 --frame", [], None, False


def _cut_by_length(data: bytes, offset: int, size: int, endian: str, mode: str,
                   trailer: int = 0, limit: int = MAX_MESSAGES):
    """切分；达到 limit 条就停，返回 (报文, 停下的偏移, 是否因上限截断)。"""
    byteorder = "big" if endian in ("be", "big", ">") else "little"
    out: list[tuple[int, int, bytes]] = []
    cursor = 0
    truncated = False
    while cursor + offset + size <= len(data):
        if len(out) >= limit:
            truncated = True
            break
        length = int.from_bytes(data[cursor + offset: cursor + offset + size], byteorder)
        total = length if mode == "total" else offset + size + length + trailer
        if total < offset + size or total <= 0 or cursor + total > len(data):
            break
        out.append((cursor, cursor + total, data[cursor: cursor + total]))
        cursor += total
    return out, cursor, truncated


def _count_cut(data: bytes, offset: int, size: int, endian: str, mode: str,
               trailer: int, limit: int) -> tuple[int, int, bool]:
    """只数不建对象，用于候选评估。返回 (条数, 停下的偏移, 是否达到上限)。"""
    byteorder = "big" if endian in ("be", "big", ">") else "little"
    cursor, count = 0, 0
    while cursor + offset + size <= len(data):
        if count >= limit:
            return count, cursor, True
        length = int.from_bytes(data[cursor + offset: cursor + offset + size], byteorder)
        total = length if mode == "total" else offset + size + length + trailer
        if total < offset + size or total <= 0 or cursor + total > len(data):
            break
        count += 1
        cursor += total
    return count, cursor, False


def _length_candidates_for_cut(data: bytes) -> list[dict[str, Any]]:
    """候选只在“能整条流切干净”时保留；评估阶段只计数，不建报文对象。"""
    if not data:
        return []
    results = []
    width = min(len(data), 256)
    detect_limit = min(MAX_MESSAGES, 200_000)
    for offset in range(0, min(8, max(0, width - 2)) + 1):
        for size in (1, 2, 4):
            if offset + size > width:
                continue
            for endian in ("big", "little"):
                for mode in ("payload", "remaining", "total"):
                    for trailer in ((0, 2, 4) if mode != "total" else (0,)):
                        count, cursor, hit_limit = _count_cut(data, offset, size, endian, mode, trailer, detect_limit)
                        if count < 2 or cursor != len(data) or hit_limit:
                            continue
                        results.append({"offset": offset, "size": size, "endian": endian,
                                        "mode": mode, "trailer": trailer, "messages": count})
    results.sort(key=lambda r: (r["offset"], r["size"], -r["messages"]))
    return results


# ------------------------------------------------------------------ hints

def cmd_hints(args: argparse.Namespace) -> int:
    samples, stats = read_samples(Path(args.dir), args.include_incomplete)
    lengths = Counter(len(data) for _, data in samples)
    modal_len, modal_count = lengths.most_common(1)[0]
    modal_all = [data for _, data in samples if len(data) == modal_len]
    # 逐字节分析要有预算：报文很长或样本很多时只分析前一段，并明确标注
    group = modal_all[:MAX_ANALYZE_SAMPLES]
    analyze_len = min(modal_len, MAX_ANALYZE_OFFSETS)
    analysis_truncated = analyze_len < modal_len or len(modal_all) > MAX_ANALYZE_SAMPLES

    offsets = []
    for offset in range(analyze_len):
        column = Counter(data[offset] for data in group)
        offsets.append({"offset": offset, "distinct": len(column), "constant": len(column) == 1,
                        "top": [[f"{b:02x}", n] for b, n in column.most_common(3)],
                        "entropy": round(_entropy(column, len(group)), 3),
                        "printable": sum(1 for b in column if 32 <= b < 127) / max(1, len(column))})

    hints = {
        "samples": len(samples), "discovered": stats["discovered"], "loaded": stats["loaded"],
        "skipped_incomplete": stats["skipped_incomplete"], "skipped_budget": stats["skipped_budget"],
        "missing": stats["missing"], "empty": stats["empty"],
        "lengths": {str(k): v for k, v in sorted(lengths.items())},
        "fixed_length": len(lengths) == 1, "modal_length": modal_len, "modal_count": modal_count,
        "analyzed_offsets": analyze_len, "analyzed_samples": len(group),
        "analysis_truncated": analysis_truncated,
        "offsets": offsets,
        "length_candidates": _length_field_candidates([d for _, d in samples]),
        "checksum_candidates": _checksum_candidates(group),
        "high_entropy_regions": _entropy_regions(offsets),
        "types": _type_clusters(samples),
        "transitions": _transitions(samples),
        "notes": ["长度/校验/类型都只是候选，可能有多个同时吻合，靠往返验证和真实交互排除。",
                  "类型按“首个有区分度的字节”聚类，那个位置也可能是序号或长度，不要直接当成消息类型。"],
    }
    if args.json:
        print(json.dumps(hints, ensure_ascii=False, indent=2))
    else:
        _print_hints(hints)
        write_json(Path(args.out), hints)
        print(f"\n完整结果已写入 {args.out}")
    return 0


def _entropy(column: Counter, total: int) -> float:
    if total <= 1:
        return 0.0
    return -sum((count / total) * math.log2(count / total) for count in column.values())


def _length_field_candidates(group: list[bytes]) -> list[dict[str, Any]]:
    if len(group) < 3:
        return []
    results = []
    width = max(1, min(len(g) for g in group))
    for offset in range(0, min(8, width - 1) + 1):
        for size in (1, 2, 4):
            if offset + size > width:
                continue
            for endian in ("big", "little"):
                for mode in ("payload", "remaining", "total"):
                    for trailer in ((0, 2, 4) if mode != "total" else (0,)):
                        hits = 0
                        for data in group:
                            if offset + size > len(data):
                                continue
                            value = int.from_bytes(data[offset: offset + size],
                                                   "little" if endian == "little" else "big")
                            expected = len(data) if mode == "total" else len(data) - (offset + size) - trailer
                            if value == expected:
                                hits += 1
                        score = hits / len(group)
                        if score >= 0.95:
                            results.append({"offset": offset, "size": size, "endian": endian,
                                            "mode": mode, "trailer": trailer, "score": round(score, 3)})
    results.sort(key=lambda r: (r["offset"], r["size"], r["trailer"]))
    return results


def _checksum_candidates(group: list[bytes]) -> list[dict[str, Any]]:
    import zlib
    if len(group) < 2:
        return []
    results = []
    for size, name in ((4, "crc32"), (2, "crc16-ccitt"), (1, "sum8")):
        for endian in ("big", "little"):
            hits = 0
            for data in group:
                if len(data) <= size:
                    continue
                stored = int.from_bytes(data[-size:], endian)
                if name == "crc32":
                    calc = zlib.crc32(data[:-size]) & 0xFFFFFFFF
                elif name == "crc16-ccitt":
                    calc = _crc16_ccitt(data[:-size])
                else:
                    calc = sum(data[:-size]) & 0xFF
                if calc == stored:
                    hits += 1
            if hits:
                results.append({"algorithm": name, "position": "trailing", "size": size,
                                "endian": endian, "score": round(hits / len(group), 3)})
    return results


def _crc16_ccitt(data: bytes) -> int:
    crc = 0xFFFF
    for byte in data:
        crc ^= byte << 8
        for _ in range(8):
            crc = ((crc << 1) ^ 0x1021) & 0xFFFF if crc & 0x8000 else (crc << 1) & 0xFFFF
    return crc


def _entropy_regions(offsets: list[dict[str, Any]]) -> list[dict[str, Any]]:
    regions, start = [], None
    for entry in offsets:
        hot = entry["entropy"] >= 6.5 and entry["distinct"] > 32
        if hot and start is None:
            start = entry["offset"]
        elif not hot and start is not None:
            regions.append({"start": start, "end": entry["offset"] - 1})
            start = None
    if start is not None:
        regions.append({"start": start, "end": offsets[-1]["offset"]})
    return [r for r in regions if r["end"] >= r["start"]]


def _type_key(samples: list[tuple[str, bytes]]) -> tuple[int, int]:
    if not samples:
        return 0, 1
    width = min(len(d) for _, d in samples)
    offset = 0
    while offset < width and len({d[offset] for _, d in samples}) == 1:
        offset += 1
    if offset >= width:
        return 0, 1
    one = len({d[offset: offset + 1] for _, d in samples})
    two = len({d[offset: offset + 2] for _, d in samples if len(d) >= offset + 2})
    return offset, (1 if one >= two or offset == width - 1 else 2)


def _type_clusters(samples: list[tuple[str, bytes]]) -> list[dict[str, Any]]:
    offset, size = _type_key(samples)
    counter: Counter = Counter()
    for _, data in samples:
        chunk = data[offset: offset + size]
        if chunk:
            counter[chunk.hex()] += 1
    return [{"offset": offset, "value": value, "count": count} for value, count in counter.most_common(12)]


def _transitions(samples: list[tuple[str, bytes]]) -> list[dict[str, Any]]:
    offset, size = _type_key(samples)
    groups: dict[str, list[tuple[str, bytes]]] = defaultdict(list)
    for rel, data in samples:
        groups[str(Path(rel).parent)].append((rel, data))
    out = []
    for group_name, items in groups.items():
        ordered = sorted(items, key=lambda item: natural_key(Path(item[0]).name))

        def order_of(name: str) -> int:
            digits = re.findall(r"(\d+)", Path(name).stem)
            return int(digits[-1]) if digits else -1

        sequence = [(order_of(rel), data[offset: offset + size].hex()) for rel, data in ordered]
        pairs: Counter = Counter()
        breaks = 0
        for (index_a, type_a), (index_b, type_b) in zip(sequence, sequence[1:]):
            if index_a >= 0 and index_b >= 0 and index_b != index_a + 1:
                breaks += 1          # 中间有被跳过的报文：不生成 A→C 这种假转移
                continue
            pairs[(type_a, type_b)] += 1
        out.append({"group": group_name, "messages": len(sequence), "breaks": breaks,
                    "transitions": [{"from": a, "to": b, "count": n} for (a, b), n in pairs.most_common(8)]})
    return out


def _print_hints(hints: dict[str, Any]) -> None:
    print(f"样本 {hints['samples']} 条（发现 {hints['discovered']}，未完整 {hints['skipped_incomplete']}，"
          f"因预算跳过 {hints['skipped_budget']}）；长度分布 {hints['lengths']}")
    if hints.get("analysis_truncated"):
        print(f"注意：只分析了前 {hints['analyzed_offsets']} 个字节位、{hints['analyzed_samples']} 条样本（达到上限）")
    if hints["fixed_length"]:
        print(f"定长报文：{hints['modal_length']} 字节")
    const = [o["offset"] for o in hints["offsets"] if o["constant"]]
    if const:
        print(f"恒定字节偏移: {const[:32]}{' ...' if len(const) > 32 else ''}")
    if hints["length_candidates"]:
        print("长度字段候选:")
        for c in hints["length_candidates"][:6]:
            print(f"  offset={c['offset']} size={c['size']} {c['endian']} {c['mode']} trailer={c['trailer']} 匹配率={c['score']}")
    if hints["checksum_candidates"]:
        print("校验候选:")
        for c in hints["checksum_candidates"][:6]:
            print(f"  {c['algorithm']} 尾部 {c['size']} 字节 {c['endian']} 匹配率={c['score']}")
    if hints["high_entropy_regions"]:
        print(f"高熵区（可能是压缩/密文/随机数）: {hints['high_entropy_regions'][:6]}")
    if hints["types"]:
        first = hints["types"][0]
        print(f"类型候选（offset={first['offset']}，也可能是序号/长度）:",
              ", ".join(f"{t['value']}×{t['count']}" for t in hints["types"][:8]))


# ------------------------------------------------------------------ verify

def cmd_verify(args: argparse.Namespace) -> int:
    spec_path = Path(args.spec)
    if not spec_path.is_file():
        die(f"spec 不存在: {spec_path}")
    module = _load_spec(spec_path)
    parse, build = _spec_functions(module)

    samples, stats = read_samples(Path(args.dir), args.include_incomplete)
    passed, failures = 0, []
    for name, data in samples:
        try:
            rebuilt = build(parse(data))
        except Exception as error:
            failures.append({"sample": name, "error": f"{type(error).__name__}: {error}"})
            continue
        if rebuilt == data:
            passed += 1
            continue
        offset = next((i for i, (a, b) in enumerate(zip(data, rebuilt)) if a != b),
                      min(len(data), len(rebuilt)))
        failures.append({"sample": name, "error": "重建字节不一致", "offset": offset,
                         "expected_len": len(data), "actual_len": len(rebuilt),
                         "expected_hex": data[max(0, offset - 8): offset + 8].hex(),
                         "actual_hex": rebuilt[max(0, offset - 8): offset + 8].hex()})

    verified = len(samples)
    rate = passed / max(1, verified)
    print(f"往返验证：{passed}/{verified} 通过（{rate:.1%}）；发现 {stats['discovered']} 条，"
          f"未完整跳过 {stats['skipped_incomplete']}，因预算未验证 {stats['skipped_budget']}")
    if stats["skipped_budget"]:
        print("注意：有样本因读取预算没有验证，本次只能算部分验证，不代表全部样本通过。")
    for failure in failures[:10]:
        extra = (f" @offset {failure['offset']} 期望 {failure['expected_hex']} 实际 {failure['actual_hex']}"
                 if "offset" in failure else "")
        print(f"  ✗ {failure['sample']}: {failure.get('error')}{extra}")
    print("提示：往返一致只证明样本能无损重构，不证明字段语义、校验重算或新报文构造正确。")
    if stats["missing"] or stats["empty"]:
        print(f"注意：清单里有 {stats['missing']} 条缺失、{stats['empty']} 条空样本，未纳入验证。")
    ok = passed == verified and stats["skipped_budget"] == 0 and stats["missing"] == 0 and stats["empty"] == 0
    if args.json:
        write_json(Path(args.json), {"rate": rate, "passed": passed, "verified": verified,
                                     "discovered": stats["discovered"],
                                     "skipped_incomplete": stats["skipped_incomplete"],
                                     "skipped_budget": stats["skipped_budget"],
                                     "missing": stats["missing"], "empty": stats["empty"],
                                     "complete": ok, "failures": failures})
    return 0 if ok else 1


def _load_spec(path: Path) -> Any:
    import importlib.util
    spec = importlib.util.spec_from_file_location(path.stem, path)
    if not spec or not spec.loader:
        die(f"无法加载 spec: {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _spec_functions(module: Any):
    if hasattr(module, "parse") and hasattr(module, "build"):
        return module.parse, module.build
    msg = getattr(module, "MSG", None) or getattr(message := module, "message", None)
    if msg is not None and hasattr(msg, "parse") and hasattr(msg, "build"):
        return msg.parse, msg.build
    die("spec 需要提供 MSG（Construct 对象），或 parse/build 两个函数")


# ------------------------------------------------------------------ main

def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="proto-re", description="协议逆向的确定性工具层")
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("extract", help="从 pcap 重组 TCP 流")
    p.add_argument("--pcap", required=True)
    p.add_argument("--host", default="")
    p.add_argument("--port", type=int, default=0)
    p.add_argument("--out", required=True)
    p.add_argument("--max-mb", type=int, default=DEFAULT_MAX_MB, help="单方向流上限")
    p.add_argument("--total-mb", type=int, default=DEFAULT_TOTAL_MB, help="本次总载荷预算")
    p.add_argument("--force", action="store_true", help="允许写入非空输出目录（旧文件仍在，靠 outputs.json 区分）")
    p.set_defaults(func=cmd_extract)

    p = sub.add_parser("segment", help="把字节流切成报文")
    p.add_argument("--dir", required=True)
    p.add_argument("--frame", default="auto",
                   help="auto | packet | length:OFF:SIZE:be|le:payload|remaining|total[:TRAILER] | delim:HEX")
    p.add_argument("--out", required=True)
    p.add_argument("--force", action="store_true", help="允许写入非空输出目录（旧文件仍在，靠 outputs.json 区分）")
    p.set_defaults(func=cmd_segment)

    p = sub.add_parser("hints", help="统计字段候选")
    p.add_argument("--dir", required=True)
    p.add_argument("--json", action="store_true")
    p.add_argument("--out", default="hints.json")
    p.add_argument("--include-incomplete", action="store_true")
    p.set_defaults(func=cmd_hints)

    p = sub.add_parser("verify", help="Construct 定义往返校验")
    p.add_argument("--spec", required=True)
    p.add_argument("--dir", required=True)
    p.add_argument("--json", default="")
    p.add_argument("--include-incomplete", action="store_true")
    p.set_defaults(func=cmd_verify)

    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
