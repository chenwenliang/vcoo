"""ISS-257（PLAN-050-v1）：模型抄回原文开头 / 结尾时，在要求的 3 个词（无空格的原文 6 个字）之外夹进原文别处的词，
正确的译文被当成错开、这一句永远是缺口。改为开头、结尾各自判断：原来的比对通过，或只取要求的那一部分再比一次通过。
真正错开、截短后只剩符号、单词抄错、数字对不上等仍判为对不上。

本机后端测试库，模拟环境：模型调用用 httpx.MockTransport 模拟（不访问外部服务）。"""

from __future__ import annotations

import json

import httpx
import pytest
from sqlalchemy import select, update

from tests.conftest import login
from tests.test_audio_path import Capture, Fake, _profiles
from tests.test_engine import _parallel, drive, talk  # noqa: F401（_parallel 自动使用：并行方式）
from tests.test_human_path import _job, _status, _translation_profile, _upload, _video
from tests.test_iss133 import _chat
from tests.test_profiles import provider, save  # noqa: F401  provider 为测试夹具
from vco.db import session_scope
from vco.domain import translation as T
from vco.models import SourceCue, SubtitleVersion, TranslatedCue
from vco.worker import main as worker

# 开发库里这一句（X 视频 5:33–5:54）的三行原文；真实模型每次都抄回结尾 “feedback and then it”
LINES = [
    "you have automation you don't have a bot and you don't have an agent unless you have a learning loop",
    "a learning loop is a process where you define an outcome it generates the results",
    "and at one point there is feedback that feedback is fed back into the initial prompt and then it",
]
REAL = " ".join(LINES)
REAL_TAIL = "feedback and then it"
CJK = "只不过日常使用这个亮屏还有触摸的感觉呢，我觉得差异没有这么大。"


# ---------------- 比对规则 ----------------


def test_real_sentence_tail_with_word_from_elsewhere():
    assert T.echo_matches(REAL, "you have automation", REAL_TAIL)
    assert T.echo_matches(REAL, "you have automation", "and then it")  # 照要求抄：本来就对上


def test_words_from_elsewhere_after_head_and_in_cjk():
    assert T.echo_matches(REAL, "you have automation learning", "and then it")  # 开头后面夹进别处的词
    assert T.echo_matches(REAL, "you have automation agent loop", "and then it")
    assert T.echo_matches(CJK, "只不过日常使差异没有", "没有这么大。")  # 原文没有空格：按 6 个字取
    assert T.echo_matches(CJK, "只不过日常使", "亮屏触摸差异没有这么大。")


def test_adjacent_extra_words_still_match():
    """连着多抄相邻的词：改前本来就对上，改后不变"""
    assert T.echo_matches(REAL, "you have automation", "into the initial prompt and then it")
    assert T.echo_matches(REAL, "you have automation you don't have", "prompt and then it")


def test_head_and_tail_judged_separately():
    """开头只有原来的比对能通过（截出的 “so as you” 对不上），结尾只有截短后能通过：逐段判断，仍算对上"""
    head = "so as you have automation you don't have a bot"
    assert T.echo_matches(REAL, head, REAL_TAIL)


@pytest.mark.parametrize(
    ("source", "head", "tail"),
    [
        (REAL, "you have automation", "so as you think"),  # 结尾来自别的句子
        (REAL, "you have automation", "feedback so as you think"),  # 多了词，截出的部分仍来自别的句子
        (REAL, "you have automation", "and then it goes"),  # 结尾后面多了下一句的词：已知限度，不放过
        (REAL, "you have automation", "prompt and feedback then it"),  # 要求的 3 个词本身抄乱：已知限度，不放过
        ("Never gonna give you up", "Never gonna give", "let you down ♪ ♪ ♪"),  # 纯符号不算词，不截短
        ("♪ ♪ ♪ Never gonna give you up", "♪ ♪ ♪", "let you down ♪ ♪ ♪"),
        ("Well thank you", "Well thank you", "so as you ♪ ♪"),  # 符号也算词时后 3 个是 “you ♪ ♪”、会放过（独立审查中-1）
        (REAL, "you have automation", "you have automation the initial prompt"),  # 第二次比对按截出部分的长度定位置（独立审查低-2）
        ("Supercalifragilistic expialidocious is a word", "Superman", "is a word"),  # 原文有空格：一个词不按字截短
        ("In that year the total was 2019", "In that year", "year total was 2020"),  # 截出的部分里数字对不上
        (CJK, "当然有朋友可能", "没有这么大。"),  # 原文没有空格：截出的 6 个字仍对不上
    ],
)
def test_still_misaligned(source, head, tail):
    assert not T.echo_matches(source, head, tail)


