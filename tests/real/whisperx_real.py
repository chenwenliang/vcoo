"""PLAN-004-v3-ASR-WhisperX 真实测试：在测试账户 f07-real@example.com 中把语音识别配置为用户自建的 WhisperX，并做一次“测试连接”。

地址与密钥只从环境变量 VCO_WX_URL、VCO_WX_KEY 读入，经正常的保存流程加密存入数据库，不写入任何文件或记录。
之后用 tests/real/s2a_latency.py（S2A_EMAIL=f07-real@example.com）跑 TED 样本，再用本脚本 compare 与 Groq（S2a after2）对比。
用法（在 services/backend 下）：
  VCO_WX_URL=… VCO_WX_KEY=… .venv/bin/python ../../tests/real/whisperx_real.py setup
  .venv/bin/python ../../tests/real/whisperx_real.py compare
"""

from __future__ import annotations

import json
import os
import sys
import time
from pathlib import Path

import httpx
from sqlalchemy import select

from vco.app import profiles
from vco.config import get_settings
from vco.db import session_scope
from vco.models import ModelProfile, User

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "docs" / "m2" / "WhisperX" / "real"
EMAIL = "f07-real@example.com"
sys.path.insert(0, str(ROOT / "tests" / "real"))


def setup() -> None:
    url, key = os.environ["VCO_WX_URL"], os.environ["VCO_WX_KEY"]
    s = get_settings()
    with session_scope() as db:
        user = db.scalars(select(User).where(User.email == EMAIL)).one()
        pid = profiles.save_profile(db, s, user.id, profiles.ProfileInput(purpose="asr", protocol="whisperx", endpoint=url, model="whisperx", api_key=key))["id"]
        uid = user.id
    t0 = time.time()
    with session_scope() as db, httpx.Client(timeout=60, follow_redirects=False, trust_env=False) as http:
        r = profiles.test_profile(db, s, uid, pid, http)
    took = round(time.time() - t0, 2)
    with session_scope() as db:
        p = db.get(ModelProfile, pid)
        # endpoint_host 只记域名后缀，不记完整地址
        rec = {"at": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "environment": "真实（用户自建 WhisperX，测试账户，本机开发服务）", "protocol": p.protocol, "endpoint_host": "*." + ".".join(httpx.URL(p.endpoint).host.split(".")[-2:]), "capabilities": p.capabilities, "test_status": p.test_status, "test_error_code": p.test_error_code, "usable_for_subtitles": (p.capabilities or {}).get("asr_timestamps") == "supported", "seconds": took, "key_saved_masked": r.get("key_mask")}
    rec["results"] = [{"name": "WhisperX（自建）· 测试连接（真实）", "result": "通过" if rec["usable_for_subtitles"] and not rec["test_error_code"] else "失败", "note": f"能力 {rec['capabilities']}，用时 {took} 秒，错误 {rec['test_error_code']}"}]
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "capability.json").write_text(json.dumps(rec, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(rec, ensure_ascii=False))


def compare() -> None:
    import s2a_quality as Q

    real = ROOT / "docs" / "m2" / "S2a" / "real"
    wx = json.loads((OUT / "latency-ted.json").read_text())  # 由 s2a_latency.py run whisperx ted 生成后移到这里（不放在 S2a 目录）
    gq = json.loads((real / "after2" / "ted.json").read_text())
    with session_scope() as db:
        w_wx = Q.wer(db, wx["version_id"], "ted", 220_000)
    # Groq 那一轮的字幕已在 S2a 结束时按用户要求删除：错词率取 S2a 存档结果（s2a-quality.json）
    w_gq = json.loads((ROOT / "docs" / "m2" / "S2a" / "evidence" / "real" / "s2a-quality.json").read_text())["detail"]["wer_ted"]["after"]
    ok = wx["status"] in ("completed", "partial") and wx["failed_calls"] == 0 and wx["cues_seen"] > 0
    rec = {
        "environment": "真实（本机开发服务；TED 220 秒样本按 1 倍速实时上传模拟边看边录；识别：用户自建 WhisperX（测试账户）对比 Groq whisper-large-v3-turbo（S2a after2，用户账户）；翻译均为 gpt-5.4-mini）",
        "whisperx": {k: wx[k] for k in ("status", "cues_seen", "late_start_s", "first_half_p90_s", "second_half_p90_s", "asr_calls", "asr_audio_s", "failed_calls", "segments")} | {"wer": w_wx},
        "groq": {k: gq[k] for k in ("status", "cues_seen", "late_start_s", "first_half_p90_s", "second_half_p90_s", "asr_calls", "asr_audio_s", "failed_calls", "segments")} | {"wer": w_gq},
        "results": [{"name": "WhisperX（自建）· 边看边出 TED 220 秒（真实）", "result": "通过" if ok else "失败", "note": f"状态 {wx['status']}；{wx['cues_seen']} 句；错词率 {w_wx}（Groq {w_gq}）；迟到中位 / P90 {wx['late_start_s']['median']} / {wx['late_start_s']['p90']} 秒（Groq {gq['late_start_s']['median']} / {gq['late_start_s']['p90']}）；识别调用 {wx['asr_calls']} 次、失败 {wx['failed_calls']}"}],
    }
    (OUT / "ted.json").write_text(json.dumps(rec, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(rec["results"], ensure_ascii=False))


if __name__ == "__main__":
    {"setup": setup, "compare": compare}[sys.argv[1]]()
