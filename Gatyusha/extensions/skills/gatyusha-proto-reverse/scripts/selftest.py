#!/usr/bin/env python3
"""proto-re 自检：合成已知协议 + 边角情况，验证四步链路与完整性标注。

跑法：/opt/gatyusha-tools/proto-py/bin/python selftest.py
"""
import json
import os
import socket
import struct
import subprocess
import sys
import tempfile
from pathlib import Path

import dpkt

HERE = Path(__file__).resolve().parent
CLI = HERE / "proto_re.py"
PASSED = FAILED = 0


def check(name, ok, detail=""):
    global PASSED, FAILED
    if ok:
        PASSED += 1
    else:
        FAILED += 1
    print(f"{'PASS' if ok else 'FAIL'}  {name:36s} {detail}")


def run(args, expect_ok=True):
    proc = subprocess.run([sys.executable, str(CLI), *map(str, args)], capture_output=True, text=True)
    if expect_ok and proc.returncode != 0:
        print("命令失败:", " ".join(map(str, args)))
        print(proc.stdout[-1200:]); print(proc.stderr[-1200:])
        raise SystemExit(1)
    return proc


# ---------------------------------------------------------------- 协议与抓包

def crc16(data: bytes) -> int:
    crc = 0xFFFF
    for byte in data:
        crc ^= byte << 8
        for _ in range(8):
            crc = ((crc << 1) ^ 0x1021) & 0xFFFF if crc & 0x8000 else (crc << 1) & 0xFFFF
    return crc


def msg(mtype: int, seq: int, payload: bytes, flags: int = 0) -> bytes:
    head = struct.pack(">2sBBHH", b"\xa5\x5a", mtype, flags, seq, len(payload)) + payload
    return head + struct.pack(">H", crc16(head))


CLIENT, SERVER = "10.0.0.1", "10.0.0.2"


def packet(seq: int, data: bytes, from_client=True, flags=None) -> bytes:
    if flags is None:
        flags = dpkt.tcp.TH_PUSH | dpkt.tcp.TH_ACK
    tcp = dpkt.tcp.TCP(sport=40000 if from_client else 9000, dport=9000 if from_client else 40000,
                       seq=seq, flags=flags, data=data)
    ip = dpkt.ip.IP(src=socket.inet_aton(CLIENT if from_client else SERVER),
                    dst=socket.inet_aton(SERVER if from_client else CLIENT),
                    p=dpkt.ip.IP_PROTO_TCP, ttl=64, data=tcp)
    ip.len = len(bytes(tcp)) + 20
    eth = dpkt.ethernet.Ethernet(src=b"\x02\x00\x00\x00\x00\x01" if from_client else b"\x02\x00\x00\x00\x00\x02",
                                 dst=b"\x02\x00\x00\x00\x00\x02" if from_client else b"\x02\x00\x00\x00\x00\x01",
                                 type=dpkt.ethernet.ETH_TYPE_IP, data=ip)
    return bytes(eth)


def write_pcap(path: Path, records) -> None:
    with open(path, "wb") as fh:
        writer = dpkt.pcap.Writer(fh, linktype=1)
        for ts, raw in records:
            writer.writepkt(raw, ts=ts)


SPEC = '''
from construct import *

def crc16(data: bytes) -> int:
    crc = 0xFFFF
    for byte in data:
        crc ^= byte << 8
        for _ in range(8):
            crc = ((crc << 1) ^ 0x1021) & 0xFFFF if crc & 0x8000 else (crc << 1) & 0xFFFF
    return crc

# 头部单独定义一次：既能解析，也能在 build 时按“当前字段值”重新序列化
HEADER = Struct(
    "magic"   / Const(b"\\xa5\\x5a"),
    "type"    / Int8ub,
    "flags"   / Int8ub,
    "seq"     / Int16ub,
    "length"  / Int16ub,
    "payload" / Bytes(this.length),
)

MSG = Struct(
    "head" / HEADER,
    # parse 时校验、build 时按当前 head 字节重算
    "crc"  / Checksum(Int16ub, crc16, lambda ctx: HEADER.build(ctx.head)),
)
'''


