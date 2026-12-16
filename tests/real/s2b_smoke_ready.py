"""S2b 冒烟的“开始说话时已是译文”按后台记录重算（不受浏览器取样快慢影响）：
播放位置随时间的变化取任务事件里 progress.updated 带的 prepared_from_ms（插件最近一次报告的播放位置；按实际代码，只在处理程序发进度事件、且当前位置已准备好时才带上，
所以每段连续播放开头还没准备好的那几句不计入，比例偏乐观，见 docs/m4/M4.3/script-check.md）；每句译文定稿时刻取 cue.finalized 事件；
一句“开始说话时已是译文”= 定稿时刻不晚于播放到这句开头的时刻。只统计连续播放段（拖动后的跳变分开），播放位置没覆盖到的句子不计。
用法：python3 tests/real/s2b_smoke_ready.py <视频编号>…  （读本机开发库）
"""
import json
import os
import subprocess
import sys

DB = os.environ.get("VCO_DB", "postgresql://vco:vco-dev-only@127.0.0.1:5432/vco")  # 试跑（VCO_DRYRUN=1）时传测试库


def q(sql: str) -> list[list[str]]:
    out = subprocess.run(["psql", DB, "-At", "-F", "\t", "-c", sql], capture_output=True, text=True, check=True).stdout
    return [l.split("\t") for l in out.splitlines() if l]


def ts(s: str) -> float:
    return float(s)


def analyze(video: str) -> dict:
    job = q(f"select j.id from jobs j join videos v on v.id=j.video_id where v.platform_video_id='{video}' order by j.created_at desc limit 1")[0][0]
    ev = q(f"select extract(epoch from created_at), type, payload::text from job_events where job_id='{job}' and type in ('progress.updated','cue.finalized') order by event_seq")
    pos = []  # (时刻, 播放位置)
    cues = {}
    for t, typ, p in ev:
        d = json.loads(p)
        if typ == "progress.updated" and d.get("prepared_from_ms") is not None:
            pos.append((ts(t), d["prepared_from_ms"]))
        elif typ == "cue.finalized" and d.get("target_text", "x") != "":
            cues.setdefault(d["cue_id"], (ts(t), d["start_ms"]))
    # 分成连续播放段（位置倒退或一次跳过 > 10 秒算拖动）
    segs, cur = [], []
    for a in pos:
        if cur and (a[1] < cur[-1][1] - 500 or a[1] - cur[-1][1] > 10_000 + (a[0] - cur[-1][0]) * 1000):
            segs.append(cur)
            cur = []
        cur.append(a)
    if cur:
        segs.append(cur)
    ready = n = 0
    late = []
    for fin, start in cues.values():
        for sg in segs:
            if len(sg) < 2 or not (sg[0][1] <= start <= sg[-1][1]):
                continue
            # 插值求“播放到 start 的时刻”
            for (t0, p0), (t1, p1) in zip(sg, sg[1:]):
                if p0 <= start <= p1 and p1 > p0:
                    reach = t0 + (t1 - t0) * (start - p0) / (p1 - p0)
                    n += 1
                    if fin <= reach + 0.3:
                        ready += 1
                    else:
                        late.append({"start_ms": start, "late_s": round(fin - reach, 1)})
                    break
            break
    return {"video": video, "job": job, "checked": n, "ready": ready, "ratio": round(ready / n, 3) if n else None, "late": sorted(late, key=lambda x: x["start_ms"])[:10]}


for v in sys.argv[1:]:
    print(json.dumps(analyze(v), ensure_ascii=False))
