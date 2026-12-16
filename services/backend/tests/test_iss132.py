"""ISS-132（PLAN-012-v1）：整批翻译时模型漏翻一句、后面的译文整体错开——要能发现，小批重新请求，绝不把错开的译文写进字幕。

模型调用用 httpx.MockTransport 模拟（不访问外部服务）。模拟模型的译文写成“译”+它实际翻的那句原文，便于逐行核对放没放错。"""

from __future__ import annotations

import pytest

import json

import httpx
from sqlalchemy import select

from tests.conftest import login
from tests.test_human_path import _cues, _job, _status, _translation_profile, _upload, _video
from vco.db import session_scope
from vco.domain import translation as T
from vco.models import SubtitleVersion
from vco.worker import human
from vco.worker import main as worker

# 本文件验的规则与第一批大小无关，数字按 40 句一批写：第一批也按 40 句（ISS-180；第一批先翻 8 句见 test_iss180）
pytestmark = pytest.mark.usefixtures("big_first_batch")


# ---------------- 比对规则 ----------------


def test_echo_matches_exact_and_normalized():
    assert T.echo_matches("Sentence number 3.", "Sentence number 3", "number 3.")
    assert T.echo_matches("Sentence number 3.", "SENTENCE  number", "Number 3")  # 大小写、空白、标点不算
    assert T.echo_matches("只不过日常使用这个亮屏还有触摸的感觉呢，我觉得差异没有这么大。", "只不过日常使", "没有这么大。")
    assert T.echo_matches("ＡＢＣ　テスト１２３", "ABC テスト", "テスト123")  # 全角半角
    assert T.echo_matches("Through this video comparison, you can see", "Thru this video", "you can see")  # 抄错一两个字也接受
    assert T.echo_matches("1 2 3 4 5......", "1 2 3", "4 5......")  # 视频 gUgfS1vkMxw 真有这一行：去掉空格后数字连在一起
    assert T.echo_matches("这次我们专门定制了折iPhone Duo 10000次的设备，", "这次我们专门定", "000次的设备，")


def test_echo_matches_detects_wrong_sentence():
    src = "只不过日常使用这个亮屏还有触摸的感觉呢，我觉得差异没有这么大。"
    nxt = "当然有朋友可能会说500次不够，没问题。"
    assert not T.echo_matches(src, nxt[:6], nxt[-6:])
    assert not T.echo_matches(src, src[:6], nxt[-6:])  # 开头对、结尾是下一句：错开
    assert not T.echo_matches("Sentence number 3.", "Sentence number 4", "number 4.")
    assert not T.echo_matches("Sentence number 3.", "", "number 3.")  # 没抄
    assert T.echo_matches("……", "", "")  # 原文没有文字：无从比对


def test_echo_symbols_only_part_is_not_compared():
    """独立审查低-1：抄回的一段全是符号时只看另一段"""
    assert T.echo_matches("等一下！！！！！！", "等一下！！", "！！！！！！")
    assert T.echo_matches("♪ ♪ ♪ Never gonna give you up", "♪ ♪ ♪", "give you up")
    assert not T.echo_matches("♪ ♪ ♪ Never gonna give you up", "♪ ♪ ♪", "let you down")
    assert not T.echo_matches("等一下！！！！！！", "  ", "！！")  # 开头没抄


def test_parse_echo_takes_same_item_as_text():
    """独立审查低-6：同一编号出现两次时，抄回与译文都取最后一条"""
    content = json.dumps({"items": [{"id": "s1", "head": "a", "text": "x", "tail": "b"}, {"id": "s1", "text": "y"}]})
    assert T.parse_items(content) == {"s1": "y"} and T.parse_echo(content) == {}
    content = json.dumps({"items": [{"id": "s1", "text": "x"}, {"id": "s1", "head": "c", "text": "y", "tail": "d"}]})
    assert T.parse_echo(content) == {"s1": ("c", "d")}


