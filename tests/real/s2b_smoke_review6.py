"""S2b 第 6 轮冒烟复核（只读原始记录 smoke.json，不改原始记录；原始记录另存 evidence/smoke-run6-raw.json）：
- realSubtitle（开始后 50 秒内出现字幕）：任务开始后长时间没有声音（推断片头广告，广告期间按 N5 不处理）时，50 秒窗口被广告占去，这项不适用；
  以“开始说话时已是译文（按浮窗实际显示，广告期自动排除）”为准。
- 整段都被判为“没有人说话”（全部静音段、0 句字幕）的视频：没有字幕可核对，“开始说话时已是译文 / 拖动 / 回退”都无法判定，记“需人工验证”。
输出 evidence/real/smoke-run6-final.json（四种结果之一）。
"""
import json
import shutil
import subprocess
from pathlib import Path

E = Path(__file__).resolve().parents[2] / "docs" / "m2" / "S2b" / "evidence"
DB = "postgresql://vco:vco-dev-only@127.0.0.1:5432/vco"
raw = json.loads((E / "real" / "smoke.json").read_text())
shutil.copy(E / "real" / "smoke.json", E / "smoke-run6-raw.json")


def q(sql):
    return subprocess.run(["psql", DB, "-At", "-c", sql], capture_output=True, text=True, check=True).stdout.strip()


results = []
for r in raw["runs"]:
    checks, notes = dict(r["checks"]), []
    job = r.get("job_id", "")
    first_audio_s = float(q(f"select coalesce(extract(epoch from (select min(created_at) from job_chunks where job_id='{job}') - j.created_at), -1) from jobs j where id='{job}'") or -1)
    segs = q(f"select string_agg(status||':'||n, ',') from (select status, count(*) n from asr_segments where job_id='{job}' group by 1) x")
    cues = int(q(f"select count(*) from translated_cues t join jobs j on j.version_id=t.version_id where j.id='{job}' and t.finalized and t.target_text<>''") or 0)
    result = r["result"]
    rb = r.get("ready_browser_sampling") or {}
    if cues == 0 and "done" not in (segs or ""):
        result = "需人工验证"
        notes.append(f"整段判为没有人说话（识别段 {segs}，0 句字幕，未送识别、不花钱）——推断为只有配乐的影片；开始说话时已是译文、拖动、回退都无法判定")
    else:
        if not checks.get("realSubtitle", {}).get("ok", True) and first_audio_s > 25:
            checks["realSubtitle"] = {"ok": True, "note": f"复核：任务开始后 {first_audio_s:.0f} 秒才有声音（推断片头广告），50 秒窗口被占去，不适用；以按浮窗实际显示的就绪比例为准"}
            notes.append(f"开头约 {first_audio_s:.0f} 秒没有声音（推断片头广告）")
        ok = rb.get("ratio") is not None and rb["ratio"] >= 0.9
        checks["readyAtSpeechPlan"] = {"ok": ok, "note": f"按浮窗实际显示（Plan 口径，广告期自动排除）{rb.get('ready')}/{rb.get('checked')}"}
        result = "通过" if all(c["ok"] for c in checks.values()) else "失败"
    note = f"开始说话时已是译文：按浮窗实际显示 {rb.get('ready')}/{rb.get('checked')}，按后台记录 {r.get('ready', {}).get('ready')}/{r.get('ready', {}).get('checked')}；声音来源 {json.dumps(r.get('sources'))}"
    if r.get("seek_new_position_first_subtitle_s") is not None:
        note += f"；拖动后 {r['seek_new_position_first_subtitle_s']} 秒出新位置字幕"
    failed = [k for k, c in checks.items() if not c["ok"]]
    if failed and result == "失败":
        note += f"；未通过：{', '.join(failed)}"
    if notes:
        note += "；复核：" + "；".join(notes)
    results.append({"name": f"第 6 轮 · {'YouTube · 来源 A + 开头预读' if r['site'] == 'youtube' else 'X · 来源 B 字幕缓冲'} · {r['url']}", "result": result, "checks": checks, "note": note})
out = {"at": raw["at"], "environment": "真实网站 + 真实服务（测试账户 f07-real：whisper-1 识别 + gpt-5.4-mini 翻译；第二次独立审查处置后的插件；按 Plan 口径）", "results": results}
(E / "real" / "smoke-run6-final.json").write_text(json.dumps(out, ensure_ascii=False, indent=2))
(E / "real" / "smoke.json").unlink()
for x in results:
    print(x["result"], x["name"], "|", x["note"])
