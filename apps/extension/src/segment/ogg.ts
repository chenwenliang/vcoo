/**
 * 说明书：docs/reference/modules.md 3.6（改这里时同步更新）；后端只看结构（vco/domain/ogg.py）。小验证（spikes/iss181-s3）：
 * WebCodecs 不能直接输出 OGG，只能自己封装；Chrome 给的 pre-skip 按 16 kHz 计，要换算成 48 kHz（不换算声音整体晚约 4 毫秒）；
 * 页的位置从 0 数起、含 pre-skip，否则解码长度会差 pre-skip 那么多。
 */
import { SAMPLE_RATE } from './rules';

const RATE_RATIO = 3; // 48 kHz / 16 kHz
const SERIAL = 0x56434f31;
const PER_PAGE = 50;

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let j = 0; j < 8; j++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
    t[i] = r >>> 0;
  }
  return t;
})();

function crc32(b: Uint8Array): number {
  let c = 0;
  for (let i = 0; i < b.length; i++) c = ((c << 8) ^ CRC[((c >>> 24) ^ b[i]) & 0xff]) >>> 0;
  return c >>> 0;
}

/** RFC 6716 3.1 */
export function packetSamples(p: Uint8Array): number {
  const frame = [480, 960, 1920, 2880, 480, 960, 1920, 2880, 480, 960, 1920, 2880, 480, 960, 480, 960, 120, 240, 480, 960, 120, 240, 480, 960, 120, 240, 480, 960, 120, 240, 480, 960][p[0] >> 3];
  const code = p[0] & 3;
  const n = code === 0 ? 1 : code === 3 ? p[1] & 0x3f : 2;
  return frame * n;
}

function page(packets: Uint8Array[], granule: number, seq: number, flags: number): Uint8Array {
  const lacing: number[] = [];
  for (const p of packets) {
    let n = p.length;
    while (n >= 255) {
      lacing.push(255);
      n -= 255;
    }
    lacing.push(n);
  }
  const body = packets.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(27 + lacing.length + body);
  const v = new DataView(out.buffer);
  out.set([0x4f, 0x67, 0x67, 0x53], 0);
  out[5] = flags;
  v.setBigInt64(6, BigInt(granule), true);
  v.setUint32(14, SERIAL, true);
  v.setUint32(18, seq, true);
  out[26] = lacing.length;
  out.set(lacing, 27);
  let o = 27 + lacing.length;
  for (const p of packets) {
    out.set(p, o);
    o += p.length;
  }
  v.setUint32(22, crc32(out), true);
  return out;
}

export function opusHead(preSkip48: number): Uint8Array {
  const h = new Uint8Array(19);
  const v = new DataView(h.buffer);
  h.set(new TextEncoder().encode('OpusHead'), 0);
  h[8] = 1;
  h[9] = 1;
  v.setUint16(10, preSkip48, true);
  v.setUint32(12, SAMPLE_RATE, true);
  return h;
}

const TAGS = (() => {
  const vendor = new TextEncoder().encode('vco');
  const t = new Uint8Array(8 + 4 + vendor.length + 4);
  t.set(new TextEncoder().encode('OpusTags'), 0);
  new DataView(t.buffer).setUint32(8, vendor.length, true);
  t.set(vendor, 12);
  return t;
})();

// Chrome（153 实测）按 16 kHz 写；以后若改按 48 kHz 写（大于 160），原样用；没给时按 libopus 16 kHz 的前瞻 104
export function preSkip48(encoderHead: Uint8Array | null): number {
  const raw = encoderHead && encoderHead.length >= 12 ? new DataView(encoderHead.buffer, encoderHead.byteOffset).getUint16(10, true) : 104;
  return raw > 160 ? raw : raw * RATE_RATIO;
}

export function muxOgg(preSkip: number, packets: Uint8Array[], samples16k: number): Uint8Array {
  const pages = [page([opusHead(preSkip)], 0, 0, 0x02), page([TAGS], 0, 1, 0)];
  let g = 0;
  for (let i = 0; i < packets.length; i += PER_PAGE) {
    const grp = packets.slice(i, i + PER_PAGE);
    for (const p of grp) g += packetSamples(p);
    const last = i + PER_PAGE >= packets.length;
    pages.push(page(grp, last ? preSkip + samples16k * RATE_RATIO : g, 2 + i / PER_PAGE, last ? 0x04 : 0));
  }
  const out = new Uint8Array(pages.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of pages) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function wav(pcm: Int16Array): Uint8Array {
  const out = new Uint8Array(44 + pcm.length * 2);
  const v = new DataView(out.buffer);
  const s = (o: number, t: string) => out.set(new TextEncoder().encode(t), o);
  s(0, 'RIFF');
  v.setUint32(4, 36 + pcm.length * 2, true);
  s(8, 'WAVE');
  s(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, SAMPLE_RATE, true);
  v.setUint32(28, SAMPLE_RATE * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  s(36, 'data');
  v.setUint32(40, pcm.length * 2, true);
  for (let i = 0; i < pcm.length; i++) v.setInt16(44 + i * 2, pcm[i], true);
  return out;
}
