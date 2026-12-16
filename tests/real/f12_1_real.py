"""F12.1 真实验证（PLAN-005-v2-F12.1 第六节，Q2 / Q3）：测试连接与真正翻译用同一套代码后，OpenAI 与 Gemini 真实可用。

直接调用后台代码（不经网站、不访问 YouTube / X）；会产生少量费用（约 0.01–0.03 美元，记 docs/m2/usage-ledger.md）。
- 密钥：本机私有文件 ~/.config/vco-m0/openai.env、gemini.env（只经环境读取，不写入任何输出）。
- ① OpenAI gpt-5.4-mini 翻译测试连接；② OpenAI whisper-1 识别测试连接；③ Gemini 翻译测试连接（Q2：先免费列出模型，
  选设置页下拉中第一个可用的 flash 模型）；④ 两家各用真正翻译代码翻译 yt-ted 样本的约 20 句，过真正翻译的检查；
  ⑤ 两家各用错误密钥测一次（不收费）。记录每次用时（核对测试连接 20 秒超时够用）。
用法（在 services/backend 下）：.venv/bin/python ../../tests/real/f12_1_real.py [--gemini-only [--gemini-model=名称]] | --summary <证据目录（相对仓库）>
结果：docs/m3/F12.1/evidence/real/f12_1_real.json（--gemini-only：f12_1_real_gemini-<模型>.json；2026-10-13 之前的 f12_1_real_gemini.json 已被 3.8 那次覆盖）
"""

from __future__ import annotations

import json
import time
from pathlib import Path

import httpx

from vco.adapters import translate
from vco.adapters.http_call import CallError
from vco.adapters.models import default_http, run_capability_test
from vco.domain import translation as T

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "docs" / "m3" / "F12.1" / "evidence" / "real"
SAMPLE = sorted((Path.home() / ".vco-test-samples" / "captions").glob("*-yt-ted"))[-1]
OPENAI = ("openai_compatible", "https://api.openai.com/v1")
GEMINI = ("gemini", "https://generativelanguage.googleapis.com")
SETTINGS_GEMINI = ["gemini-2.5-flash", "gemini-2.5-pro", "gemini-3.7-flash"]  # apps/web/src/pages/Settings.tsx
TARGET = "zh-Hans"
N_SENTENCES = 20


def key(name: str, var: str) -> str:
    for line in (Path.home() / ".config" / "vco-m0" / name).read_text().splitlines():
        if line.startswith(var + "="):
            return line.split("=", 1)[1].strip().strip('"')
    raise SystemExit(f"缺少 {var}")


def usage(attempts) -> dict:
    return {"calls": len(attempts), "tokens_in": sum(a.tokens_in or 0 for a in attempts), "tokens_out": sum(a.tokens_out or 0 for a in attempts), "audio_ms": sum(a.audio_ms or 0 for a in attempts), "outcomes": [a.outcome for a in attempts]}


def cap_test(protocol: str, endpoint: str, purpose: str, model: str, k: str) -> dict:
    t0 = time.monotonic()
    with default_http() as http:
        r = run_capability_test(http, protocol, purpose, endpoint, model, k)
    return {"protocol": protocol, "purpose": purpose, "model": model, "capabilities": r.capabilities, "error_code": r.error_code, "seconds": round(time.monotonic() - t0, 2), **usage(r.attempts)}


def pick_gemini(k: str) -> tuple[str, list[str]]:
    """免费的“列出模型”请求；返回设置页列表中第一个可用的 flash 模型。"""
    with httpx.Client(timeout=20, follow_redirects=False, trust_env=False) as http:
        r = http.get(f"{GEMINI[1]}/v1beta/models", headers={"x-goog-api-key": k}, params={"pageSize": 1000})
        r.raise_for_status()
        names = [m["name"].removeprefix("models/") for m in r.json().get("models", []) if "generateContent" in m.get("supportedGenerationMethods", [])]
    for m in SETTINGS_GEMINI:
        if "flash" in m and m in names:
            return m, names
    raise SystemExit("设置页列表中没有可用的 Gemini flash 模型")


def sentences() -> list[T.Sentence]:
    cues = json.loads((SAMPLE / "cues.json").read_text())
    objs = [T.Cue(str(c.get("cue_id") or i), int(c["start_ms"]), int(c["end_ms"]), T.clean_text(c["text"])) for i, c in enumerate(cues)]
    return T.group_sentences([c for c in objs if c.text])[:N_SENTENCES]


def real_translate(protocol: str, endpoint: str, model: str, k: str) -> dict:
    """与处理程序 worker/human.py 相同的步骤：build_prompt → translate.translate → parse_items → evaluate。"""
    batch = sentences()
    attempts: list = []
    t0 = time.monotonic()
    system, user = T.build_prompt(batch, [], TARGET, "general", None)
    try:
        with translate.http_client() as http:
            content = translate.translate(http, protocol, endpoint, model, k, system, user, attempts)
    except CallError as e:
        return {"protocol": protocol, "model": model, "error_code": e.code, "seconds": round(time.monotonic() - t0, 2), **usage(attempts)}
    good, bad = T.evaluate(batch, T.parse_items(content), TARGET)
    return {
        "protocol": protocol, "model": model, "sentences": len(batch), "good": len(good), "bad": [s.sid for s in bad],
        "seconds": round(time.monotonic() - t0, 2), "examples": [{"source": s.text, "target": good.get(s.sid)} for s in batch[:3]], **usage(attempts),
    }


