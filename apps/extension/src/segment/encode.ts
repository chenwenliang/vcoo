/** 说明书：docs/reference/modules.md 3.6（改这里时同步更新）。 */
import { muxOgg, preSkip48 } from './ogg';
import { SAMPLE_RATE } from './rules';

const config = (bitrate: number): AudioEncoderConfig => ({ codec: 'opus', sampleRate: SAMPLE_RATE, numberOfChannels: 1, bitrate, opus: { format: 'opus', frameDuration: 20_000 } } as AudioEncoderConfig);

export async function opusSupported(bitrate: number): Promise<boolean> {
  if (typeof AudioEncoder === 'undefined') return false;
  try {
    return !!(await AudioEncoder.isConfigSupported(config(bitrate))).supported;
  } catch {
    return false;
  }
}

export async function encodeOpus(pcm: Int16Array, bitrate: number): Promise<Uint8Array> {
  const packets: Uint8Array[] = [];
  let head: Uint8Array | null = null;
  let failed: unknown = null;
  const enc = new AudioEncoder({
    output: (chunk, meta) => {
      const b = new Uint8Array(chunk.byteLength);
      chunk.copyTo(b);
      packets.push(b);
      const d = meta?.decoderConfig?.description;
      if (d && !head) head = new Uint8Array(d instanceof ArrayBuffer ? d : (d as ArrayBufferView).buffer.slice(0));
    },
    error: (e) => {
      failed = e;
    },
  });
  try {
    enc.configure(config(bitrate));
    const f = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) f[i] = pcm[i] / 32768;
    const data = new AudioData({ format: 'f32', sampleRate: SAMPLE_RATE, numberOfFrames: f.length, numberOfChannels: 1, timestamp: 0, data: f });
    enc.encode(data);
    data.close();
    await enc.flush();
  } finally {
    if (enc.state !== 'closed') enc.close();
  }
  if (failed) throw failed;
  return muxOgg(preSkip48(head), packets, pcm.length);
}
