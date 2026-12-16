/**
 * 说明书：docs/reference/modules.md 3.4（来源 A）（改这里时同步更新）。点开始后才挂接时看不到初始化段，按数据特征判断是不是声音
 * （S1 已验证：声音每帧都是独立帧、帧小、Opus 帧头种类少；AAC 每帧 1024 / 960 / 2048 个样本）。
 */

export interface AudioFrame {
  /** 未加 timestampOffset */
  t: number;
  d: number;
  data: Uint8Array;
}

export interface CodecConfig {
  codec: 'opus' | 'mp4a.40.2';
  sampleRate: number;
  numberOfChannels: number;
  description?: Uint8Array;
}

export class AudioExtractor {
  kind: 'webm' | 'mp4' | null;
  isVideo: boolean;
  config: CodecConfig | null = null;
  private buf: Uint8Array = new Uint8Array(0);
  // WebM
  private scale = 1e6;
  private cluster: number | null = null;
  private tracks: Record<number, { num?: number; type?: number; codec?: string; priv?: Uint8Array; rate?: number; ch?: number }> = {};
  private cur: { num?: number; type?: number; codec?: string; priv?: Uint8Array; rate?: number; ch?: number } = {};
  private audioTrack: number | null = null;
  private probe: { key: boolean; data: Uint8Array; track: number; t: number; laced: boolean }[] = [];
  // MP4
  private timescale = 0;
  private mp4: { codec?: string; ch?: number; rate?: number; asc?: Uint8Array; defDur?: number; defSize?: number; defFlags?: number } = {};

  constructor(mime = '') {
    this.kind = /mp4/.test(mime) ? 'mp4' : /webm/.test(mime) ? 'webm' : null;
    this.isVideo = /^video\//.test(mime);
  }

  push(chunk: Uint8Array): AudioFrame[] {
    if (this.isVideo) return [];
    if (!this.kind) this.kind = sniff(chunk);
    if (!this.kind) return [];
    this.buf = concat(this.buf, chunk);
    return this.kind === 'webm' ? this.webm() : this.mp4Frames();
  }

  // ---------------- WebM ----------------

  private webm(): AudioFrame[] {
    const b = this.buf;
    let p = 0;
    const blocks: { key: boolean; data: Uint8Array; track: number; t: number; laced: boolean }[] = [];
    for (;;) {
      const id = readId(b, p);
      if (!id) break;
      const sz = readSize(b, p + id.len);
      if (!sz) break;
      const body = p + id.len + sz.len;
      if (id.v === 0x1a45dfa3) {
        if (sz.v < 0 || body + sz.v > b.length) break;
        p = body + sz.v;
        continue;
      }
      if (MASTER.has(id.v)) {
        if (id.v === 0xae) this.cur = {};
        p = body;
        continue;
      }
      if (sz.v < 0 || body + sz.v > b.length) break;
      const n = sz.v;
      switch (id.v) {
        case 0x2ad7b1:
          this.scale = uint(b, body, n);
          break;
        case 0xd7:
          this.cur.num = uint(b, body, n);
          this.tracks[this.cur.num] = this.cur;
          break;
        case 0x83:
          this.cur.type = uint(b, body, n);
          break;
        case 0x86:
          this.cur.codec = new TextDecoder().decode(b.subarray(body, body + n));
          break;
        case 0x63a2:
          this.cur.priv = b.slice(body, body + n);
          break;
        case 0xb5:
          this.cur.rate = n === 4 ? new DataView(b.buffer, b.byteOffset + body, 4).getFloat32(0) : new DataView(b.buffer, b.byteOffset + body, 8).getFloat64(0);
          break;
        case 0x9f:
          this.cur.ch = uint(b, body, n);
          break;
        case 0xe7:
          this.cluster = uint(b, body, n);
          break;
        case 0xa3:
        case 0xa1: {
          const tn = readSize(b, body);
          if (!tn || this.cluster == null) break;
          let rel = (b[body + tn.len] << 8) | b[body + tn.len + 1];
          if (rel & 0x8000) rel -= 0x10000;
          const flags = b[body + tn.len + 2];
          blocks.push({ track: tn.v, t: ((this.cluster + rel) * this.scale) / 1e9, data: b.slice(body + tn.len + 3, body + n), key: !!(flags & 0x80), laced: ((flags >> 1) & 3) !== 0 });
          break;
        }
        default:
          break;
      }
      p = body + n;
    }
    this.buf = b.slice(p);
    if (!this.config) {
      const known = Object.values(this.tracks);
      if (known.length) {
        const tr = known.find((x) => (x.codec ?? '').startsWith('A_OPUS'));
        if (!tr) {
          this.isVideo = true; // 有轨道信息但没有 Opus 声音（画面或不支持的声音格式）
          return [];
        }
        this.audioTrack = tr.num ?? null;
        this.config = { codec: 'opus', sampleRate: Math.round(tr.rate || 48000), numberOfChannels: tr.ch || 2, ...(tr.priv ? { description: tr.priv } : {}) };
      } else {
        // 点开始后才挂接，没看到初始化段：攒够 30 块再判断
        this.probe.push(...blocks.slice(0, 60));
        if (this.probe.length < 30) return [];
        const keys = this.probe.filter((x) => x.key).length / this.probe.length;
        const med = median(this.probe.map((x) => x.data.length));
        const tocs = new Set(this.probe.map((x) => x.data[0] >> 3));
        if (!(keys > 0.95 && med < 1500 && tocs.size <= 3)) {
          this.isVideo = true;
          this.probe = [];
          return [];
        }
        this.config = { codec: 'opus', sampleRate: 48000, numberOfChannels: 2 };
        const all = this.probe;
        this.probe = [];
        return this.opusFrames(all);
      }
    }
    return this.opusFrames(blocks);
  }

