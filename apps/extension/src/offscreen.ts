/** 说明书：docs/reference/modules.md 3.6（改这里时同步更新）。onnxruntime-web 的文件随插件打包在 ort/、运行时加载，不经构建工具处理。 */
import { SEG_PORT, type FromSeg, type OffscreenMsg, type ToSeg } from './segment/protocol';
import { SegSession } from './segment/session';
import { encodeOpus, opusSupported } from './segment/encode';
import { VadStream, type OrtLike, type OrtSession } from './segment/vad';
import { sha256Hex, toBase64 } from './capture/model';

type Ort = OrtLike & {
  env: { wasm: { numThreads: number; wasmPaths: string } };
  InferenceSession: { create(url: string, opts: object): Promise<OrtSession> };
};

let ready: Promise<{ ort: Ort; session: OrtSession }> | null = null;

function load(): Promise<{ ort: Ort; session: OrtSession }> {
  ready ??= (async () => {
    const ort = (await import(/* @vite-ignore */ chrome.runtime.getURL('ort/ort.wasm.min.mjs'))) as Ort;
    ort.env.wasm.numThreads = 1; // 隐藏页面不是跨源隔离环境，不能用多线程
    ort.env.wasm.wasmPaths = chrome.runtime.getURL('ort/');
    const session = await ort.InferenceSession.create(chrome.runtime.getURL('vad/silero_vad.onnx'), { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
    return { ort, session };
  })().catch((e) => {
    ready = null;
    throw e;
  });
  return ready;
}

function fromBase64(s: string): Int16Array {
  const b = atob(s);
  const u = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i);
  return new Int16Array(u.buffer);
}

const clock = { now: () => performance.now(), setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms), clearTimeout: (h: unknown) => clearTimeout(h as number) };

chrome.runtime.onMessage.addListener((msg: OffscreenMsg, sender, reply) => {
  if (msg?.type !== 'vco.seg.check' || sender.id !== chrome.runtime.id) return false;
  void Promise.all([load().then(() => true, () => false), opusSupported(msg.bitrate)]).then(([vad, opus]) => reply({ ok: vad && opus, vad, opus }));
  return true;
});

chrome.runtime.onConnect.addListener((port) => {
  if (!port.name.startsWith(SEG_PORT)) return;
  if (port.sender?.id !== chrome.runtime.id || port.sender.tab?.id === undefined) {
    port.disconnect(); // 只接受本插件内容脚本的连接
    return;
  }
  const jobId = port.name.slice(SEG_PORT.length);
  const loaded = load();
  let vadMake: () => VadStream = () => {
    throw new Error('not loaded');
  };
  const session = new SegSession((m) => port.postMessage(m), {
    makeVad: () => vadMake(),
    encodeOpus,
    sha256: (b) => sha256Hex(b as Uint8Array<ArrayBuffer>),
    toBase64,
    fromBase64,
    tail: (body) => void chrome.runtime.sendMessage({ type: 'vco.seg.tail', jobId, body } satisfies OffscreenMsg).catch(() => undefined),
    clock,
  });
  let chain = loaded.then(({ ort, session: s }) => {
    vadMake = () => new VadStream(ort, s);
  });
  port.onMessage.addListener((m: ToSeg) => {
    // 立即回一声，不等语音检测排队：隐藏页面被关掉时连接方收不到断开，只能这样察觉（独立审查 H2）
    if (m.type === 'pcm') port.postMessage({ type: 'got' } satisfies FromSeg);
    chain = chain.then(() => session.onMessage(m)).catch(() => port.disconnect());
  });
  port.onDisconnect.addListener(() => {
    chain = chain.then(() => session.disconnected()).catch(() => undefined);
  });
});