def test_known_limit_number_in_dropped_words():
    """被截掉的多余词里的数字不再检查，与模型只抄 “and then it” 时相同（PLAN-050-v1 第三节，已知限度）"""
    assert T.echo_matches("In that year it was 2019 and then it", "In that year", "2020 and then it")


def test_prompt_matches_constants():
    """提示里 “first” 与 “3 words” 之间有换行：先合并空白再比"""
    p = " ".join(T.SYSTEM_PROMPT.split())
    for x in (f"first {T.ECHO_WORDS} words", f"first {T.ECHO_CHARS} characters", f"last {T.ECHO_WORDS} words", f"last {T.ECHO_CHARS} characters"):
        assert x in p, x


# ---------------- 视频自带字幕路径：generate 任务（模拟模型） ----------------


class InsertModel:
    """译文 = “译” + 原文；开头抄前 3 个词；以 “and then it” 结尾的句子结尾抄成 “feedback and then it”，其余抄后 3 个词"""

    def __init__(self):
        self.calls: list[list[dict]] = []

    def handler(self, req: httpx.Request) -> httpx.Response:
        items = json.loads(json.loads(req.content)["messages"][-1]["content"])["items"]
        self.calls.append(items)
        out = []
        for it in items:
            w = it["text"].split()
            tail = REAL_TAIL if it["text"].endswith("and then it") else " ".join(w[-3:])
            out.append({"id": it["id"], "head": " ".join(w[:3]), "text": "译" + it["text"], "tail": tail})
        content = json.dumps({"items": out}, ensure_ascii=False)
        return httpx.Response(200, json={"choices": [{"message": {"content": content}}], "usage": {"prompt_tokens": 10, "completion_tokens": 8}})

    def factory(self):
        return lambda: httpx.Client(transport=httpx.MockTransport(self.handler))


def _meta() -> dict:
    with session_scope() as db:
        return db.scalars(select(SubtitleVersion)).one().generation_metadata or {}


def test_generate_job_writes_the_sentence(client):
    login(client)
    job_id = _job(client, _video(client), _translation_profile(client))
    worker.process_one("w1")
    cues = [{"start_ms": 0, "end_ms": 1900, "text": "Sentence number 0."}]
    cues += [{"start_ms": 2000 + i * 2000, "end_ms": 3900 + i * 2000, "text": x} for i, x in enumerate(LINES)]  # 三行合成一句
    cues += [{"start_ms": 10_000, "end_ms": 11_900, "text": "Sentence number 4."}]
    assert _upload(client, job_id, cues).json()["accepted"] is True
    fake = InsertModel()
    for _ in range(50):
        if not worker.process_one("w1", http_factory=fake.factory()):
            break
    assert [it["text"] for it in fake.calls[0]] == ["Sentence number 0.", REAL, "Sentence number 4."]
    assert len(fake.calls) == 1  # 一次就合格，不再小批重新请求
    saved = client.get(f"/api/v1/jobs/{job_id}/snapshot").json()["cues"]
    assert len(saved) == 5 and all(c["target_text"] for c in saved)
    assert _status(client, job_id)["status"] == "completed"
    assert _meta().get("misaligned", 0) == 0


# ---------------- 录音路径：已有缺口的字幕，新建补缺口任务（fill_gaps）补上（模拟模型） ----------------