  private opusFrames(blocks: { data: Uint8Array; track: number; t: number; laced: boolean }[]): AudioFrame[] {
    return blocks.filter((x) => !x.laced && (this.audioTrack == null || x.track === this.audioTrack)).map((x) => ({ t: x.t, d: opusDuration(x.data), data: x.data }));
  }

  // ---------------- MP4 ----------------

  private mp4Frames(): AudioFrame[] {
    const b = this.buf;
    const out: { t: number; d: number; raw: number; data: Uint8Array; nonSync: boolean }[] = [];
    let p = 0;
    for (;;) {
      if (p + 8 > b.length) break;
      const size = boxSize(b, p);
      const type = fourcc(b, p + 4);
      if (size < 8 || p + size > b.length) break;
      if (type === 'moov') this.moov(b, p, p + size);
      else if (type === 'moof') {
        const q = p + size;
        if (q + 8 > b.length) break;
        const msz = boxSize(b, q);
        const isMdat = fourcc(b, q + 4) === 'mdat';
        if (isMdat && q + msz > b.length) break;
        this.moof(b, p, p + size, q, out);
        p = isMdat ? q + msz : q;
        continue;
      }
      p += size;
    }
    this.buf = b.slice(p);
    if (this.mp4.codec === 'video') {
      this.isVideo = true;
      return [];
    }
    if (!out.length) return [];
    if (!this.config) {
      if (this.mp4.codec !== 'mp4a') {
        // 没有初始化段：按帧特征判断（AAC 每帧 1024 / 960 / 2048 个样本、都是独立帧、帧小）
        const med = median(out.map((x) => x.data.length));
        const durs = new Set(out.map((x) => x.raw));
        const audio = !out.some((x) => x.nonSync) && med < 1500 && durs.size <= 2 && [1024, 960, 2048].includes(out[0].raw);
        if (!audio) {
          this.isVideo = true;
          return [];
        }
      }
      const rate = this.mp4.rate || this.timescale || 44100;
      const ch = this.mp4.ch || 2;
      this.config = { codec: 'mp4a.40.2', sampleRate: rate, numberOfChannels: ch, description: this.mp4.asc ?? lcConfig(rate, ch) };
    }
    return out.map(({ t, d, data }) => ({ t, d, data }));
  }

