"""M4.7 第 3 项（PLAN-006-v2-M4.7-v2）：补标点让第一句字幕晚多少。只测量，不建任务、不访问网站。

- 原文：开发库已存的 X 平台自动字幕原文轨道（只读）：AndrewDai 31 行（英）、42 行（英）、68 行（日）。只读取原文发给模型，不改任何数据。
- 做法：用产品同一套提示词与调用（domain/translation.py build_punct_prompt / build_prompt，adapters/translate.py translate），
  按产品的顺序先“补标点”（第一批 80 行以内即整条）、再“翻译第一批句子”（按补过的标点分句，校验不通过则按原文分句），各计时；每条重复 --repeat 次。
  有补标点时第一句字幕多等的时间 ≈ 补标点那次调用的时间。
- 模型：测试账户 f07-real@example.com 的翻译配置（PLAN Q2：gpt-5.4-mini），密钥只在本进程内解密使用。--fake：模拟模型服务试跑（不花钱，不能当证据）。
- 结果：docs/m4/M4.7/real/punct-latency.json（含每次调用秒数与字词用量）。
用法（在 services/backend 下）：.venv/bin/python ../../tests/real/m4_7_punct_latency.py [--fake] [--repeat 3]
"""

from __future__ import annotations

import argparse
import json
import statistics
import time
from pathlib import Path

from sqlalchemy import select

from vco import security
from vco.adapters import translate as tr
from vco.config import get_settings
from vco.db import session_scope
from vco.domain import translation as T
from vco.models import ModelProfile, ProviderCredential, SourceCue, SourceTrack, User

ROOT = Path(__file__).resolve().parents[2]
EMAIL = "f07-real@example.com"
TRACKS = ["trk_zmmfvusb5ucv4scmxtp4u47q", "trk_x23cvqmis3lyut3ncae6hycg", "trk_pwg2gcsjd54tgpsgffyp2yes"]
TARGET, DOMAIN = "zh-Hans", "general"


def config(fake: bool) -> dict:
    if fake:
        return {"protocol": "openai_compatible", "endpoint": "https://fake.local/v1", "model": "gpt-fake", "key": "fake"}
    s = get_settings()
    with session_scope() as db:
        u = db.scalars(select(User).where(User.email == EMAIL)).one()
        p = db.scalars(select(ModelProfile).where(ModelProfile.owner_id == u.id, ModelProfile.purpose == "translation")).one()
        c = db.get(ProviderCredential, p.credential_id)
        return {"protocol": p.protocol, "endpoint": p.endpoint, "model": p.model, "key": security.decrypt_secret(s, u.id, c.id, c.endpoint, c.encrypted_secret, c.nonce, c.key_version)}


def timed(http, cfg: dict, system: str, user: str) -> tuple[float, str, list]:
    attempts: list = []
    t0 = time.time()
    content = tr.translate(http, cfg["protocol"], cfg["endpoint"], cfg["model"], cfg["key"], system, user, attempts)
    return round(time.time() - t0, 2), content, [{"tokens_in": a.tokens_in, "tokens_out": a.tokens_out, "outcome": a.outcome} for a in attempts]


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--fake", action="store_true")
    ap.add_argument("--repeat", type=int, default=3)
    a = ap.parse_args()
    cfg = config(a.fake)
    out_dir = ROOT / "docs" / "m4" / "M4.7" / ("dry" if a.fake else "real")
    out_dir.mkdir(parents=True, exist_ok=True)
    if a.fake:
        from vco.adapters.fake_provider import fake_http

        client = fake_http()
    else:
        client = tr.http_client()
    runs = []
    with client as http:
        for tid in TRACKS:
            with session_scope() as db:
                track = db.get(SourceTrack, tid)
                rows = db.scalars(select(SourceCue).where(SourceCue.track_id == tid).order_by(SourceCue.start_ms, SourceCue.id)).all()
                cues = [T.Cue(r.cue_id, r.start_ms, r.end_ms, r.text) for r in rows]
                language = track.language
            window = [(c.cue_id, c.text) for c in cues[: T.PUNCT_WINDOW]]
            for i in range(a.repeat):
                p_s, content, p_use = timed(http, cfg, *T.build_punct_prompt(window, language))
                got = T.punctuate_window(window, T.parse_punct(content))
                fixed = [T.Cue(c.cue_id, c.start_ms, c.end_ms, (got or {}).get(c.cue_id, c.text)) for c in cues]
                batch = T.make_batches(T.group_sentences(fixed))[0]
                t_s, _content, t_use = timed(http, cfg, *T.build_prompt(batch, [], TARGET, DOMAIN, None))
                runs.append({"track": tid, "language": language, "lines": len(cues), "repeat": i + 1, "punct_call_s": p_s, "punct_ok": got is not None, "first_batch_sentences": len(batch), "first_translate_call_s": t_s, "usage": {"punct": p_use, "translate": t_use}})
                print(json.dumps(runs[-1], ensure_ascii=False))
    by = {}
    for r in runs:
        by.setdefault(r["track"], []).append(r)
    summary = [
        {"track": t, "lines": rs[0]["lines"], "language": rs[0]["language"], "punct_call_s_median": statistics.median(x["punct_call_s"] for x in rs), "punct_call_s_max": max(x["punct_call_s"] for x in rs), "translate_call_s_median": statistics.median(x["first_translate_call_s"] for x in rs), "punct_ok": sum(x["punct_ok"] for x in rs)}
        for t, rs in by.items()
    ]
    env = "模拟（模拟模型服务，不能当证据）" if a.fake else f"真实（{cfg['model']}，测试账户；已存原文，不访问网站）"
    (out_dir / "punct-latency.json").write_text(json.dumps({"environment": env, "model": cfg["model"], "summary": summary, "runs": runs}, ensure_ascii=False, indent=1))
    print(json.dumps(summary, ensure_ascii=False))


if __name__ == "__main__":
    main()