def phase_basic(base: Path) -> None:
    req = [msg(1, 1, b""), msg(2, 2, b"hello world, this is a longer payload"),
           msg(3, 3, bytes(range(32))), msg(2, 4, b"x" * 100), msg(1, 5, b"")]
    resp = [msg(3, 100, b"ok"), msg(2, 101, b"response payload here")]
    req_stream, resp_stream = b"".join(req), b"".join(resp)

    def split(stream, sizes):
        out, cursor = [], 0
        for size in sizes:
            if cursor >= len(stream):
                break
            out.append((cursor, stream[cursor: cursor + size])); cursor += size
        if cursor < len(stream):
            out.append((cursor, stream[cursor:]))
        return out

    req_segs = split(req_stream, [10, 25, 13, 40, 7])
    resp_segs = split(resp_stream, [8, 20])
    ordered = [req_segs[0], req_segs[1], req_segs[3], req_segs[2]] + req_segs[4:]
    ordered = [ordered[0], ordered[1], ordered[1]] + ordered[2:]

    records, ts = [], 1000.0
    for offset, seg in ordered:
        records.append((ts, packet(1000 + offset, seg))); ts += 0.001
    for offset, seg in resp_segs:
        records.append((ts, packet(5000 + offset, seg, from_client=False))); ts += 0.001
    write_pcap(base / "test.pcap", records)

    flows = base / "flows"
    run(["extract", "--pcap", base / "test.pcap", "--port", "9000", "--out", flows])
    manifest = json.loads((flows / "manifest.json").read_text())
    a2b = (flows / "flow01" / "a2b.bin").read_bytes()
    b2a = (flows / "flow01" / "b2a.bin").read_bytes()
    check("重组结果与原始流一致",
          (a2b == req_stream and b2a == resp_stream) or (a2b == resp_stream and b2a == req_stream),
          f"a2b={len(a2b)} b2a={len(b2a)}")
    stats = list(manifest["sessions"][0]["directions"].values())
    check("识别乱序与重传",
          max((s.get("out_of_order", 0) for s in stats), default=0) >= 1
          and max((s.get("retransmits", 0) for s in stats), default=0) >= 1, "")

    msgs = base / "msgs"
    run(["segment", "--dir", flows, "--frame", "auto", "--out", msgs])
    frames = json.loads((msgs / "frames.json").read_text())
    check("自动切分出报文", min(v["messages"] for v in frames.values()) >= 2,
          f"{[v['messages'] for v in frames.values()]}")

    best = max(frames.items(), key=lambda kv: kv[1]["messages"])[0]
    target = msgs / Path(best).parent / Path(best).stem
    hints = json.loads(run(["hints", "--dir", target, "--json"]).stdout)
    lens = hints.get("length_candidates") or []
    check("识别长度字段 offset=6 2B BE",
          any(c["offset"] == 6 and c["size"] == 2 and c["endian"] == "big" and c["mode"] == "payload" for c in lens), "")
    check("识别 CRC16-CCITT 尾部",
          any(c["algorithm"] == "crc16-ccitt" for c in (hints.get("checksum_candidates") or [])), "")
    check("聚类出报文类型", len(hints.get("types") or []) >= 2, "")

    spec = base / "spec.py"
    spec.write_text(SPEC, encoding="utf-8")
    proc = run(["verify", "--spec", spec, "--dir", target], expect_ok=False)
    check("Construct 往返逐字节一致（含 CRC 重算）", proc.returncode == 0,
          proc.stdout.strip().splitlines()[0] if proc.stdout else "")


def phase_integrity(base: Path) -> None:
    stream = b"".join(msg(2, i, bytes([65 + i]) * 8) for i in range(4))
    segs = [stream[i:i + 10] for i in range(0, len(stream), 10)]
    records, ts, offset = [], 2000.0, 0
    for index, seg in enumerate(segs):
        if index == 1:
            offset += len(seg); continue
        records.append((ts, packet(7000 + offset, seg))); ts += 0.001
        offset += len(seg)
    write_pcap(base / "gap.pcap", records)

    flows = base / "gapflows"
    run(["extract", "--pcap", base / "gap.pcap", "--port", "9000", "--out", flows])
    meta = json.loads((flows / "flow01" / "a2b.meta.json").read_text())
    check("缺口被记录", meta["gaps"] >= 1, f"gaps={meta['gaps']}")

    msgs = base / "gapmsgs"
    run(["segment", "--dir", flows, "--frame", "length:6:2:be:payload:2", "--out", msgs])
    quality = json.loads((msgs / "flow01" / "a2b" / "quality.json").read_text())
    check("受影响报文被标不完整", any(q["incomplete"] for q in quality),
          f"{sum(1 for q in quality if q['incomplete'])}/{len(quality)}")
    hints = json.loads(run(["hints", "--dir", msgs / "flow01" / "a2b", "--json"]).stdout)
    check("hints 默认跳过不完整样本", hints["skipped_incomplete"] >= 1,
          f"用 {hints['samples']} 条，跳 {hints['skipped_incomplete']} 条")

    # 从上层目录递归分析时，也要读到子目录的 quality.json
    hints_up = json.loads(run(["hints", "--dir", msgs, "--json"]).stdout)
    check("递归分析仍识别不完整样本", hints_up["skipped_incomplete"] >= 1,
          f"跳 {hints_up['skipped_incomplete']} 条")


