import fs from 'node:fs';
import * as ort from 'onnxruntime-web';
import { describe, expect, it } from 'vitest';
import fixture from './rules.fixture.json';
import { VadStream, type OrtLike, type OrtSession } from './vad';

const here = new URL('../../', import.meta.url).pathname;

function probePcm(): Int16Array {
  // 仓库里的测试语音（识别“测试连接”用，services/backend/vco/assets/asr_probe.wav）：找到 data 块
  const buf = fs.readFileSync(new URL('../../../../services/backend/vco/assets/asr_probe.wav', import.meta.url));
  let o = 12;
  while (buf.toString('latin1', o, o + 4) !== 'data') o += 8 + buf.readUInt32LE(o + 4);
  return new Int16Array(buf.buffer.slice(buf.byteOffset + o + 8, buf.byteOffset + o + 8 + buf.readUInt32LE(o + 4)));
}

describe('语音检测计算（ISS-181 S3）', () => {
  it('插件（onnxruntime-web）算出的说话概率与原后端（onnxruntime）一致；一次给完与一秒一块给结果相同', async () => {
    ort.env.wasm.numThreads = 1;
    const session = (await ort.InferenceSession.create(fs.readFileSync(`${here}assets/silero_vad.onnx`))) as unknown as OrtSession;
    const pcm = probePcm();
    const whole = await new VadStream(ort as unknown as OrtLike, session).push(pcm);
    const v = new VadStream(ort as unknown as OrtLike, session);
    const parts: number[] = [];
    for (let i = 0; i < pcm.length; i += 16000) parts.push(...(await v.push(pcm.subarray(i, i + 16000))));
    expect(whole.length).toBe(fixture.probe_probs.length);
    expect(parts).toEqual(whole);
    const diff = Math.max(...whole.map((p, i) => Math.abs(p - fixture.probe_probs[i])));
    expect(diff).toBeLessThan(1e-3);
  }, 30_000);
});
