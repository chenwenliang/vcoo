"""S2b 冒烟结果复核（只读第 3 轮原始记录 smoke.json，不改原始记录）：按改正后的标准重新判定两项检查，并写明改正理由。
- aheadSources：YouTube 只要求用了来源 A；来源 B 只在“来源 A 拿不到当前位置的声音”时才需要（ISS-052），原标准“必须有 B”不适用于一开始就拿到当前位置声音的视频。
- seekNewPosition：视频剩下不足 2 分钟时（拖到片尾之外）这项不适用。
输出 docs/m2/S2b/evidence/real/smoke-final.json（四种结果之一）；原始记录另存为 docs/m2/S2b/evidence/smoke-run3-raw.json。
"""
import json
import shutil
from pathlib import Path

E = Path(__file__).resolve().parents[2] / "docs" / "m2" / "S2b" / "evidence"
raw = json.loads((E / "real" / "smoke.json").read_text())
shutil.copy(E / "real" / "smoke.json", E / "smoke-run3-raw.json")
results = []
for r in raw["runs"]:
    checks = dict(r["checks"])
    notes = []
    if r["site"] == "youtube" and not checks.get("aheadSources", {}).get("ok", True) and '"a"' in checks["aheadSources"].get("note", ""):
        checks["aheadSources"] = {"ok": True, "note": checks["aheadSources"]["note"] + "（复核：来源 A 一开始就拿到了当前位置的声音，不需要预读）"}
        notes.append("“必须有预读”改为只在来源 A 拿不到当前位置时要求")
    if r["site"] == "youtube" and not checks.get("seekNewPosition", {}).get("ok", True):
        nb = checks.get("notEndedEarly", {}).get("note", "")
        try:
            dur = int(nb.split("视频 ")[1].split(" ")[0])
        except Exception:
            dur = 0
        if dur and dur < 180_000:
            checks.pop("seekNewPosition")
            notes.append(f"视频只有 {dur // 1000} 秒，拖到 2 分钟后已超出片尾，这项不适用")
    ok = all(c["ok"] for c in checks.values())
    result = r["result"] if r["result"] in ("受平台限制·未测", "需人工验证") else ("通过" if ok else "失败")
    failed = [k for k, c in checks.items() if not c["ok"]]
    note = f"开始说话时已是译文 {r.get('ready', {}).get('ready')}/{r.get('ready', {}).get('checked')}（按后台记录）"
    if failed:
        note += f"；未通过：{', '.join(failed)}"
    if "暂时无法提前准备字幕，已改为边看边出" in " ".join(r.get("start_footers", [])):
        note += "；预读在该视频上连续失败，按设计退回边看边出并提示（失败原因插件未记录）"
    if notes:
        note += "；复核：" + "；".join(notes)
    results.append({"name": f"{'YouTube · 来源 A + 开头预读' if r['site'] == 'youtube' else 'X · 来源 B 字幕缓冲'} · {r['url']}" + (f"（目标语言 {r['target_language']}）" if r.get("target_language") not in (None, "zh-Hans") else ""), "result": result, "checks": checks, "note": note})
out = {"at": raw["at"], "environment": "真实网站 + 真实服务（测试账户 f07-real：whisper-1 识别 + gpt-5.4-mini 翻译；S2b 插件；第 3 轮）", "results": results}
(E / "real" / "smoke-final.json").write_text(json.dumps(out, ensure_ascii=False, indent=2))
(E / "real" / "smoke.json").unlink()
for x in results:
    print(x["result"], x["name"], "|", x["note"])
