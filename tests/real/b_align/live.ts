// 边看边录（来源 C）时间校准（本机，不进产品、不调用模型）：用插件的录音模块录 20 秒，收集上传的声音与时间点。
import { AudioCapture } from '../../../apps/extension/src/capture/capture';

declare global {
  interface Window {
    __live: (fromMs: number, seconds: number) => Promise<{ bodies: { start_frame: number; pcm: string; anchors: { f: number; m: number; r: number }[] }[] }>;
  }
}

window.__live = async (fromMs, seconds) => {
  const v = document.querySelector('video')!;
  v.currentTime = fromMs / 1000;
  await new Promise((r) => v.addEventListener('seeked', r, { once: true }));
  const bodies: { start_frame: number; pcm: string; anchors: { f: number; m: number; r: number }[] }[] = [];
  const deps = { send: async (_j: string, b: (typeof bodies)[number]) => (bodies.push(b), { ok: true as const }), end: () => undefined, beat: () => undefined, onState: () => undefined, isAd: () => false };
  const r = await AudioCapture.prepare(v, deps);
  if (!r.ok) throw new Error(r.reason);
  await r.capture.begin('job_calib');
  await v.play();
  await new Promise((res) => setTimeout(res, seconds * 1000));
  await r.capture.stop('user');
  return { bodies };
};