  private moov(b: Uint8Array, start: number, end: number): void {
    const kids = boxes(b, start + 8, end);
    const trak = kids.find((k) => k.type === 'trak');
    if (trak) {
      const tk = boxes(b, trak.p + 8, trak.end);
      const mdhd = find(b, tk, ['mdia', 'mdhd']);
      if (mdhd) {
        const v = b[mdhd.p + 8];
        this.timescale = v === 1 ? u32(b, mdhd.p + 8 + 4 + 16) : u32(b, mdhd.p + 8 + 4 + 8);
      }
      const mp4a = find(b, tk, ['mdia', 'minf', 'stbl', 'stsd', 'mp4a']);
      if (mp4a) {
        this.mp4.codec = 'mp4a';
        this.mp4.ch = (b[mp4a.p + 8 + 16] << 8) | b[mp4a.p + 8 + 17];
        this.mp4.rate = u32(b, mp4a.p + 8 + 24) >>> 16;
        const esds = boxes(b, mp4a.p + 36, mp4a.end).find((x) => x.type === 'esds');
        if (esds) this.mp4.asc = esdsConfig(b, esds) ?? undefined;
      } else if (find(b, tk, ['mdia', 'minf', 'stbl', 'stsd'])) this.mp4.codec = 'video';
    }
    const mvex = kids.find((k) => k.type === 'mvex');
    const trex = mvex && boxes(b, mvex.p + 8, mvex.end).find((k) => k.type === 'trex');
    if (trex) {
      this.mp4.defDur = u32(b, trex.p + 20);
      this.mp4.defSize = u32(b, trex.p + 24);
      this.mp4.defFlags = u32(b, trex.p + 28);
    }
  }

  private moof(b: Uint8Array, start: number, end: number, mdat: number, out: { t: number; d: number; raw: number; data: Uint8Array; nonSync: boolean }[]): void {
    const traf = boxes(b, start + 8, end).find((k) => k.type === 'traf');
    if (!traf) return;
    const tk = boxes(b, traf.p + 8, traf.end);
    const tfhd = tk.find((k) => k.type === 'tfhd');
    const tfdt = tk.find((k) => k.type === 'tfdt');
    const trun = tk.find((k) => k.type === 'trun');
    let defDur = this.mp4.defDur ?? 0;
    let defSize = this.mp4.defSize ?? 0;
    let defFlags = this.mp4.defFlags ?? null;
    if (tfhd) {
      const f = u32(b, tfhd.p + 8) & 0xffffff;
      let q = tfhd.p + 16;
      if (f & 1) q += 8;
      if (f & 2) q += 4;
      if (f & 8) (defDur = u32(b, q)), (q += 4);
      if (f & 0x10) (defSize = u32(b, q)), (q += 4);
      if (f & 0x20) defFlags = u32(b, q);
    }
    let dt = 0;
    if (tfdt) dt = b[tfdt.p + 8] === 1 ? Number(new DataView(b.buffer, b.byteOffset + tfdt.p + 12, 8).getBigUint64(0)) : u32(b, tfdt.p + 12);
    if (!trun) return;
    const ts = this.timescale || this.mp4.rate || 44100; // 没看到初始化段：YouTube 的 AAC 时间单位即采样率，多为 44100
    const f = u32(b, trun.p + 8) & 0xffffff;
    const cnt = u32(b, trun.p + 12);
    let q = trun.p + 16;
    let abs = mdat + 8;
    let firstFlags: number | null = null;
    if (f & 1) (abs = start + new DataView(b.buffer, b.byteOffset + q, 4).getInt32(0)), (q += 4);
    if (f & 4) (firstFlags = u32(b, q)), (q += 4);
    for (let i = 0; i < cnt; i++) {
      let d = defDur;
      let z = defSize;
      let fl = i === 0 && firstFlags != null ? firstFlags : defFlags;
      if (f & 0x100) (d = u32(b, q)), (q += 4);
      if (f & 0x200) (z = u32(b, q)), (q += 4);
      if (f & 0x400) (fl = u32(b, q)), (q += 4);
      if (f & 0x800) q += 4;
      if (abs + z > b.length) break;
      out.push({ t: dt / ts, d: d / ts, raw: d, data: b.slice(abs, abs + z), nonSync: fl != null && !!(fl & 0x10000) });
      dt += d;
      abs += z;
    }
  }
}

/** S1 实测 AAC 开头延迟 23.2 毫秒 = 1024 个样本 */
export function primingSeconds(cfg: CodecConfig): number {
  return cfg.codec === 'mp4a.40.2' ? 1024 / cfg.sampleRate : 0;
}

// ---------------- 工具 ----------------

const MASTER = new Set([0x18538067, 0x1f43b675, 0x1654ae6b, 0xae, 0xe1, 0x1549a966, 0xa0]);

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (!a.length) return b;
  const o = new Uint8Array(a.length + b.length);
  o.set(a);
  o.set(b, a.length);
  return o;
}

function readId(b: Uint8Array, p: number): { v: number; len: number } | null {
  const x = b[p];
  if (x === undefined) return null;
  const len = x >= 0x80 ? 1 : x >= 0x40 ? 2 : x >= 0x20 ? 3 : x >= 0x10 ? 4 : 0;
  if (!len || p + len > b.length) return null;
  return { v: uint(b, p, len), len };
}

