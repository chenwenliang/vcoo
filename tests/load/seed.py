"""ISS-181 S0 压测：在压测容器的数据库里直接建好 N 个测试用户（PLAN-025-v3-S0 D3“准备”）。

每人：同意过当前协议的用户、翻译 + 识别两份模拟模型配置（模型名带用户编号 load-u0007 / load-u0007-asr，已通过测试连接）、
一组插件登录（刷新令牌由压测工具像插件一样换访问令牌）。不走注册页面（避免校验码与注册次数限制干扰测量）。
只在压测容器里运行（scripts/load-stack.sh 的环境，模拟模式）：
  docker exec vco-load /venv/bin/python /repo/tests/load/seed.py <人数> /out/users.json
"""

from __future__ import annotations

import json
import sys
from datetime import timedelta

from vco.adapters.fake_provider import fake_resolver
from vco.adapters.models import SUPPORTED
from vco.app import auth, profiles
from vco.app.common import utcnow
from vco.config import fake_model_provider, get_settings
from vco.db import session_scope
from vco.domain.legal import LEGAL_VERSION
from vco.ids import new_id
from vco.models import AuthSession, ModelProfile, User

ENDPOINT = "https://api.load.test/v1"  # 模拟模型不连接任何地址
KEY = "sk-load-test-key"


def model_name(i: int, asr: bool = False) -> str:
    return f"load-u{i:04d}" + ("-asr" if asr else "")


def seed(n: int) -> list[dict]:
    settings = get_settings()
    if not fake_model_provider(settings):
        raise SystemExit("只能在模拟模式的压测环境里运行")
    out = []
    with session_scope() as db:
        now = utcnow()
        for i in range(1, n + 1):
            u = User(id=new_id("usr"), email=f"load{i:04d}@load.test", terms_version=LEGAL_VERSION, terms_accepted_at=now, signup_via="extension")
            db.add(u)
            db.flush()
            for purpose, cap in (("translation", "translate"), ("asr", "asr_timestamps")):
                inp = profiles.ProfileInput(purpose=purpose, protocol="openai_compatible", endpoint=ENDPOINT, model=model_name(i, purpose == "asr"), api_key=KEY)
                pid = profiles.save_profile(db, settings, u.id, inp, resolver=fake_resolver)["id"]
                p = db.get(ModelProfile, pid)
                # 识别配置按“测试连接查过收 Opus”算（ISS-181 S3：插件传 Opus、后端原样转发）
                p.capabilities, p.test_status, p.tested_at = ({cap: SUPPORTED, "asr_opus": SUPPORTED} if purpose == "asr" else {cap: SUPPORTED}), "passed", now
            s = AuthSession(id=new_id("ses"), user_id=u.id, kind="extension", expires_at=now + timedelta(seconds=settings.refresh_token_ttl_s))
            db.add(s)
            db.flush()
            out.append({"user": i, "user_id": u.id, "refresh": auth._issue_refresh(db, s.id)})
    return out


if __name__ == "__main__":
    rows = seed(int(sys.argv[1]))
    with open(sys.argv[2], "w", encoding="utf-8") as f:
        json.dump(rows, f)
    print(f"seeded {len(rows)} users")
