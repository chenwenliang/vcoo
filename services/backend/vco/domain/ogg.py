"""说明书：docs/reference/modules.md 1.4（改这里时同步更新）。RFC 3533、7845、6716 3.1；只看结构、不解码（ISS-181 S3 D5、D7）。

截开头、截末尾的做法由小验证 V5 用 ffmpeg 解码核对过逐样本对齐。
"""

from __future__ import annotations

import struct
import zlib
from dataclasses import dataclass

RATE_RATIO = 3  # 48 kHz / 16 kHz
PREROLL = 4  # 截开头时保留的预热包数（80 毫秒，RFC 7845 建议）
SERIAL = 0x56434F31
PACKETS_PER_PAGE = 50
MAX_PRE_SKIP = 65535
MAX_PACKET = 1275 * 3 + 7  # RFC 6716：一帧最多 1275 字节，一包最多 120 毫秒

# RFC 6716 表 2：配置号 → 每帧样本数（48 kHz）
_FRAME = [480, 960, 1920, 2880] * 3 + [480, 960] * 2 + [120, 240, 480, 960] * 4


_REV8 = bytes(int(f"{i:08b}"[::-1], 2) for i in range(256))


def _crc32(b: bytes) -> int:
    """OGG 页校验（多项式 0x04C11DB7、不反射、初值 0、结果不取反）。借 zlib 的 CRC-32（同一多项式的反射版）：
    每字节位序反转后算、结果再整体反转，与标准算法相同（测试逐位核对），快约百倍（PLAN-025-v4-S2b C6）。"""
    r = zlib.crc32(b.translate(_REV8), 0xFFFFFFFF) ^ 0xFFFFFFFF
    return int(f"{r:032b}"[::-1], 2)


def packet_samples(p: bytes) -> int:
    if not p:
        raise ValueError("empty packet")
    toc = p[0]
    frame = _FRAME[toc >> 3]
    code = toc & 3
    if code == 0:
        n = 1
    elif code in (1, 2):
        n = 2
    else:
        if len(p) < 2:
            raise ValueError("bad packet")
        n = p[1] & 0x3F
    if n < 1 or frame * n > 5760:
        raise ValueError("bad packet")
    return frame * n


@dataclass(frozen=True)
class Opus:
    head: bytes
    tags: bytes
    packets: list[bytes]
    pre_skip: int
    channels: int
    input_rate: int
    samples_48k: int  # 真实声音长度（48 kHz），= 末页位置 − pre-skip

    @property
    def samples_16k(self) -> int:
        return self.samples_48k // RATE_RATIO


def parse(data: bytes) -> Opus:
    pkts: list[bytes] = []
    cur = b""
    o, seq, last_g, flags, first_serial = 0, 0, 0, 0, 0
    if not data:
        raise ValueError("empty")
    while o < len(data):
        if len(data) - o < 27 or data[o : o + 4] != b"OggS" or data[o + 4] != 0:
            raise ValueError("bad page")
        flags = data[o + 5]
        g, serial, pseq = struct.unpack_from("<qII", data, o + 6)
        nseg = data[o + 26]
        if len(data) - o < 27 + nseg:
            raise ValueError("truncated")
        lacing = data[o + 27 : o + 27 + nseg]
        size = 27 + nseg + sum(lacing)
        if len(data) - o < size:
            raise ValueError("truncated")
        page = bytearray(data[o : o + size])
        want = struct.unpack_from("<I", page, 22)[0]
        page[22:26] = b"\0\0\0\0"
        if _crc32(bytes(page)) != want:
            raise ValueError("bad crc")
        if seq == 0:
            first_serial = serial
            if not flags & 0x02:
                raise ValueError("no bos")
        elif serial != first_serial or flags & 0x02:
            raise ValueError("bad stream")
        if pseq != seq:
            raise ValueError("bad page sequence")
        if g >= 0:
            if g < last_g:
                raise ValueError("granule goes back")
            last_g = g
        p = o + 27 + nseg
        for L in lacing:
            cur += data[p : p + L]
            p += L
            if L < 255:
                pkts.append(cur)
                cur = b""
        seq += 1
        o += size
    if cur or not flags & 0x04:
        raise ValueError("no eos")
    if len(pkts) < 3:
        raise ValueError("no audio")
    head, tags, audio = pkts[0], pkts[1], pkts[2:]
    if len(head) < 19 or head[:8] != b"OpusHead" or head[8] != 1 or head[18] != 0:
        raise ValueError("bad head")
    if tags[:8] != b"OpusTags":
        raise ValueError("bad tags")
    channels = head[9]
    pre_skip, rate = struct.unpack_from("<HI", head, 10)
    if channels != 1:
        raise ValueError("not mono")
    if any(len(p) > MAX_PACKET for p in audio):
        raise ValueError("packet too large")
    total = sum(packet_samples(p) for p in audio)
    samples = last_g - pre_skip
    if samples <= 0 or samples % RATE_RATIO or last_g > total:
        raise ValueError("bad length")
    if total - last_g >= packet_samples(audio[-1]) + 960:
        raise ValueError("extra packets")  # 末尾最多多出编码器补齐的不到两包
    return Opus(head, tags, audio, pre_skip, channels, rate, samples)