def test_lease_covers_all_calls_of_one_batch():
    """独立审查低-5：一批最多 1 次整批 + 4 个小批重新请求，每次最长 90 秒"""
    from vco.adapters import translate as tr

    assert human.CALL_LEASE_S >= tr.TRANSLATE_TIMEOUT_S * (1 + -(-T.BATCH_SENTENCES // T.RETRY_BATCH))


def test_echo_matches_short_sentences():
    assert T.echo_matches("好。", "好", "好")
    assert T.echo_matches("Yes.", "Yes", "Yes.")
    assert not T.echo_matches("好。", "不", "不")


def test_parse_echo_and_first_misaligned():
    content = json.dumps({"items": [{"id": "s1", "head": "a b", "text": "x", "tail": "b c"}, {"id": "s2", "text": "y"}, {"id": "s3", "head": 1, "text": "z", "tail": "q"}]})
    assert T.parse_echo(content) == {"s1": ("a b", "b c")}
    batch = [T.Sentence(f"s{i}", (T.Cue(f"c{i}", i * 1000, i * 1000 + 900, f"Sentence number {i}."),)) for i in range(1, 5)]
    good = {s.sid: "t" for s in batch}
    echoes = {s.sid: (s.text[:8], s.text[-6:]) for s in batch}
    assert T.first_misaligned(batch, good, echoes) is None
    echoes["s3"] = ("Sentence number 4", "ber 4.")
    assert T.first_misaligned(batch, good, echoes) == 2
    del echoes["s3"]
    assert T.first_misaligned(batch, good, echoes) == 2  # 没抄也算对不上
    assert T.first_misaligned(batch, {"s1": "t"}, {}) == 0


def test_prompt_asks_for_head_and_tail():
    s = T.Sentence("s1", (T.Cue("c1", 0, 1000, "Hello there."),))
    system, _ = T.build_prompt([s], [], "zh-Hans", "general", None)
    assert '"head"' in system and '"tail"' in system and "not translated" in system
    system_g, _ = T.build_prompt([s], [], "zh-Hans", "general", None, glossary=[("a", "b")], want_terms=True)
    assert '"head"' in system_g and '"tail"' in system_g and '"terms"' in system_g


# ---------------- 整个视频自带字幕路径（模拟模型） ----------------


class ShiftModel:
    """mode：ok 正常；shift 从本批第 k 句起漏翻一句、后面整体往前挪（开头照本句原文抄，结尾抄实际翻的那句）；
    shift_always 每次调用都这样；no_echo 不抄原文（旧格式）；hole 第 k 句不抄原文、其余正常。"""

    def __init__(self, mode: str, k: int = 5, first_only: bool = True):
        self.mode, self.k, self.first_only = mode, k, first_only
        self.calls: list[list[dict]] = []

    def handler(self, req: httpx.Request) -> httpx.Response:
        items = json.loads(json.loads(req.content)["messages"][-1]["content"])["items"]
        self.calls.append(items)
        shifting = self.mode == "shift_always" or (self.mode == "shift" and (len(self.calls) == 1 or not self.first_only))
        out = []
        for j, it in enumerate(items):
            used = it
            if shifting and j >= self.k:
                if j + 1 >= len(items):
                    continue  # 漏了一句，最后一条没有
                used = items[j + 1]
            o = {"id": it["id"], "text": "译" + used["text"]}
            if self.mode != "no_echo" and not (self.mode == "hole" and j == self.k):
                o["head"], o["tail"] = it["text"][:8], used["text"][-6:]
            out.append(o)
        content = json.dumps({"items": out}, ensure_ascii=False)
        return httpx.Response(200, json={"choices": [{"message": {"content": content}}], "usage": {"prompt_tokens": 10, "completion_tokens": 8}})

    def factory(self):
        return lambda: httpx.Client(transport=httpx.MockTransport(self.handler))


def _run(fake: ShiftModel, limit=80):
    for _ in range(limit):
        if not worker.process_one("w1", http_factory=fake.factory()):
            return


def _start(client, n=50):
    login(client)
    pid = _translation_profile(client)
    job_id = _job(client, _video(client), pid)
    worker.process_one("w1")
    assert _upload(client, job_id, _cues(n)).json()["accepted"] is True
    return job_id


def _saved(client, job_id):
    return client.get(f"/api/v1/jobs/{job_id}/snapshot").json()["cues"]


def _meta():
    with session_scope() as db:
        return db.scalars(select(SubtitleVersion)).one().generation_metadata or {}


def test_shift_detected_retried_in_small_batches_and_nothing_misplaced(client):
    job_id = _start(client)
    fake = ShiftModel("shift", k=5)
    _run(fake)
    cues = _saved(client, job_id)
    # 每一行的译文都是自己这一行原文的翻译（没有放错位置）
    assert len(cues) == 50 and all(c["target_text"] == "译" + c["source_text"] for c in cues)
    assert _status(client, job_id)["status"] == "completed"
    # 第一批 40 句：前 5 句对得上、第 6 句起都不用；35 句分 4 小批（10、10、10、5）重新请求；第二批 10 句正常
    assert [len(c) for c in fake.calls] == [40, 10, 10, 10, 5, 10]
    assert [c["id"] for c in fake.calls[1]][:1] == [fake.calls[0][5]["id"]]
    assert _meta()["misaligned"] == 1 and "echo_missing" not in _meta()


def test_shift_every_time_leaves_gaps_not_wrong_text(client):
    job_id = _start(client, 20)
    fake = ShiftModel("shift_always", k=2)
    _run(fake)
    cues = _saved(client, job_id)
    assert all(c["target_text"] in ("", "译" + c["source_text"]) for c in cues)  # 绝不写错开的译文
    j = _status(client, job_id)
    assert j["progress"]["failed"] > 0 and j["progress"]["done"] + j["progress"]["failed"] == 20
    assert _meta()["misaligned"] >= 2


def test_model_without_echo_is_used_as_before(client):
    job_id = _start(client, 10)
    fake = ShiftModel("no_echo")
    _run(fake)
    cues = _saved(client, job_id)
    assert all(c["target_text"] == "译" + c["source_text"] for c in cues) and _status(client, job_id)["status"] == "completed"
    assert len(fake.calls) == 1 and _meta()["echo_missing"] == 1 and "misaligned" not in _meta()


def test_one_item_without_echo_is_retried_from_there(client):
    job_id = _start(client, 10)
    fake = ShiftModel("hole", k=3)
    _run(fake)
    assert all(c["target_text"] == "译" + c["source_text"] for c in _saved(client, job_id))
    assert [len(c) for c in fake.calls[:2]] == [10, 7]  # 从没抄的那句起（第 4 句）重新请求


def test_error_in_later_small_batch_keeps_merged_out_of_failed():
    """独立审查中-1：第 1 个小批里已判为“并入上一句”的句子，第 2 个小批出错时不再记成没翻译成功。
    第 2 句前面那句（s1）原文没说完（逗号结尾），才算并入（PLAN-015-v1-C3 Q4）"""
    batch = [T.Sentence(f"s{i}", (T.Cue(f"c{i}", i * 1000, i * 1000 + 900, f"Sentence number {i}{',' if i == 1 else '.'}"),)) for i in range(25)]
    plan = human.Plan("j", "u", None, "openai_compatible", "https://93.184.216.34/v1", "m", "k", batch, [], "zh-Hans", "general", None)
    calls = []

    def handler(req):
        items = json.loads(json.loads(req.content)["messages"][-1]["content"])["items"]
        calls.append(items)
        n = len(calls)
        if n == 3:
            raise httpx.ReadTimeout("slow", request=req)  # 超时：不重试、结果未知，抛出调用错误（“不是 JSON”只会让这一小批不合格，不会中断）
        out = []
        for j, it in enumerate(items):
            if n == 1:  # 第 1 次：从第 2 句起错开（第 2 句起全部交给小批）
                used = items[min(j + 1, len(items) - 1)] if j >= 2 else it
                out.append({"id": it["id"], "head": it["text"][:8], "text": "译" + used["text"], "tail": used["text"][-6:]})
            else:  # 第 2 次（第 1 个小批）：第 1 句只重复前一句的译文，算并入上一句
                text = it["previous"]["translation"] if j == 0 and "previous" in it else "译" + it["text"]
                out.append({"id": it["id"], "head": it["text"][:8], "text": text, "tail": it["text"][-6:]})
        return httpx.Response(200, json={"choices": [{"message": {"content": json.dumps({"items": out}, ensure_ascii=False)}}], "usage": {"prompt_tokens": 1, "completion_tokens": 1}})

    res = human.call(plan, httpx.Client(transport=httpx.MockTransport(handler)))
    assert [len(c) for c in calls] == [25, 10, 10]  # 整批 + 第 1 个小批 + 第 2 个小批（出错，后面的不再请求）
    assert res.error is not None and "s2" in res.merged
    failed = {s.sid for s in res.failed}
    assert "s2" not in failed and failed.isdisjoint(res.good) and failed == {f"s{i}" for i in range(12, 25)}


def test_call_directly_counts_misaligned():
    """不经数据库直接调用 human.call（与真实复现脚本 tests/real/iss132_replay.py new 模式相同的入口）"""
    batch = [T.Sentence(f"s{i}", (T.Cue(f"c{i}", i * 1000, i * 1000 + 900, f"Sentence number {i}."),)) for i in range(12)]
    plan = human.Plan("j", "u", None, "openai_compatible", "https://93.184.216.34/v1", "m", "k", batch, [], "zh-Hans", "general", None)
    fake = ShiftModel("shift", k=4)
    res = human.call(plan, fake.factory()())
    assert res.misaligned == 1 and not res.failed
    assert all(res.good[s.sid] == "译" + s.text for s in batch)