def phase_lifecycle(base: Path) -> None:
    records, ts = [], 3000.0
    syn = dpkt.tcp.TH_SYN
    fin = dpkt.tcp.TH_FIN | dpkt.tcp.TH_ACK
    records.append((ts, packet(1000, b"", flags=syn))); ts += 0.001
    records.append((ts, packet(1000, b"", flags=syn))); ts += 0.001          # SYN 重传
    records.append((ts, packet(1001, msg(1, 1, b"")))); ts += 0.001
    records.append((ts, packet(1001 + len(msg(1, 1, b"")), b"", flags=fin))); ts += 0.001
    records.append((ts, packet(5000, msg(3, 2, b"reply"), from_client=False))); ts += 0.001  # 半关闭后对端仍发
    write_pcap(base / "life.pcap", records)

    flows = base / "lifeflows"
    run(["extract", "--pcap", base / "life.pcap", "--port", "9000", "--out", flows])
    manifest = json.loads((flows / "manifest.json").read_text())
    with_data = [s for s in manifest["sessions"] if s["directions"]]
    check("SYN 重传与半关闭不拆成新连接", len(with_data) == 1, f"会话={len(with_data)}")
    dirs = with_data[0]["directions"] if with_data else {}
    check("半关闭后对端数据仍在同一流", "b2a" in dirs or "a2b" in dirs and len(dirs) == 2, f"方向={list(dirs)}")


def phase_late_and_wrap(base: Path) -> None:
    head = msg(1, 1, b"abcdefgh")
    tail = msg(2, 2, b"ijklmnop")
    # 先到后段，再到前段
    records = [(4001.0, packet(1100 + len(tail), tail)), (4000.0, packet(1100, head))]
    write_pcap(base / "late.pcap", records)
    flows = base / "lateflows"
    run(["extract", "--pcap", base / "late.pcap", "--port", "9000", "--out", flows])
    got = (flows / "flow01" / "a2b.bin").read_bytes()
    meta = json.loads((flows / "flow01" / "a2b.meta.json").read_text())
    check("迟到的前段不被丢弃", got == head + tail and meta["gaps"] == 0,
          f"{len(got)} 字节 gaps={meta['gaps']} dropped={meta['dropped_before_base']}")

    # 真跨 2^32：首段跨过边界，且先收到回绕后的那一段
    start = 0x100000000 - 10
    first = msg(1, 1, b"12345678901234567890")      # 20 字节，跨边界
    second = msg(2, 2, b"after-wrap")
    second_seq = (start + len(first)) % 0x100000000
    records = [(5001.0, packet(second_seq, second)),
               (5000.0, packet(start, first))]
    write_pcap(base / "wrap.pcap", records)
    flows = base / "wrapflows"
    run(["extract", "--pcap", base / "wrap.pcap", "--port", "9000", "--out", flows])
    got = (flows / "flow01" / "a2b.bin").read_bytes()
    meta = json.loads((flows / "flow01" / "a2b.meta.json").read_text())
    check("序号真跨 2^32 仍按顺序拼好", got == first + second and meta["gaps"] == 0,
          f"{len(got)} 字节 gaps={meta['gaps']}")


def phase_outputs(base: Path) -> None:
    payload = b"\x00" * 5
    stream_dir = base / "zerostream"; stream_dir.mkdir(parents=True, exist_ok=True)
    (stream_dir / "s.bin").write_bytes(payload)
    out = base / "zeromsgs"
    run(["segment", "--dir", stream_dir, "--frame", "length:0:1:be:payload", "--out", out])
    count = json.loads((out / "frames.json").read_text())[str(Path("s.bin"))]["messages"]
    check("零载荷帧不被丢弃", count == 5, f"切出 {count} 帧")
    again = run(["segment", "--dir", stream_dir, "--frame", "length:0:1:be:payload", "--out", out],
                expect_ok=False)
    check("非空输出目录默认拒绝", again.returncode != 0, "")

    # --force 后旧样本不能混入：先 5 条，再切 2 条
    full = b"".join(msg(1, i, b"") for i in range(5))
    (stream_dir / "t.bin").write_bytes(full)
    out2 = base / "forcetest"
    run(["segment", "--dir", stream_dir, "--frame", "length:6:2:be:payload:2", "--out", out2])
    before = len(list((out2 / "t").glob("*.bin")))
    (stream_dir / "t.bin").write_bytes(full[:len(msg(1, 0, b"")) * 2])
    run(["segment", "--dir", stream_dir, "--frame", "length:6:2:be:payload:2", "--out", out2, "--force"])
    after_files = sorted(p.name for p in (out2 / "t").glob("*.bin"))
    hints = json.loads(run(["hints", "--dir", out2 / "t", "--json"]).stdout)
    check("--force 后旧样本不参与分析", hints["samples"] == 2,
          f"目录里 {len(after_files)} 个文件，分析 {hints['samples']} 条（之前 {before} 条）")

    # remainder.bin
    stream_dir2 = base / "remstream"; stream_dir2.mkdir(parents=True, exist_ok=True)
    (stream_dir2 / "r.bin").write_bytes(msg(1, 1, b"") + msg(1, 2, b"") + b"\xde\xad")
    out3 = base / "remmsgs"
    run(["segment", "--dir", stream_dir2, "--frame", "length:6:2:be:payload:2", "--out", out3])
    rem = out3 / "r" / "remainder.bin"
    check("尾部残留写成 remainder.bin", rem.exists() and rem.read_bytes() == b"\xde\xad",
          f"{rem.stat().st_size if rem.exists() else 0} 字节")


