"""ISS-181 S0.1（PLAN-025-v3-S0 D1）：模拟模型的压测模式。

只有模拟模式（VCO_FAKE_MODEL_PROVIDER=1）与压测开关（VCO_FAKE_MODEL_LOAD=<参数文件>）都开时才生效，生产环境禁止；
没开时模拟模型的回答与原来相同、不等待、不写调用记录。开了时按参数文件的分布等待后再回答，偶发限流 / 超时，每次调用记一行。
"""

from __future__ import annotations

import json
import time
from pathlib import Path

import pytest

from vco.adapters import asr, fake_provider, translate
from vco.adapters.http_call import Attempt, CallError, deadline
from vco.config import fake_model_load, get_settings

REPO = Path(__file__).resolve().parents[3]


def _profile(tmp_path: Path, **over) -> Path:
    p = {
        "seed": 7,
        "translate": {"dist": "lognormal", "median_s": 0.02, "p90_s": 0.04, "max_s": 0.1},
        "punct": {"dist": "uniform", "min_s": 0.01, "max_s": 0.02},
        "asr": {"dist": "uniform", "min_s": 0.01, "max_s": 0.02},
        "rate_limited": 0.0,
        "retry_after_s": 1,
        "timeout": 0.0,
    }
    p.update(over)
    f = tmp_path / "profile.json"
    f.write_text(json.dumps(p))
    return f


@pytest.fixture
def load(monkeypatch, tmp_path):
    """开压测模式：返回（参数文件路径的设置函数，调用记录文件）"""
    log = tmp_path / "calls.jsonl"
    monkeypatch.setenv("VCO_FAKE_MODEL_PROVIDER", "1")
    monkeypatch.setenv("VCO_FAKE_MODEL_LOAD_LOG", str(log))
    fake_provider.reset_load()

    def use(**over) -> Path:
        monkeypatch.setenv("VCO_FAKE_MODEL_LOAD", str(_profile(tmp_path, **over)))
        fake_provider.reset_load()
        return log

    yield use
    fake_provider.reset_load()


def _translate(model: str, ids=("s1", "s2")) -> list[Attempt]:
    attempts: list[Attempt] = []
    user = json.dumps({"items": [{"id": i, "text": f"text {i}"} for i in ids]})
    with fake_provider.fake_http() as http:
        translate.translate(http, "openai_compatible", "https://api.example.com/v1", model, "k", "sys", user, attempts)
    return attempts


def _lines(log: Path) -> list[dict]:
    return [json.loads(x) for x in log.read_text().splitlines()] if log.exists() else []


# ---------------- 开关规则 ----------------


def test_switch_needs_both(monkeypatch, tmp_path):
    f = _profile(tmp_path)
    s = get_settings()
    monkeypatch.setenv("VCO_FAKE_MODEL_LOAD", str(f))
    monkeypatch.setenv("VCO_FAKE_MODEL_PROVIDER", "0")
    assert fake_model_load(s) is None  # 只开压测、没开模拟：不生效
    monkeypatch.setenv("VCO_FAKE_MODEL_PROVIDER", "1")
    assert fake_model_load(s) is not None and fake_model_load(s)[0] == str(f)
    monkeypatch.delenv("VCO_FAKE_MODEL_LOAD")
    assert fake_model_load(s) is None  # 只开模拟：不生效


def test_production_never_load(monkeypatch, tmp_path):
    monkeypatch.setenv("VCO_FAKE_MODEL_PROVIDER", "1")
    monkeypatch.setenv("VCO_FAKE_MODEL_LOAD", str(_profile(tmp_path)))
    assert fake_model_load(get_settings().model_copy(update={"env": "production"})) is None


def test_off_unchanged(monkeypatch, tmp_path):
    """只开模拟模式：回答与原来相同（〔译〕+原文）、不等待、不写调用记录"""
    log = tmp_path / "calls.jsonl"
    monkeypatch.setenv("VCO_FAKE_MODEL_PROVIDER", "1")
    monkeypatch.delenv("VCO_FAKE_MODEL_LOAD", raising=False)
    monkeypatch.setenv("VCO_FAKE_MODEL_LOAD_LOG", str(log))
    fake_provider.reset_load()
    with fake_provider.fake_http() as http:
        assert http.timeout.read == 5.0  # 与原来相同（httpx 默认）
        attempts: list[Attempt] = []
        t = time.monotonic()
        out = translate.translate(http, "openai_compatible", "https://api.example.com/v1", "m", "k", "sys", json.dumps({"items": [{"id": "s1", "text": "hello"}]}), attempts)
    assert time.monotonic() - t < 0.5
    assert json.loads(out)["items"][0]["text"] == "〔译〕hello"
    assert not log.exists()


