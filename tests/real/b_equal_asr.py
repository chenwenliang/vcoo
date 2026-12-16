"""S2b 本机等长重测（S1 遗留）：同一段视频时间，预读（8 倍速、48 kHz 录、前后多取 1 秒）还原的声音与原始声音，窗口等长，
各送一次识别，比较文字（看结尾是否整句缺失）。账户：用户账户（Groq，用户 2026-10-12 确认 Q4），密钥只在进程内解密使用。
用法（在 services/backend 下）：.venv/bin/python ../../tests/real/b_equal_asr.py <前缀，如 ../../docs/m2/S2b/real/b-equal/ted-4-36>
结果：<前缀>.json
"""

from __future__ import annotations

import difflib
import json
import re
import sys
import wave

from sqlalchemy import select

from vco import security
from vco.adapters import asr
from vco.config import get_settings
from vco.db import session_scope
from vco.models import ModelProfile, ProviderCredential, User

EMAIL = "test-account@example.com"


def words(t: str) -> list[str]:
    return re.findall(r"[a-z0-9']+", t.lower())


def main() -> None:
    prefix = sys.argv[1]
    s = get_settings()
    with session_scope() as db:
        u = db.scalars(select(User).where(User.email == EMAIL)).one()
        p = db.scalars(select(ModelProfile).where(ModelProfile.owner_id == u.id, ModelProfile.purpose == "asr")).one()
        c = db.get(ProviderCredential, p.credential_id)
        key = security.decrypt_secret(s, u.id, c.id, c.endpoint, c.encrypted_secret, c.nonce, c.key_version)
        proto, endpoint, model = p.protocol, p.endpoint, p.model
    out = {"model": model, "environment": "真实（Groq，用户账户；本机样本，不访问网站）"}
    with asr.http_client() as http:
        for k in ("orig", "b"):
            with wave.open(f"{prefix}.{k}.wav") as w:
                pcm = w.readframes(w.getnframes())
            attempts: list = []
            segs, lang = asr.transcribe(http, proto, endpoint, model, key, pcm, "en", "", attempts)
            out[k] = {"seconds": round(len(pcm) / 32000, 2), "text": " ".join(x.text.strip() for x in segs), "last_segment": segs[-1].text.strip() if segs else "", "calls": len(attempts)}
    a, b = words(out["orig"]["text"]), words(out["b"]["text"])
    sm = difflib.SequenceMatcher(a=a, b=b)
    edits = sum(max(i2 - i1, j2 - j1) for op, i1, i2, j1, j2 in sm.get_opcodes() if op != "equal")
    out["word_error_rate_vs_orig"] = round(edits / max(1, len(a)), 3)
    out["orig_words"], out["b_words"] = len(a), len(b)
    out["tail_orig"], out["tail_b"] = " ".join(a[-8:]), " ".join(b[-8:])
    with open(f"{prefix}.json", "w") as f:
        json.dump(out, f, ensure_ascii=False, indent=2)
    print(json.dumps({k: v for k, v in out.items() if k not in ("orig", "b")}, ensure_ascii=False))


if __name__ == "__main__":
    main()
