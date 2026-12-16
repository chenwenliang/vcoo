/**
 * 本机样本测试 · X（ISS-032）：用 tests/real/capture.mjs 从真实 X 页面保存的数据（帖子数据、播放清单、字幕分段）
 * 检查插件的解析：认出帖子里的视频、字幕语言、字幕内容。不打开 X。只覆盖解析，不覆盖页面结构与播放器（后者由真实网站冒烟与用户人工验证）。
 * 样本在本机私有目录 ~/.vco-test-samples/pages/（不进仓库）；没有 X 样本时跳过。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { mergeCues, parseVtt } from '../../apps/extension/src/detect/captions';
import { extractTweets, subtitleLanguages } from '../../apps/extension/src/detect/x-parse';

const DIR = process.env.VCO_SAMPLES_DIR ?? path.join(os.homedir(), '.vco-test-samples', 'pages');

function xSamples() {
  if (!fs.existsSync(DIR)) return [];
  const out = [];
  for (const d of fs.readdirSync(DIR).sort()) {
    const meta = JSON.parse(fs.readFileSync(path.join(DIR, d, 'meta.json'), 'utf8'));
    if (meta.site !== 'x') continue;
    const files = {};
    for (const f of meta.files) files[f.file] = fs.readFileSync(path.join(DIR, d, f.file), 'utf8');
    out.push({ name: meta.name, postId: String(meta.url.match(/status\/(\d+)/)?.[1] ?? ''), files });
  }
  return out;
}

const samples = xSamples();

describe.skipIf(samples.length === 0)('本机样本：X（采集自真实页面）', () => {
  for (const s of samples) {
    it(`${s.name}：帖子数据中认出视频；播放清单中有字幕语言；字幕分段能解析出字幕`, () => {
      const tweets = Object.entries(s.files).filter(([f]) => f.startsWith('graphql')).flatMap(([, t]) => {
        try {
          return extractTweets(JSON.parse(t));
        } catch {
          return [];
        }
      });
      const post = tweets.find((t) => t.postId === s.postId);
      expect(post, '帖子数据中找到该帖').toBeTruthy();
      expect(post.media.length).toBeGreaterThan(0);
      const masters = Object.entries(s.files).filter(([f, t]) => f.endsWith('.m3u8') && t.includes('#EXT-X-STREAM-INF'));
      if (masters.length) expect(masters.some(([, t]) => (subtitleLanguages(t) ?? []).length > 0)).toBe(true);
      const vtt = Object.entries(s.files).filter(([f]) => f.endsWith('.vtt')).flatMap(([, t]) => parseVtt(t));
      if (Object.keys(s.files).some((f) => f.endsWith('.vtt'))) expect(mergeCues(vtt).length).toBeGreaterThan(0);
    });
  }
});