def _page(packets: list[bytes], granule: int, seq: int, flags: int) -> bytes:
    lacing = []
    for p in packets:
        n = len(p)
        while n >= 255:
            lacing.append(255)
            n -= 255
        lacing.append(n)
    if len(lacing) > 255:
        raise ValueError("page too large")
    out = bytearray(b"OggS" + bytes([0, flags]) + struct.pack("<qII", granule, SERIAL, seq) + b"\0\0\0\0" + bytes([len(lacing)]) + bytes(lacing) + b"".join(packets))
    struct.pack_into("<I", out, 22, _crc32(bytes(out)))
    return bytes(out)


def _lacing(p: bytes) -> int:
    return len(p) // 255 + 1


def mux(head: bytes, packets: list[bytes], samples_16k: int, tags: bytes | None = None) -> bytes:
    """每页分段值不超过 255 个：大包占多个分段值（独立审查 L3）。"""
    pre = struct.unpack_from("<H", head, 10)[0]
    pages = [_page([head], 0, 0, 0x02), _page([tags or b"OpusTags" + struct.pack("<I", 3) + b"vco" + struct.pack("<I", 0)], 0, 1, 0)]
    groups: list[list[bytes]] = []
    for p in packets:
        if not groups or len(groups[-1]) >= PACKETS_PER_PAGE or sum(map(_lacing, groups[-1])) + _lacing(p) > 255:
            groups.append([])
        groups[-1].append(p)
    g = 0
    for i, grp in enumerate(groups):
        g += sum(packet_samples(p) for p in grp)
        last = i == len(groups) - 1
        pages.append(_page(grp, pre + samples_16k * RATE_RATIO if last else g, 2 + i, 0x04 if last else 0))
    return b"".join(pages)


def trim(data: bytes, drop_16k: int, keep_16k: int) -> tuple[bytes, int]:
    o = parse(data)
    if drop_16k < 0 or keep_16k <= 0 or drop_16k + keep_16k > o.samples_16k:
        raise ValueError("out of range")
    starts, t = [], 0
    for p in o.packets:
        starts.append(t)
        t += packet_samples(p)
    want = o.pre_skip + drop_16k * RATE_RATIO  # 原流里要开始输出的位置（48 kHz，含原 pre-skip）
    k = max(i for i, s in enumerate(starts) if s <= want)
    first = max(0, k - PREROLL)
    new_pre = want - starts[first]
    if new_pre > MAX_PRE_SKIP:
        raise ValueError("pre-skip too large")
    end = want + keep_16k * RATE_RATIO
    last = next((i for i, s in enumerate(starts) if s >= end), len(o.packets))
    head = bytearray(o.head)
    struct.pack_into("<H", head, 10, new_pre)
    return mux(bytes(head), o.packets[first:last], keep_16k, o.tags), (starts[first] + new_pre - o.pre_skip) // RATE_RATIO