function readSize(b: Uint8Array, p: number): { v: number; len: number } | null {
  const x = b[p];
  if (x === undefined) return null;
  let len = 1;
  let m = 0x80;
  while (len <= 8 && !(x & m)) {
    len++;
    m >>= 1;
  }
  if (len > 8 || p + len > b.length) return null;
  let v = x & (m - 1);
  let ones = v === m - 1;
  for (let i = 1; i < len; i++) {
    v = v * 256 + b[p + i];
    if (b[p + i] !== 0xff) ones = false;
  }
  return { v: ones ? -1 : v, len };
}

function uint(b: Uint8Array, p: number, n: number): number {
  let v = 0;
  for (let i = 0; i < n; i++) v = v * 256 + b[p + i];
  return v;
}

function u32(b: Uint8Array, p: number): number {
  return new DataView(b.buffer, b.byteOffset + p, 4).getUint32(0);
}

function fourcc(b: Uint8Array, p: number): string {
  return String.fromCharCode(b[p], b[p + 1], b[p + 2], b[p + 3]);
}

function boxSize(b: Uint8Array, p: number): number {
  const s = u32(b, p);
  return s === 1 && p + 16 <= b.length ? Number(new DataView(b.buffer, b.byteOffset + p + 8, 8).getBigUint64(0)) : s;
}

interface Box {
  type: string;
  p: number;
  h: number;
  end: number;
}

function boxes(b: Uint8Array, p: number, end: number): Box[] {
  const out: Box[] = [];
  while (p + 8 <= end) {
    let size = u32(b, p);
    let h = 8;
    if (size === 1) {
      size = Number(new DataView(b.buffer, b.byteOffset + p + 8, 8).getBigUint64(0));
      h = 16;
    }
    if (size < 8 || p + size > end) break;
    out.push({ type: fourcc(b, p + 4), p, h, end: p + size });
    p += size;
  }
  return out;
}

const SKIP: Record<string, number> = { stsd: 8, mp4a: 28, esds: 4, meta: 4 };

function find(b: Uint8Array, list: Box[], path: string[]): Box | null {
  let cur = list;
  let box: Box | null = null;
  for (const t of path) {
    box = cur.find((x) => x.type === t) ?? null;
    if (!box) return null;
    cur = boxes(b, box.p + box.h + (SKIP[t] ?? 0), box.end);
  }
  return box;
}

function esdsConfig(b: Uint8Array, esds: Box): Uint8Array | null {
  let p = esds.p + esds.h + 4;
  const len = () => {
    let n = 0;
    let c: number;
    do {
      c = b[p++];
      n = (n << 7) | (c & 0x7f);
    } while (c & 0x80 && p < esds.end);
    return n;
  };
  while (p < esds.end) {
    const tag = b[p++];
    const l = len();
    if (tag === 3) p += 3;
    else if (tag === 4) p += 13;
    else if (tag === 5) return b.slice(p, p + l);
    else p += l;
  }
  return null;
}

function lcConfig(rate: number, ch: number): Uint8Array {
  const idx = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000].indexOf(rate);
  const i = idx < 0 ? 4 : idx;
  return new Uint8Array([(2 << 3) | (i >> 1), ((i & 1) << 7) | (ch << 3)]);
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[s.length >> 1] ?? 0;
}

export function sniff(u8: Uint8Array): 'webm' | 'mp4' | null {
  if (u8.length < 8) return null;
  if (u8[0] === 0x1a && u8[1] === 0x45) return 'webm';
  if (u8[0] === 0x1f && u8[1] === 0x43 && u8[2] === 0xb6 && u8[3] === 0x75) return 'webm';
  return ['ftyp', 'moov', 'moof', 'styp', 'sidx', 'mdat', 'emsg', 'prft'].includes(fourcc(u8, 4)) ? 'mp4' : null;
}

/** RFC 6716 TOC */
export function opusDuration(d: Uint8Array): number {
  if (!d.length) return 0.02;
  const toc = d[0];
  const cfg = toc >> 3;
  const code = toc & 3;
  const fs = cfg < 12 ? [0.01, 0.02, 0.04, 0.06][cfg & 3] : cfg < 16 ? [0.01, 0.02][cfg & 1] : [0.0025, 0.005, 0.01, 0.02][cfg & 3];
  const frames = code === 0 ? 1 : code === 3 ? d[1] & 0x3f : 2;
  return fs * frames;
}
