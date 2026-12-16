"""ISS-181 S3（PLAN-025-v4-S3 D5、D7）：后端读 OGG/Opus 的结构、检查、按包截取，都不解码。

素材：tests/assets/s3_tone_3s.ogg 是浏览器（WebCodecs，Chrome 153）编出的 3 秒 440 Hz 音调，24 kbps，pre-skip 312（小验证 V2 的做法）；
vco/assets/asr_probe.ogg 是识别“测试连接”样本 asr_probe.wav 的 Opus 版（34610 个 16 kHz 样本）。
截取后的声音是否与原声音逐样本对齐，小验证 V5 已用 ffmpeg 解码核对（spikes/iss181-s3/out/trimmed/v5.json）；这里核对结构与长度的算法。
"""

from __future__ import annotations

import struct
from pathlib import Path

import pytest

from vco.domain import ogg

TONE = (Path(__file__).parent / "assets" / "s3_tone_3s.ogg").read_bytes()
PROBE = (Path(__file__).resolve().parents[1] / "vco" / "assets" / "asr_probe.ogg").read_bytes()


def test_parse_browser_file():
    o = ogg.parse(TONE)
    assert (o.channels, o.input_rate, o.pre_skip) == (1, 16000, 312)
    assert o.samples_16k == 48_000
    assert len(o.packets) == 151  # 20 毫秒一包：312 + 48000 × 3 = 144312 个 48 kHz 样本 → 151 包
    assert all(ogg.packet_samples(p) == 960 for p in o.packets)
    assert ogg.parse(PROBE).samples_16k == 34_610


def test_packet_samples_from_toc():
    # RFC 6716 3.1：配置号决定每帧时长，最后两位决定帧数
    assert ogg.packet_samples(bytes([(18 << 3) | 0])) == 480  # CELT 10 毫秒，1 帧
    assert ogg.packet_samples(bytes([(31 << 3) | 1, 0])) == 1920  # CELT 20 毫秒，2 帧
    assert ogg.packet_samples(bytes([(1 << 3) | 3, 3])) == 2880  # SILK 20 毫秒，3 帧
    assert ogg.packet_samples(bytes([(3 << 3) | 0])) == 2880  # SILK 60 毫秒
    with pytest.raises(ValueError):
        ogg.packet_samples(b"")
    with pytest.raises(ValueError):
        ogg.packet_samples(bytes([(31 << 3) | 3, 0]))  # 0 帧


@pytest.mark.parametrize(
    "corrupt",
    [
        lambda b: b"XggS" + b[4:],  # 不是 OGG
        lambda b: b[:30] + bytes([b[30] ^ 0xFF]) + b[31:],  # 校验值不符
        lambda b: b[: len(b) - 7],  # 截断
        lambda b: b"",
    ],
)
def test_parse_rejects_bad_structure(corrupt):
    with pytest.raises(ValueError):
        ogg.parse(corrupt(TONE))


def test_parse_rejects_stereo_and_garbage_tail():
    o = ogg.parse(TONE)
    head = bytearray(o.head)
    head[9] = 2
    with pytest.raises(ValueError):
        ogg.parse(ogg.mux(bytes(head), o.packets, o.samples_16k))
    with pytest.raises(ValueError):
        ogg.parse(TONE + b"junk")


def test_parse_rejects_length_beyond_packets():
    o = ogg.parse(TONE)
    with pytest.raises(ValueError):
        ogg.parse(ogg.mux(o.head, o.packets, o.samples_16k + 16_000))  # 声明比包里实际有的长 1 秒
    with pytest.raises(ValueError):
        ogg.parse(ogg.mux(o.head, o.packets + o.packets[:60], o.samples_16k))  # 末尾多出一大截没用的包


def test_mux_roundtrip():
    o = ogg.parse(TONE)
    again = ogg.parse(ogg.mux(o.head, o.packets, o.samples_16k))
    assert (again.packets, again.pre_skip, again.samples_16k) == (o.packets, o.pre_skip, o.samples_16k)


