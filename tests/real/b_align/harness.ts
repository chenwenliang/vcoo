// S2b 预读时间校准（本机，不进产品、不调用模型）：把插件的预读代码放进普通测试页，收集它上传的声音与帧号。
import { Prefetcher } from '../../../apps/extension/src/capture/prefetch';

declare global {
  interface Window {
    __bAlign: (from: number, to: number) => Promise<{ result: string; chunks: { start: number; pcm: number[] }[] }>;
  }
}

window.__bAlign = async (from, to) => {
  const v = document.querySelector('video')!;
  const stream = (v as HTMLVideoElement & { captureStream(): MediaStream }).captureStream();
  const chunks: { start: number; pcm: number[] }[] = [];
  let n = 0;
  const sink = {
    alloc: () => ++n,
    pushAhead: (_s: 'a' | 'b', _e: number, start: number, pcm: Int16Array) => void chunks.push({ start, pcm: Array.from(pcm) }),
    cloneTrack: () => stream.getAudioTracks().at(-1)?.clone() ?? null,
  };
  // 像真实使用一样：视频已停在窗口开头附近
  v.currentTime = from / 1000;
  await new Promise((r) => v.addEventListener('seeked', r, { once: true }));
  const seen: number[] = [];
  const spy = setInterval(() => seen.push(Math.round(v.currentTime * 1000)), 100);
  const p = new Prefetcher(v, sink, () => false);
  const result = await p.run(from, to);
  clearInterval(spy);
  console.log('currentTime samples during prefetch', JSON.stringify(seen.slice(0, 12)), 'end', v.currentTime);
  return { result, chunks };
};