def phase_conflicts(base: Path) -> None:
    records = [(6000.0, packet(9000, b"AAAA")), (6001.0, packet(9000, b"BBBB"))]
    write_pcap(base / "conflict.pcap", records)
    flows = base / "conflictflows"
    run(["extract", "--pcap", base / "conflict.pcap", "--port", "9000", "--out", flows])
    meta = json.loads((flows / "flow01" / "a2b.meta.json").read_text())
    check("重传冲突被计数", meta["conflicts"] > 0, f"conflicts={meta['conflicts']}")

    msgs = base / "conflictmsgs"
    run(["segment", "--dir", flows, "--frame", "packet", "--out", msgs])
    quality = json.loads((msgs / "flow01" / "a2b" / "quality.json").read_text())
    check("有冲突的流整体标不完整", all(q["incomplete"] for q in quality),
          f"{sum(1 for q in quality if q['incomplete'])}/{len(quality)}")


def phase_crc(base: Path) -> None:
    """parse 应拒绝坏 CRC；改字段后 build 应重算出正确 CRC。"""
    import importlib.util
    spec_path = base / "spec.py"
    spec = importlib.util.spec_from_file_location("crcspec", spec_path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    MSG = module.MSG

    good = msg(2, 7, b"payload")
    bad = good[:-1] + bytes([good[-1] ^ 0xFF])          # 故意改坏 CRC
    try:
        MSG.parse(bad)
        rejected = False
    except Exception:
        rejected = True
    check("坏 CRC 在 parse 阶段被拒绝", rejected, "")

    obj = MSG.parse(good)
    obj.head.type = 9                              # 改字段后再 build
    rebuilt = MSG.build(obj)
    recomputed = crc16(rebuilt[:-2]) == int.from_bytes(rebuilt[-2:], "big")
    changed = rebuilt[:-2] != good[:-2]
    check("改字段后 build 会重算 CRC", recomputed and changed,
          f"crc={rebuilt[-2:].hex()} 期望={crc16(rebuilt[:-2]):04x}")

def phase_relative(base: Path) -> None:
    """在目录里用相对路径调用（skill 文档就是这种写法）。"""
    req = b"".join(msg(1, i, b"x") for i in range(3))
    records, ts = [], 7000.0
    for offset, chunk in [(0, req[:4]), (4, req[4:])]:
        records.append((ts, packet(20000 + offset, chunk))); ts += 0.001
    write_pcap(base / "rel.pcap", records)
    run(["extract", "--pcap", base / "rel.pcap", "--port", "9000", "--out", base / "relflows"])
    run(["segment", "--dir", base / "relflows", "--frame", "auto", "--out", base / "relmsgs"])

    proc = subprocess.run([sys.executable, str(CLI), "hints", "--dir", "relmsgs/flow01/a2b", "--json"],
                          capture_output=True, text=True, cwd=str(base))
    ok = proc.returncode == 0
    detail = ""
    if ok:
        try:
            detail = f"samples={json.loads(proc.stdout)['samples']}"
        except Exception:
            ok, detail = False, "输出不是 JSON"
    else:
        detail = (proc.stderr or "").strip().splitlines()[-1][:80]
    check("相对目录调用不报错", ok, detail)


def phase_stale_spool(base: Path) -> None:
    """上次失败遗留的暂存不能被复用，否则新旧数据会混在一起。"""
    req = b"".join(msg(2, i, b"payload") for i in range(3))
    write_pcap(base / "spool.pcap", [(8000.0, packet(30000, req))])
    out = base / "spoolout"

    leftover = out / ".spool-dead-1"
    leftover.mkdir(parents=True, exist_ok=True)
    (leftover / "0-a2b.bin").write_bytes(b"\x00" * 12 + b"GARBAGE" * 4)

    run(["extract", "--pcap", base / "spool.pcap", "--port", "9000", "--out", out, "--force"])
    got = (out / "flow01" / "a2b.bin").read_bytes()
    check("遗留暂存不污染新运行", got == req, f"{len(got)} 字节，期望 {len(req)}")
    leftovers = [d.name for d in out.glob(".spool-*") if d.is_dir()]
    check("本次暂存已清理（旧的不动）", leftovers == [".spool-dead-1"],
          f"剩余 {leftovers}")


def phase_list_isolation(base: Path) -> None:
    """segment 只切 extract 清单里的流；中间目录分析只认同层清单。"""
    req = b"".join(msg(1, i, b"") for i in range(4))
    write_pcap(base / "iso.pcap", [(9000.0, packet(40000, req))])
    flows = base / "isoflows"
    run(["extract", "--pcap", base / "iso.pcap", "--port", "9000", "--out", flows])
    (flows / "flow01" / "zzz.bin").write_bytes(b"STALE" * 10)

    msgs = base / "isomsgs"
    run(["segment", "--dir", flows, "--frame", "auto", "--out", msgs])
    frames = json.loads((msgs / "frames.json").read_text())
    check("segment 忽略未登记文件", all("zzz" not in name for name in frames), f"处理了 {list(frames)}")

    stale = msgs / "flow01" / "a2b" / "9999.bin"
    stale.write_bytes(msg(9, 9, b"stale"))
    hints = json.loads(run(["hints", "--dir", msgs / "flow01", "--json"]).stdout)
    check("中间目录按清单读取", hints["samples"] == 4, f"samples={hints['samples']}（不应含 9999.bin）")


def phase_limits(base: Path) -> None:
    """连接上限要可观测；非法切分参数要拒绝。"""
    records, ts = [], 10000.0
    for i in range(6):
        seq = 50000 + i * 1000
        records.append((ts, packet(seq, b"", flags=dpkt.tcp.TH_SYN, from_client=True)))
        ts += 0.001
        records.append((ts, packet(seq + 1, msg(1, i, b"abc"))))
        ts += 0.001
    write_pcap(base / "many.pcap", records)

    env = dict(os.environ, PROTO_MAX_INSTANCES="3")
    proc = subprocess.run([sys.executable, str(CLI), "extract", "--pcap", str(base / "many.pcap"),
                           "--port", "9000", "--out", str(base / "manyflows")],
                          capture_output=True, text=True, env=env)
    ok = proc.returncode == 0
    manifest = json.loads((base / "manyflows" / "manifest.json").read_text()) if ok else {}
    check("连接上限可触发且不再中断", ok and manifest.get("instances_truncated") is True,
          f"会话={len(manifest.get('sessions', []))} truncated={manifest.get('instances_truncated')}")

    stream_dir = base / "badframe"; stream_dir.mkdir(parents=True, exist_ok=True)
    (stream_dir / "x.bin").write_bytes(b"\x01\x02\x03\x04")
    bad = run(["segment", "--dir", stream_dir, "--frame", "length:0:0:be:payload", "--out", base / "badout"],
              expect_ok=False)
    check("非法切分参数被拒绝", bad.returncode != 0, (bad.stderr or "").strip().splitlines()[-1][:60])

def phase_budget(base: Path) -> None:
    """切分与分析都要有预算，并且明确报告截断。"""
    payload = b"\x00" * 200                       # 200 个 1 字节零载荷帧
    stream_dir = base / "budgetstream"; stream_dir.mkdir(parents=True, exist_ok=True)
    (stream_dir / "s.bin").write_bytes(payload)

    env = dict(os.environ, PROTO_MAX_MESSAGES="10")
    proc = subprocess.run([sys.executable, str(CLI), "segment", "--dir", str(stream_dir),
                           "--frame", "length:0:1:be:payload", "--out", str(base / "budgetout")],
                          capture_output=True, text=True, env=env)
    frames = json.loads((base / "budgetout" / "frames.json").read_text()) if proc.returncode == 0 else {}
    info = frames.get(str(Path("s.bin")), {})
    check("报文数上限生效", info.get("messages") == 10 and info.get("messages_truncated") is True,
          f"messages={info.get('messages')} truncated={info.get('messages_truncated')}")
    rem = base / "budgetout" / "s" / "remainder.bin"
    check("超限部分落成 remainder", rem.exists() and rem.stat().st_size == 190,
          f"{rem.stat().st_size if rem.exists() else 0} 字节")

    many = base / "manyhints"; many.mkdir(parents=True, exist_ok=True)
    for i in range(3):
        (many / f"{i+1:04d}.bin").write_bytes(bytes(range(64)))
    env2 = dict(os.environ, PROTO_MAX_ANALYZE_OFFSETS="16")
    proc2 = subprocess.run([sys.executable, str(CLI), "hints", "--dir", str(many), "--json"],
                           capture_output=True, text=True, env=env2)
    hints = json.loads(proc2.stdout) if proc2.returncode == 0 else {}
    check("逐字节分析有上限", hints.get("analysis_truncated") is True and hints.get("analyzed_offsets") == 16,
          f"analyzed_offsets={hints.get('analyzed_offsets')}")


def phase_manifest_authority(base: Path) -> None:
    """只认最近一份清单：废弃方向/中间目录都不能把旧文件带回来。"""
    flows = base / "authflows"; (flows / "flow01").mkdir(parents=True, exist_ok=True)
    good = msg(1, 1, b"good")
    (flows / "flow01" / "a2b.bin").write_bytes(good)
    (flows / "flow01" / "b2a.bin").write_bytes(msg(2, 2, b"stale-direction"))
    (flows / "outputs.json").write_text(json.dumps(["flow01/a2b.bin"]))

    out = base / "authmsgs"
    proc = subprocess.run([sys.executable, str(CLI), "segment", "--dir", str(flows / "flow01"),
                           "--frame", "auto", "--out", str(out)], capture_output=True, text=True)
    frames = json.loads((out / "frames.json").read_text()) if proc.returncode == 0 else {}
    check("中间目录按祖先清单过滤", list(frames) == ["a2b.bin"], f"处理了 {list(frames)}")

    msgs = base / "authmsgs2"
    for direction, count in (("a2b", 2), ("b2a", 2)):
        d = msgs / "flow01" / direction
        d.mkdir(parents=True, exist_ok=True)
        names = []
        for i in range(1, count + 1):
            name = f"{i:04d}.bin"
            (d / name).write_bytes(msg(1, i, b"x"))
            names.append(name)
        (d / "outputs.json").write_text(json.dumps(names))
    # 根清单只授权 a2b；b2a 是上一轮遗留
    (msgs / "outputs.json").write_text(json.dumps([f"flow01/a2b/{i:04d}.bin" for i in range(1, 3)]))

    hints = json.loads(run(["hints", "--dir", msgs, "--json"]).stdout)
    check("废弃方向不再计入", hints["samples"] == 2, f"samples={hints['samples']}（不应含 b2a）")

def phase_manifest_leaf(base: Path) -> None:
    """直接对一个已废弃的叶目录调用，也不能信任它自己的旧清单。"""
    msgs = base / "leafmsgs"
    a2b = msgs / "flow01" / "a2b"
    b2a = msgs / "flow01" / "b2a"
    for d in (a2b, b2a):
        d.mkdir(parents=True, exist_ok=True)
    (a2b / "0001.bin").write_bytes(msg(1, 1, b"current"))
    (b2a / "0001.bin").write_bytes(msg(2, 2, b"stale"))
    # 当前运行根只授权 a2b
    proto_helpers = base / "helpers.py"
    (msgs / "outputs.json").write_text(json.dumps(
        {"run": "current", "root": str(msgs.resolve()), "files": ["flow01/a2b/0001.bin"]}))
    # 叶目录残留的旧格式清单
    (b2a / "outputs.json").write_text(json.dumps(["0001.bin"]))
    (a2b / "outputs.json").write_text(json.dumps(["0001.bin"]))

    proc = subprocess.run([sys.executable, str(CLI), "hints", "--dir", str(b2a), "--json"],
                          capture_output=True, text=True)
    leaked = proc.returncode == 0 and "stale" in (proc.stdout or "")
    check("废弃叶目录不被信任", proc.returncode != 0 and not leaked,
          (proc.stderr or "").strip().splitlines()[-1][:70] if proc.stderr else f"rc={proc.returncode}")

    proc2 = subprocess.run([sys.executable, str(CLI), "hints", "--dir", str(a2b), "--json"],
                           capture_output=True, text=True)
    ok = proc2.returncode == 0 and json.loads(proc2.stdout)["samples"] == 1
    check("当前叶目录仍可分析", ok, f"rc={proc2.returncode}")


def phase_verify_budget(base: Path) -> None:
    """预算导致未验证时，verify 不能报成全部通过。"""
    samples = base / "vsamples"; samples.mkdir(parents=True, exist_ok=True)
    good = msg(1, 1, b"ok")
    (samples / "0001.bin").write_bytes(good)
    (samples / "0002.bin").write_bytes(good)
    spec = base / "vspec.py"
    spec.write_text(SPEC, encoding="utf-8")

    env = dict(os.environ, PROTO_MAX_SAMPLE_BYTES=str(len(good)))   # 只够装一条
    out_json = base / "verify.json"
    proc = subprocess.run([sys.executable, str(CLI), "verify", "--spec", str(spec),
                           "--dir", str(samples), "--json", str(out_json)],
                          capture_output=True, text=True, env=env)
    report = json.loads(out_json.read_text()) if out_json.exists() else {}
    check("预算跳过时不算全量成功",
          proc.returncode != 0 and report.get("skipped_budget") == 1 and report.get("complete") is False,
          f"rc={proc.returncode} skipped_budget={report.get('skipped_budget')} complete={report.get('complete')}")
    check("成功/部分都会写 json", out_json.exists(), f"{out_json.name}")

def phase_nested_output(base: Path) -> None:
    """输出目录嵌在输入目录里（flows/msgs）：不能被上层原始流清单压过。"""
    req = b"".join(msg(1, i, b"payload") for i in range(3))
    write_pcap(base / "nested.pcap", [(12000.0, packet(60000, req))])
    flows = base / "nflows"
    run(["extract", "--pcap", base / "nested.pcap", "--port", "9000", "--out", flows])

    nested = flows / "msgs"
    proc = subprocess.run([sys.executable, str(CLI), "segment", "--dir", str(flows),
                           "--frame", "auto", "--out", str(nested)],
                          capture_output=True, text=True)
    ok_seg = proc.returncode == 0
    hints = subprocess.run([sys.executable, str(CLI), "hints", "--dir", str(nested), "--json"],
                           capture_output=True, text=True)
    ok_read = hints.returncode == 0
    count = json.loads(hints.stdout)["samples"] if ok_read else 0
    check("嵌套输出仍可读", ok_seg and ok_read and count == 3,
          f"segment={proc.returncode} hints={hints.returncode} samples={count}")

    leaf = nested / "flow01" / "a2b"
    hints2 = subprocess.run([sys.executable, str(CLI), "hints", "--dir", str(leaf), "--json"],
                            capture_output=True, text=True)
    count2 = json.loads(hints2.stdout)["samples"] if hints2.returncode == 0 else 0
    check("嵌套叶目录仍可读", hints2.returncode == 0 and count2 == 3, f"samples={count2}")

    # 在旧运行目录里新建独立产出目录（没有上下游关系），应使用自己的清单
    independent = flows / "extra"
    independent.mkdir(parents=True, exist_ok=True)
    (independent / "0001.bin").write_bytes(msg(1, 1, b"independent"))
    (independent / "outputs.json").write_text(json.dumps(
        {"run": "indep-1", "root": str(independent.resolve()), "inputs": [],
         "files": ["0001.bin"]}))
    hints3 = subprocess.run([sys.executable, str(CLI), "hints", "--dir", str(independent), "--json"],
                            capture_output=True, text=True)
    count3 = json.loads(hints3.stdout)["samples"] if hints3.returncode == 0 else 0
    check("独立产出目录用自身清单", hints3.returncode == 0 and count3 == 1, f"samples={count3}")

def phase_real_two_pass(base: Path) -> None:
    """真实两次 segment：第二次只留一个方向，旧方向叶目录不能被重新读出。"""
    req = b"".join(msg(1, i, b"req") for i in range(2))
    resp = b"".join(msg(2, i, b"resp") for i in range(2))
    records = [(16000.0, packet(70000, req)),
               (16001.0, packet(80000, resp, from_client=False))]
    write_pcap(base / "twopass.pcap", records)

    flows = base / "tpflows"
    run(["extract", "--pcap", base / "twopass.pcap", "--port", "9000", "--out", flows])
    manifest = json.loads((flows / "manifest.json").read_text())
    dirs = list(manifest["sessions"][0]["directions"])
    check("测试数据含双向", len(dirs) == 2, f"方向={dirs}")

    msgs = base / "tpmsgs"
    run(["segment", "--dir", flows, "--frame", "auto", "--out", msgs])
    first = json.loads((msgs / "frames.json").read_text())
    check("第一次切出双向", len(first) == 2, f"{list(first)}")

    # 模拟第二次 extract --force 只产出 a2b：重写输入清单，只授权 a2b 流
    (flows / "outputs.json").write_text(json.dumps(
        {"run": "second-input", "root": str(flows.resolve()), "inputs": [], "files": ["flow01/a2b.bin"]}))
    run(["segment", "--dir", flows, "--frame", "auto", "--out", msgs, "--force"])
    second = json.loads((msgs / "frames.json").read_text())
    check("第二次只切一个方向", list(second) == ["flow01/a2b.bin"], f"{list(second)}")

    root_read = subprocess.run([sys.executable, str(CLI), "hints", "--dir", str(msgs), "--json"],
                               capture_output=True, text=True)
    root_count = json.loads(root_read.stdout)["samples"] if root_read.returncode == 0 else 0
    check("从根读取只含当前方向", root_read.returncode == 0 and root_count == 2, f"samples={root_count}")

    stale_leaf = msgs / "flow01" / "b2a"
    stale_read = subprocess.run([sys.executable, str(CLI), "hints", "--dir", str(stale_leaf), "--json"],
                                capture_output=True, text=True)
    check("废弃叶目录不被重新读出", stale_read.returncode != 0,
          (stale_read.stderr or "").strip().splitlines()[-1][:60] if stale_read.stderr else f"rc={stale_read.returncode}")

    live_leaf = msgs / "flow01" / "a2b"
    live_read = subprocess.run([sys.executable, str(CLI), "hints", "--dir", str(live_leaf), "--json"],
                               capture_output=True, text=True)
    live_count = json.loads(live_read.stdout)["samples"] if live_read.returncode == 0 else 0
    check("当前方向叶目录可读", live_read.returncode == 0 and live_count == 2, f"samples={live_count}")

def phase_fragments(base: Path) -> None:
    """IP 分片必须被标出来，不能把首片当完整报文。"""
    payload = msg(1, 1, b"x" * 120)
    tcp = dpkt.tcp.TCP(sport=50000, dport=9000, seq=100, flags=dpkt.tcp.TH_PUSH | dpkt.tcp.TH_ACK,
                       data=payload)
    first, second = payload[:80], payload[80:]
    tcp_first = dpkt.tcp.TCP(sport=50000, dport=9000, seq=100,
                             flags=dpkt.tcp.TH_PUSH | dpkt.tcp.TH_ACK, data=first)
    ip1 = dpkt.ip.IP(src=socket.inet_aton('10.1.0.1'), dst=socket.inet_aton('10.1.0.2'),
                     p=dpkt.ip.IP_PROTO_TCP, ttl=64, id=4242, data=tcp_first)
    ip1.mf = 1                      # more fragments
    ip1.len = len(bytes(ip1))
    ip2 = dpkt.ip.IP(src=socket.inet_aton('10.1.0.1'), dst=socket.inet_aton('10.1.0.2'),
                     p=dpkt.ip.IP_PROTO_TCP, ttl=64, id=4242, data=second)
    ip2.offset = (20 + len(first)) // 8   # 以 8 字节为单位
    ip2.len = len(bytes(ip2))
    eth = lambda ip: dpkt.ethernet.Ethernet(src=b'\x02\x00\x00\x00\x00\x01',
                                            dst=b'\x02\x00\x00\x00\x00\x02',
                                            type=dpkt.ethernet.ETH_TYPE_IP, data=ip)
    write_pcap(base / "frag.pcap", [(3000.0, bytes(eth(ip1))), (3000.1, bytes(eth(ip2)))])

    flows = base / "fragflows"
    run(["extract", "--pcap", base / "frag.pcap", "--port", "9000", "--out", flows])
    manifest = json.loads((flows / "manifest.json").read_text())
    direction = next(iter(manifest["sessions"][0]["directions"].values()))
    check("IP 分片被标记", direction.get("ip_fragmented") is True and direction.get("truncated") is True,
          f"fragmented={direction.get('ip_fragmented')}")

    msgs = base / "fragmsgs"
    run(["segment", "--dir", flows, "--frame", "auto", "--out", msgs])
    quality = json.loads((msgs / "flow01" / "a2b" / "quality.json").read_text())
    reasons = " ".join(quality[0]["reasons"] if quality else [])
    check("分片样本标为不完整", bool(quality) and quality[0]["incomplete"] and "分片" in reasons, reasons[:40])


def phase_stale_quality(base: Path) -> None:
    """废弃方向里损坏的 quality.json 不该阻塞当前运行。"""
    msgs = base / "staleq"
    live = msgs / "flow01" / "a2b"
    dead = msgs / "flow01" / "b2a"
    live.mkdir(parents=True, exist_ok=True)
    dead.mkdir(parents=True, exist_ok=True)
    (live / "0001.bin").write_bytes(msg(1, 1, b"live"))
    (dead / "0001.bin").write_bytes(msg(2, 2, b"dead"))
    (live / "quality.json").write_text(json.dumps([{"file": "0001.bin", "incomplete": False, "reasons": []}]))
    (dead / "quality.json").write_text("{ 这不是 JSON")
    (msgs / "outputs.json").write_text(json.dumps(
        {"run": "cur", "root": str(msgs.resolve()), "inputs": [], "files": ["flow01/a2b/0001.bin"]}))

    proc = subprocess.run([sys.executable, str(CLI), "hints", "--dir", str(msgs), "--json"],
                          capture_output=True, text=True)
    ok = proc.returncode == 0 and json.loads(proc.stdout or '{"samples":0}')["samples"] == 1
    check("废弃坏质量文件不阻塞", ok,
          (proc.stderr or "").strip().splitlines()[-1][:60] if proc.returncode else "samples ok")

def main() -> int:
    with tempfile.TemporaryDirectory() as tmp:
        base = Path(tmp)
        phase_basic(base)
        phase_integrity(base)
        phase_lifecycle(base)
        phase_late_and_wrap(base)
        phase_outputs(base)
        phase_conflicts(base)
        phase_crc(base)
        phase_relative(base)
        phase_stale_spool(base)
        phase_list_isolation(base)
        phase_limits(base)
        phase_budget(base)
        phase_manifest_authority(base)
        phase_manifest_leaf(base)
        phase_verify_budget(base)
        phase_nested_output(base)
        phase_real_two_pass(base)
        phase_fragments(base)
        phase_stale_quality(base)
    print(f"\n结果: {PASSED} 通过 / {FAILED} 失败")
    return 0 if FAILED == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