def test_missing_profile_fails_loudly(load, monkeypatch, tmp_path):
    """参数文件读不了：调用直接报错（不悄悄按不等待回答，否则测出来的数字是错的）"""
    load()
    monkeypatch.setenv("VCO_FAKE_MODEL_LOAD", str(tmp_path / "missing.json"))
    fake_provider.reset_load()
    with pytest.raises(OSError):
        _translate("load-u0001")


# ---------------- 等待、限流、超时 ----------------


def test_seed_repeatable(load, tmp_path):
    load(seed=42)
    a = [fake_provider.load_state().draw("translate") for _ in range(50)]
    fake_provider.reset_load()
    b = [fake_provider.load_state().draw("translate") for _ in range(50)]
    assert a == b
    load(seed=43)
    assert [fake_provider.load_state().draw("translate") for _ in range(50)] != a


def test_distribution(load):
    """真实默认参数：翻译中位约 4.7 秒、90% 约 8.4 秒内、不超过 30 秒；补标点 3.4–5.6 秒；识别 1–4 秒（只抽样，不等待）"""
    import statistics

    load(**json.loads((REPO / "tests/load/model-profile.json").read_text()))
    st = fake_provider.load_state()
    tr = sorted(st.draw("translate")[1] for _ in range(20000))
    assert 4.5 < statistics.median(tr) < 4.9
    assert 8.0 < tr[int(len(tr) * 0.9)] < 8.8
    assert max(tr) <= 30
    pu = [st.draw("punct")[1] for _ in range(2000)]
    assert 3.4 <= min(pu) and max(pu) <= 5.6
    a = [st.draw("asr")[1] for _ in range(2000)]
    assert 1 <= min(a) and max(a) <= 4


def test_outcome_rates(load):
    load(rate_limited=0.01, timeout=0.002)
    st = fake_provider.load_state()
    kinds = [st.draw("translate")[0] for _ in range(100000)]
    assert 0.008 < kinds.count("rate_limited") / len(kinds) < 0.012
    assert 0.0012 < kinds.count("timeout") / len(kinds) < 0.0028


def test_waits_and_logs(load):
    log = load(translate={"dist": "uniform", "min_s": 0.2, "max_s": 0.2})
    t = time.monotonic()
    attempts = _translate("load-u0007", ids=("a1", "a2"))
    assert time.monotonic() - t >= 0.2
    assert attempts[-1].outcome == "ok"
    (row,) = _lines(log)
    assert row["kind"] == "translate" and row["model"] == "load-u0007" and row["outcome"] == "ok"
    assert row["ids"] == ["a1", "a2"]
    assert 0.19 <= row["end"] - row["start"] < 1.0


def test_rate_limited(load):
    log = load(rate_limited=1.0, retry_after_s=2)
    with pytest.raises(CallError) as e:
        _translate("load-u0001")
    assert e.value.code == "model.rate_limited" and e.value.retry_after == 2
    assert [r["outcome"] for r in _lines(log)] == ["rate_limited"]


def test_timeout_waits_until_deadline(load):
    """超时：一直等到这次调用的截止时间，再按超时处理（结果未知，与真实服务不回答时相同）"""
    log = load(timeout=1.0)
    t = time.monotonic()
    with pytest.raises(CallError) as e, deadline(0.3):
        _translate("load-u0001")
    took = time.monotonic() - t
    assert e.value.code == "model.timeout" and e.value.outcome == "unknown"
    assert 0.25 <= took < 2
    assert [r["outcome"] for r in _lines(log)] == ["timeout"]