def test_granule_counts_from_zero():
    """OGG 页的位置从 0 数起（含开头要跳过的部分），末页 = pre-skip + 真实长度 × 3（小验证 V5 发现：从 pre-skip 起算时解码会短一截）"""
    data = ogg.mux(ogg.parse(TONE).head, ogg.parse(TONE).packets, 48_000)
    pages, o = [], 0
    while o < len(data):
        nseg = data[o + 26]
        size = 27 + nseg + sum(data[o + 27 : o + 27 + nseg])
        pages.append(struct.unpack_from("<q", data, o + 6)[0])
        o += size
    assert pages[0] == 0 and pages[1] == 0
    assert pages[2] == 50 * 960  # 第一页声音 50 包
    assert pages[-1] == 312 + 48_000 * 3


@pytest.mark.parametrize("drop,keep", [(16_480, 12_000), (0, 30_000), (1, 47_999), (47_000, 1_000), (5_000, 43_000)])
def test_trim(drop, keep):
    out, start = ogg.trim(TONE, drop, keep)
    o = ogg.parse(out)
    assert start == drop  # 截后声音从原声音的第 drop 个样本开始（按 pre-skip 精确去掉，不只到包的边界）
    assert o.samples_16k == keep
    assert o.pre_skip <= 65535
    total = sum(ogg.packet_samples(p) for p in o.packets)
    assert o.pre_skip + keep * 3 <= total < o.pre_skip + keep * 3 + 960  # 不多带整包
    if drop >= 4 * 320:
        assert o.pre_skip >= 4 * 960  # 开头留 80 毫秒预热


def test_trim_rejects_out_of_range():
    with pytest.raises(ValueError):
        ogg.trim(TONE, 40_000, 9_000)  # 超过末尾
    with pytest.raises(ValueError):
        ogg.trim(TONE, 0, 0)
    with pytest.raises(ValueError):
        ogg.trim(TONE, -1, 100)


def test_mux_splits_pages_by_lacing_values():
    """独立审查 L3：大包（≥ 255 字节占多个分段值）时每页分段值不超过 255，照样能读回、截取"""
    from tests import s3_audio as S3

    o = ogg.parse(S3.opus(16_000))
    big = [p[:1] + bytes(1274) for p in o.packets]  # 每包 1275 字节 = 6 个分段值；按 50 包一页会有 300 个（超过 255），要按分段值分页
    data = ogg.mux(o.head, big * 2, o.samples_16k * 2)
    again = ogg.parse(data)
    assert again.packets == big * 2
    out, start = ogg.trim(data, 3_200, 16_000)
    assert ogg.parse(out).samples_16k == 16_000 and start == 3_200



def _crc32_bitwise(b: bytes) -> int:
    """标准算法（逐位，最直白的写法）：多项式 0x04C11DB7、不反射、初值 0、结果不取反（RFC 3533）"""
    c = 0
    for x in b:
        c ^= x << 24
        for _ in range(8):
            c = ((c << 1) ^ 0x04C11DB7) & 0xFFFFFFFF if c & 0x80000000 else (c << 1) & 0xFFFFFFFF
    return c


def test_crc32_same_as_standard_algorithm():
    """PLAN-025-v4-S2b C6：快算法与逐位的标准算法逐个相同（随机数据、各种长度、真实素材的每一页）"""
    import random

    rng = random.Random(6)
    for n in [0, 1, 2, 3, 4, 27, 255, 256, 1000, 4096, 65307]:
        for _ in range(3):
            b = bytes(rng.randrange(256) for _ in range(n))
            assert ogg._crc32(b) == _crc32_bitwise(b)
    for data in (TONE, PROBE):
        o = 0
        while o < len(data):
            nseg = data[o + 26]
            size = 27 + nseg + sum(data[o + 27 : o + 27 + nseg])
            page = bytearray(data[o : o + size])
            want = struct.unpack_from("<I", page, 22)[0]
            page[22:26] = b"\0\0\0\0"
            assert ogg._crc32(bytes(page)) == _crc32_bitwise(bytes(page)) == want
            o += size