class EchoFake(Fake):
    """识别：每段都是这一句的第三行原文；翻译：wrong 结尾抄成别的句子（真正对不上），insert 结尾夹进别处的词"""

    def __init__(self, mode: str):
        super().__init__(asr=lambda d: [{"start": 0.0, "end": min(d, 1.5), "text": LINES[2]}])
        self.mode = mode

    def handler(self, req: httpx.Request) -> httpx.Response:
        if req.url.path.endswith("/audio/transcriptions"):
            return super().handler(req)
        items = json.loads(json.loads(req.content)["messages"][-1]["content"])["items"]
        self.tr_calls.append(items)
        out = []
        for it in items:
            w = it["text"].split()
            tail = "so as you think" if self.mode == "wrong" else REAL_TAIL
            out.append({"id": it["id"], "head": " ".join(w[:3]), "text": "译" + it["text"], "tail": tail})
        content = json.dumps({"items": out, "terms": []}, ensure_ascii=False)
        return httpx.Response(200, json={"choices": [{"message": {"content": content}}], "usage": {"prompt_tokens": 10, "completion_tokens": 8}})


def _audio_job(client, vid, profiles, key, **over):
    t, a = profiles
    body = {"video_id": vid, "target_language": "zh-Hans", "domain": {"id": "general"}, "source_path": "audio", "audio_upload": "segments", "translation_profile_id": t, "asr_profile_id": a, "video_meta": {"title": "Demo"}, **over}
    r = client.post("/api/v1/jobs", json=body, headers={"Idempotency-Key": key})
    assert r.status_code == 201, r.text
    return r.json()["job"]["id"]


def _finalized(ver: str) -> set[str]:
    with session_scope() as db:
        return set(db.scalars(select(TranslatedCue.cue_id).where(TranslatedCue.version_id == ver, TranslatedCue.finalized.is_(True))).all())


def test_fill_gaps_job_fills_existing_gap(client):
    login(client)
    profiles = _profiles(client)
    vid = _video(client, duration_ms=30_000)
    first = _audio_job(client, vid, profiles, "key-iss257-a-001")
    worker.process_one("w1")
    Capture(client, first).send(talk(9))
    client.post(f"/api/v1/jobs/{first}/capture-end", json={"reason": "closed"})
    bad = EchoFake("wrong")
    drive(bad)
    ver = client.get(f"/api/v1/jobs/{first}").json()["version_id"]
    assert bad.tr_calls and not _finalized(ver)  # 真正对不上：一句都不写，记缺口
    with session_scope() as db:
        v = db.get(SubtitleVersion, ver)
        misaligned = (v.generation_metadata or {}).get("misaligned", 0)
        assert misaligned >= 2  # 整批 + 小批重新请求，都对不上
        db.execute(update(SubtitleVersion).where(SubtitleVersion.id == ver).values(status="partial"))
    good = EchoFake("insert")
    job = _audio_job(client, vid, profiles, "key-iss257-a-002", continue_version_id=ver)  # 补上缺的部分 / 在原站接着生成
    worker.process_one("w1")
    Capture(client, job, media_ms=9_000).send(talk(3))
    drive(good)
    assert good.tr_calls
    with session_scope() as db:
        old = db.scalars(select(SourceCue.cue_id).join(SubtitleVersion, SubtitleVersion.source_track_id == SourceCue.track_id).where(SubtitleVersion.id == ver, SourceCue.start_ms < 9_000)).all()
        assert old and set(old) <= _finalized(ver)  # 原来的缺口补上了
        assert (db.get(SubtitleVersion, ver).generation_metadata or {}).get("misaligned", 0) == misaligned  # 这次没有再判错开
        texts = db.scalars(select(TranslatedCue.target_text).where(TranslatedCue.version_id == ver, TranslatedCue.cue_id.in_(old))).all()
        assert len(texts) == len(old) and all(t.strip() for t in texts)  # 一句由几行组成时译文分到各行，每行都有


# ---------------- 测试连接（翻译用途） ----------------


@pytest.mark.parametrize(
    ("tail", "status", "code"),
    [
        ("Good morning the subtitle translation.", "passed", None),  # 结尾前面夹进别处的词：通过
        ("subtitle translation is here", "failed", "model.echo_mismatch"),  # 结尾后面多了别的词：仍不通过
    ],
)
def test_probe_with_words_from_elsewhere(client, provider, tail, status, code):  # noqa: F811
    login(client)
    pid = save(client).json()["id"]
    provider.handler = _chat("Good morning. This", tail)
    r = client.post(f"/api/v1/model-profiles/{pid}/test").json()
    assert r["test_status"] == status and r["test_error_code"] == code
    assert r["capabilities"] == ({"translate": "supported"} if status == "passed" else {})