def test_slow_reply_past_deadline_is_timeout(load):
    """抽到的等待比截止时间长：到截止时间按超时处理（真实代码里也是这样）"""
    log = load(translate={"dist": "uniform", "min_s": 5, "max_s": 5})
    with pytest.raises(CallError) as e, deadline(0.2):
        _translate("load-u0001")
    assert e.value.code == "model.timeout"
    assert [r["outcome"] for r in _lines(log)] == ["timeout"]


def test_punct_and_asr_logged(load):
    log = load()
    with fake_provider.fake_http() as http:
        translate.translate(http, "openai_compatible", "https://api.example.com/v1", "load-u0003", "k", "sys", json.dumps({"lines": [{"id": "c1", "text": "x"}, {"id": "c2", "text": "y"}]}), [])
        segs, _ = asr.transcribe(http, "openai_compatible", "https://api.example.com/v1", "load-u0003-asr", "k", asr.to_wav(b"\0\0" * 16000 * 3), "wav", 16000 * 3, None, "", [])
    assert segs  # 识别照旧按声音长度给句子
    rows = _lines(log)
    assert [r["kind"] for r in rows] == ["punct", "asr"]
    assert rows[0]["ids"] == ["c1", "c2"]
    assert rows[1]["model"] == "load-u0003-asr" and rows[1]["audio_s"] == 3.0
    assert [r["call"] - fake_provider.call_base() for r in rows] == [1, 2]  # 编号 = 本进程起点 + 序号（S2b C3）


def test_asr_tag_reaches_translate_log(load):
    """压测模式：识别的每句末尾带调用序号；之后翻译请求里的句子带着它，记录里列出来自哪几次识别"""
    log = load()
    with fake_provider.fake_http() as http:
        segs, _ = asr.transcribe(http, "openai_compatible", "https://api.example.com/v1", "load-u0004-asr", "k", asr.to_wav(b"\0\0" * 16000 * 5), "wav", 16000 * 5, None, "", [])
    assert segs and all(s.text.endswith(f", call {fake_provider.call_base() + 1}.") for s in segs)
    _translate("load-u0004", ids=("s1",))
    user = json.dumps({"items": [{"id": "s1", "text": segs[0].text}, {"id": "s2", "text": segs[1].text + " " + "Other, call 9."}]})
    with fake_provider.fake_http() as http:
        translate.translate(http, "openai_compatible", "https://api.example.com/v1", "load-u0004", "k", "sys", user, [])
    rows = _lines(log)
    assert rows[1]["calls"] == [] and rows[2]["calls"] == [9, fake_provider.call_base() + 1]  # 从小到大；识别的编号 = 本进程起点 + 序号（S2b C3）


def test_off_asr_text_unchanged(monkeypatch):
    """只开模拟模式：识别文字与原来相同（不带调用序号）"""
    monkeypatch.setenv("VCO_FAKE_MODEL_PROVIDER", "1")
    monkeypatch.delenv("VCO_FAKE_MODEL_LOAD", raising=False)
    fake_provider.reset_load()
    with fake_provider.fake_http() as http:
        segs, _ = asr.transcribe(http, "openai_compatible", "https://api.example.com/v1", "m-asr", "k", asr.to_wav(b"\0\0" * 16000 * 3), "wav", 16000 * 3, None, "", [])
    assert segs[0].text == "Simulated speech 1 of 3.0s."


def test_profile_file_valid():
    """仓库里的参数文件：各类调用都有分布，比例在 0–1 之间"""
    p = json.loads((REPO / "tests/load/model-profile.json").read_text())
    for k in ("translate", "punct", "asr"):
        assert p[k]["dist"] in ("lognormal", "uniform")
    assert 0 <= p["rate_limited"] < 1 and 0 <= p["timeout"] < 1



def test_call_numbers_unique_across_processes(load, monkeypatch):
    """PLAN-025-v4-S2b C3：多个处理程序进程同写一个记录文件时编号不撞号（编号 = 进程号 × 一千万 + 本进程序号）"""
    log = load()
    seen = []
    for pid in (101, 102):
        monkeypatch.setattr(fake_provider.os, "getpid", lambda pid=pid: pid)
        st = fake_provider.LoadState({"seed": 1}, "")
        seen += [st.next_call(), st.next_call()]
    assert seen == [101 * 10**7 + 1, 101 * 10**7 + 2, 102 * 10**7 + 1, 102 * 10**7 + 2]
    assert len(set(seen)) == 4