def gemini_only(gk: str, available: list[str]) -> dict:
    """2026-10-13 第一次运行：gemini-2.5-flash 在模型列表中，但真实调用返回 404“no longer available to new users”。
    按 Q2“第一个可用的”：依次对设置页列表中的 flash 模型做测试连接，第一个通过的作为验证模型；只补跑 Gemini 部分，OpenAI 不重复收费。"""
    tried = []
    for m in [m for m in SETTINGS_GEMINI if "flash" in m and m in available]:
        r = cap_test(*GEMINI, "translation", m, gk)
        tried.append(r)
        if r["error_code"] is None:
            return {"gemini_model": m, "gemini_tried": tried, "translation": real_translate(*GEMINI, m, gk)}
    return {"gemini_model": None, "gemini_tried": tried}


def summary(dest: Path) -> None:
    """从原始结果文件生成报告用的四种结果（report-evidence.mjs 读取 real/*.json）。Gemini 按用户 2026-10-13 决定只作参考。"""
    a = json.loads((OUT / "f12_1_real.json").read_text())
    g = json.loads((OUT / "f12_1_real_gemini38_90s.json").read_text())
    rows = []
    for c in a["capability_tests"]:
        if c["protocol"] == "openai_compatible":
            ok = c["error_code"] is None and SUPPORTED_CAP in c["capabilities"].values()
            rows.append({"name": f"测试连接 OpenAI {c['model']}（{c['purpose']}）", "result": "通过" if ok else "失败", "note": f"{c['capabilities']}，{c['seconds']} 秒"})
    for c in a["wrong_key"]:
        rows.append({"name": f"错误密钥 {c['protocol']} {c['model']}", "result": "通过" if c["error_code"] == "model.auth_failed" else "失败", "note": f"{c['error_code']}（不收费）"})
    t = a["translations"][0]
    rows.append({"name": f"真正翻译 OpenAI {t['model']}（{a['sample']} {t['sentences']} 句）", "result": "通过" if t.get("good") == t.get("sentences") else "失败", "note": f"合格 {t.get('good')}/{t.get('sentences')}，{t['seconds']} 秒"})
    rows.append({"name": "Gemini 翻译（gemini-2.5-flash / 3.7-flash / 3.8-flash）", "result": "需人工验证",
                 "note": f"用户 2026-10-13 决定免费版限制多、不再测试，以官方说明确认可用（ISS-064）。参考：2.5-flash 404 不向新用户开放；3.7-flash 连续 5xx；3.8-flash 测试连接超时，真正翻译 {g['real_translation_20_sentences']['good']}/{g['real_translation_20_sentences']['sentences']} 句合格（{g['real_translation_20_sentences']['seconds']} 秒）"})
    (dest / "real").mkdir(parents=True, exist_ok=True)
    (dest / "real" / "f12_1_real_summary.json").write_text(json.dumps({"results": rows}, ensure_ascii=False, indent=2))


SUPPORTED_CAP = "supported"


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    import sys

    if "--summary" in sys.argv:
        summary(ROOT / sys.argv[sys.argv.index("--summary") + 1])
        return

    if "--gemini-only" in sys.argv:
        gk = key("gemini.env", "GEMINI_API_KEY")
        _, available = pick_gemini(gk)
        # 2026-10-13 用户决定（ISS-064）：改用 gemini-3.8-flash（Google 404 提示中推荐的替代模型）
        forced = next((a.split("=", 1)[1] for a in sys.argv if a.startswith("--gemini-model=")), None)
        if forced:
            cap = cap_test(*GEMINI, "translation", forced, gk)
            res = {"gemini_model": forced, "gemini_tried": [cap], **({"translation": real_translate(*GEMINI, forced, gk)} if cap["error_code"] is None else {})}
        else:
            res = gemini_only(gk, available)
        (OUT / f"f12_1_real_gemini-{res.get('gemini_model') or 'none'}.json").write_text(  # 按模型分开保存，避免覆盖（审查第 4 条）
            json.dumps(res, ensure_ascii=False, indent=2))
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return
    ok, gk = key("openai.env", "OPENAI_API_KEY"), key("gemini.env", "GEMINI_API_KEY")
    gmodel, available = pick_gemini(gk)
    res: dict = {"sample": SAMPLE.name, "target": TARGET, "gemini_model": gmodel, "gemini_flash_available": [m for m in available if "flash" in m][:30], "real": True}
    res["capability_tests"] = [
        cap_test(*OPENAI, "translation", "gpt-5.4-mini", ok),
        cap_test(*OPENAI, "asr", "whisper-1", ok),
        cap_test(*GEMINI, "translation", gmodel, gk),
    ]
    res["wrong_key"] = [cap_test(*OPENAI, "translation", "gpt-5.4-mini", "sk-invalid-f12-1"), cap_test(*GEMINI, "translation", gmodel, "invalid-f12-1")]
    res["translations"] = [real_translate(*OPENAI, "gpt-5.4-mini", ok), real_translate(*GEMINI, gmodel, gk)]
    (OUT / "f12_1_real.json").write_text(json.dumps(res, ensure_ascii=False, indent=2))
    print(json.dumps(res, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
