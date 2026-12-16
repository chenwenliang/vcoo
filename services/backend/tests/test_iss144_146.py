"""ISS-144、ISS-145、ISS-146（PLAN-015-v1-A+）：翻译与识别结果的检查。

- ISS-144：术语只从合格译文里收——术语原文在某一句原文里、译法在这一句通过检查的译文里（Q5）；
- ISS-145：译文与原文规范化后完全相同、原文够长（4 个词，中日文 2 个字算 1 个词，Q2）判为没翻译（untranslated），
  放行同一种语言、拼写几乎一样的语言组、整行名字、代码网址（Q3）；原文语言不知道时照常检查（Q4）；
- ISS-146：识别语言计票时中日文 2 个字算 1 个词（Q7），语言名称对照表统一用 catalog。

模型调用用 httpx.MockTransport 模拟（不访问外部服务）。
"""

from __future__ import annotations

import json

import httpx
import pytest
from sqlalchemy import func, select

from tests import s3_plugin as P
from tests.conftest import login
from tests.test_audio_path import Capture, Fake, _profiles, _status, _video, drive
from tests.test_engine import talk
from tests.test_human_path import FakeModel, _job, _run, _translation_profile, _upload
from tests.test_human_path import _status as _hstatus
from tests.test_human_path import _video as _hvideo
from vco.adapters import models as M
from vco.config import get_settings
from vco.db import session_scope
from vco.domain import catalog
from vco.domain import translation as T
from vco.models import GlossaryTerm, SourceCue, SubtitleVersion, TranslatedCue
from vco.worker import audio as A
from vco.worker import engine as E
from vco.worker import human
from vco.worker import main as worker


@pytest.fixture(autouse=True)
def _fast(monkeypatch):
    # 与 test_engine 相同：不等真实时间；“嘟嘟”声按音量切段
    monkeypatch.setattr(A, "SETTLE_S", 0.0)
    monkeypatch.setattr("vco.adapters.http_call.time.sleep", lambda s: None)
    P.LIVE.clear()
    yield
    P.LIVE.clear()


def _s(sid: str, text: str) -> T.Sentence:
    return T.Sentence(sid, (T.Cue("c" + sid, 0, 1000, text),))


def _plan(batch, target="zh-Hans", **over) -> human.Plan:
    p = human.Plan("j", "u", None, "openai_compatible", "https://93.184.216.34/v1", "m", "k", batch, [], target, "general", None)
    for k, v in over.items():
        setattr(p, k, v)
    return p


def _reply(items: list[dict], terms: list[dict] | None = None) -> httpx.Response:
    body = {"items": items, **({"terms": terms} if terms is not None else {})}
    return httpx.Response(200, json={"choices": [{"message": {"content": json.dumps(body, ensure_ascii=False)}}], "usage": {"prompt_tokens": 1, "completion_tokens": 1}})


def _client(handler) -> httpx.Client:
    return httpx.Client(transport=httpx.MockTransport(handler))


# ---------------- ISS-144 术语 ----------------


def test_t1_terms_from_misaligned_part_not_kept():
    """第 3 句起错开（抄回的原文对不上）：第 4 句里的术语不收；第 1 句的术语译法在合格译文里，照收"""
    batch = [_s("s1", "Jensen Huang runs the company."), _s("s2", "It makes chips."), _s("s3", "Revenue grew a lot."), _s("s4", "Intel is a rival.")]
    zh = {"s1": "黄仁勋经营这家公司。", "s2": "它生产芯片。", "s3": "收入增长很多。", "s4": "英特尔是对手。"}
    calls = []

    def handler(req):
        items = json.loads(json.loads(req.content)["messages"][-1]["content"])["items"]
        calls.append(items)
        out = []
        for j, it in enumerate(items):
            src = it["text"] if (len(calls) > 1 or j < 2) else batch[min(j + 1, 3)].text  # 整批时第 3 句起抄回的是下一句
            out.append({"id": it["id"], "head": src[:8], "text": zh[it["id"]], "tail": src[-6:]})
        terms = [{"source": "Jensen Huang", "target": "黄仁勋"}, {"source": "Intel", "target": "英特尔"}] if len(calls) == 1 else []
        if len(calls) > 1:
            return _reply([{**o, "text": "重译" + o["text"]} for o in out if o["id"] != "s4"] + [{"id": "s4", "head": "x", "text": "", "tail": "x"}])
        return _reply(out, terms)

    plan = _plan(batch, want_terms=True)
    res = human.call(plan, _client(handler))
    assert res.misaligned == 1 and "s4" not in res.good
    assert T.valid_terms(plan.batch, res.terms, res.good) == [("Jensen Huang", "黄仁勋")]


def test_t2_term_translation_must_appear_in_good_translation():
    batch = [_s("s1", "Nvidia makes chips.")]
    assert T.valid_terms(batch, [("Nvidia", "英伟达")], {"s1": "译Nvidia makes chips."}) == []
    assert T.valid_terms(batch, [("Nvidia", "英伟达")], {"s1": "英伟达生产芯片。"}) == [("Nvidia", "英伟达")]
    assert T.valid_terms(batch, [("Nvidia", "英伟达")], {}) == []  # 这句不合格
    # 拉丁字母的译法按整词：“IA” 不算出现在 “social” 里
    assert T.valid_terms([_s("s1", "AI is social.")], [("AI", "IA")], {"s1": "Le social."}) == []
    assert T.valid_terms([_s("s1", "AI is social.")], [("AI", "IA")], {"s1": "L'IA est sociale."}) == [("AI", "IA")]
    # 夹在中文里的英文译法、中英文之间有无空格（开发库真实样本：“HIV、AIDS和凶杀”、“PDF文件”）
    assert T.valid_terms([_s("s1", "HIV, AIDS, and homicide.")], [("AIDS", "AIDS")], {"s1": "HIV、AIDS和凶杀。"}) == [("AIDS", "AIDS")]
    assert T.valid_terms([_s("s1", "Open the PDFs now.")], [("PDFs", "PDF 文件")], {"s1": "现在打开PDF文件。"}) == [("PDFs", "PDF 文件")]
    assert T.valid_terms([_s("s1", "AIDS is a disease.")], [("AIDS", "AID")], {"s1": "AIDS是一种疾病。"}) == []  # 仍按整词


def test_t3_term_must_be_in_the_same_sentence():
    batch = [_s("s1", "Nvidia makes chips."), _s("s2", "The company is big.")]
    good = {"s1": "它生产芯片。", "s2": "英伟达这家公司很大。"}
    assert T.valid_terms(batch, [("Nvidia", "英伟达")], good) == []


def test_t4_call_error_keeps_only_terms_from_good_sentences():
    """整批里第 2 句不合格；重新请求的小批超时：只收第 1 句（已合格）里的术语"""
    batch = [_s("s1", "Nvidia makes chips."), _s("s2", "Intel is a rival.")]
    calls = []

    def handler(req):
        calls.append(1)
        if len(calls) > 1:
            raise httpx.ReadTimeout("slow", request=req)
        return _reply([{"id": "s1", "text": "英伟达生产芯片。"}, {"id": "s2", "text": ""}], [{"source": "Nvidia", "target": "英伟达"}, {"source": "Intel", "target": "英特尔"}])

    plan = _plan(batch, want_terms=True)
    res = human.call(plan, _client(handler))
    assert res.error is not None and set(res.good) == {"s1"}
    assert T.valid_terms(plan.batch, res.terms, res.good) == [("Nvidia", "英伟达")]


def _audio_job(client, target="zh-Hans", key="key-aplus-001"):
    login(client)
    t, a = _profiles(client)
    body = {"video_id": _video(client), "target_language": target, "domain": {"id": "general"}, "source_path": "audio", "audio_upload": "segments", "translation_profile_id": t, "asr_profile_id": a, "video_meta": {"title": "Demo"}}
    r = client.post("/api/v1/jobs", json=body, headers={"Idempotency-Key": key})
    assert r.status_code == 201, r.text
    job_id = r.json()["job"]["id"]
    worker.process_one("w1")
    return job_id


class TermFake(Fake):
    """译文用固定写法；术语按 terms 返回"""

    def __init__(self, translate, terms, **kw):
        super().__init__(**kw)
        self.translate, self.terms = translate, terms

    def handler(self, req):
        if req.url.path.endswith("/chat/completions"):
            data = json.loads(json.loads(req.content)["messages"][-1]["content"])
            self.tr_calls.append(data)
            return _reply([{"id": i["id"], "text": self.translate(i["text"])} for i in data["items"]], self.terms)
        return super().handler(req)


def test_t2_engine_saves_only_terms_used_in_good_translation(client):
    job_id = _audio_job(client)
    fake = TermFake(lambda t: "英伟达生产芯片。" if "Nvidia" in t else "译" + t, [{"source": "Nvidia", "target": "英伟达"}, {"source": "chips", "target": "晶片"}], asr=lambda d: [{"start": 0.0, "end": min(d, 1.5), "text": "Nvidia makes chips."}])
    cap = Capture(client, job_id)
    cap.send(talk(3))
    drive(fake)
    with session_scope() as db:
        assert db.execute(select(GlossaryTerm.source, GlossaryTerm.target)).all() == [("Nvidia", "英伟达")]  # “晶片”没有出现在译文里


class ReplaceFake(TermFake):
    """翻译期间这一行被更完整的句子替换掉（ISS-046 规则）"""

    def handler(self, req):
        if req.url.path.endswith("/chat/completions") and not self.tr_calls:
            with session_scope() as db:
                db.execute(SourceCue.__table__.delete())
        return super().handler(req)


def test_t1b_engine_terms_of_replaced_sentence_not_kept(client):
    """审查低 4：调用期间被替换掉的句子，译文不写回，里面的术语也不收（_save_terms 在 _drop_replaced 之后）"""
    job_id = _audio_job(client)
    fake = ReplaceFake(lambda t: "英伟达生产芯片。", [{"source": "Nvidia", "target": "英伟达"}], asr=lambda d: [{"start": 0.0, "end": min(d, 1.5), "text": "Nvidia makes chips."}])
    cap = Capture(client, job_id)
    cap.send(talk(3))
    drive(fake)
    assert fake.tr_calls
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(TranslatedCue)) == 0
        assert db.scalar(select(func.count()).select_from(GlossaryTerm)) == 0


def test_t1c_terms_of_merged_sentence_not_kept():
    """审查低 4：重新请求的结果只是重复前一句（算并入上一句）：这句不算合格，里面的术语不收。
    前一句原文没说完（逗号结尾）才算并入（PLAN-015-v1-C3 Q4）"""
    batch = [_s("s1", "Nvidia makes chips,"), _s("s2", "Intel is a rival.")]
    calls = []

    def handler(req):
        calls.append(1)
        terms = [{"source": "Nvidia", "target": "英伟达"}, {"source": "Intel", "target": "芯片"}]
        if len(calls) == 1:
            return _reply([{"id": "s1", "text": "英伟达生产芯片。"}, {"id": "s2", "text": ""}], terms)
        return _reply([{"id": "s2", "text": "生产芯片。"}], terms)

    plan = _plan(batch, want_terms=True)
    res = human.call(plan, _client(handler))
    assert len(calls) == 2 and "s2" in res.merged and "s2" not in res.good
    assert T.valid_terms(plan.batch, res.terms, res.good) == [("Nvidia", "英伟达")]


# ---------------- ISS-145 原样照抄 ----------------


def test_word_count():
    assert T.word_count("This is plain English speech.") == 5
    assert T.word_count("今日はいい天気ですね") == 5  # 10 个字
    assert T.word_count("今天天气好") == 2  # 5 个字
    assert T.word_count("我在 Google 工作") == 3  # 4 个字 + 1 个词
    assert T.word_count("안녕하세요 반갑습니다") == 2  # 韩文用空格分词
    assert T.word_count("♪♪") == 0


def test_t5_t6_t7_copied_long_sentence_is_untranslated():
    assert T.check_item("We worked at Google Brain together.", "We worked at Google Brain together.", "fr", "en") == "untranslated"
    assert T.check_item("We worked at Google Brain together.", "We worked at Google Brain together.", "fr") == "untranslated"  # 不知道原文语言（Q4）
    assert T.check_item("今日はとてもいい天気ですね。", "今日はとてもいい天気ですね。", "zh-Hans", "ja") == "untranslated"
    assert T.check_item("오늘은 날씨가 정말 좋네요 그렇죠", "오늘은 날씨가 정말 좋네요 그렇죠", "zh-Hans", "ko") == "untranslated"
    # 只差标点、大小写、全角半角
    assert T.check_item("We worked at Google Brain together.", "we worked at google brain together", "fr", "en") == "untranslated"
    assert T.check_item("ＡＢＣ テストをしています今日", "ABC テストをしています今日。", "zh-Hans", "ja") == "untranslated"
    assert T.check_item("We worked at Google Brain together.", "Nous avons travaillé chez Google Brain.", "fr", "en") is None


def test_t8_short_copies_released():
    assert T.check_item("Thank you so.", "Thank you so.", "fr", "en") is None  # 3 个词
    assert T.check_item("今日はいい天気", "今日はいい天気", "zh-Hans", "ja") is None  # 7 个字
    assert T.check_item("今日はいい天気だ", "今日はいい天気だ", "zh-Hans", "ja") == "untranslated"  # 8 个字


def test_t9_t10_same_or_similar_language_released():
    s = "This is a plain English sentence."
    assert T.check_item(s, s, "en", "en") is None
    assert T.check_item(s, s, "en-GB", "en-US") is None
    assert T.check_item("我们今天去看电影吧", "我们今天去看电影吧", "zh-Hant", "zh-Hans") is None
    assert T.check_item("Eu não sei o que fazer agora", "Eu não sei o que fazer agora", "pt-PT", "pt-BR") is None
    assert T.check_item("Saya tidak tahu apa itu", "Saya tidak tahu apa itu", "id", "ms") is None
    assert T.check_item("Ja ne znam što je to", "Ja ne znam što je to", "sr", "hr") is None
    assert T.check_item("Jeg ved ikke hvad det er", "Jeg ved ikke hvad det er", "no", "da") is None
    assert T.check_item("Jeg ved ikke hvad det er", "Jeg ved ikke hvad det er", "nb", "da") is None
    assert T.check_item("Saya tidak tahu apa itu", "Saya tidak tahu apa itu", "fr", "ms") == "untranslated"


def test_t10b_same_language_other_codes_released():
    """2026-10-30 用户决定（审查低 2）：同一种语言的不同代码当成同一种语言"""
    assert T.check_item("我哋今日去睇戲好唔好呀", "我哋今日去睇戲好唔好呀", "zh-Hans", "yue") is None
    assert T.check_item("我们今天去看电影好不好", "我们今天去看电影好不好", "yue", "zh-Hant") is None
    assert T.check_item("Hindi ko alam kung ano iyon", "Hindi ko alam kung ano iyon", "fil", "tl") is None
    assert T.check_item("Aku ora ngerti apa iku", "Aku ora ngerti apa iku", "jv", "jw") is None
    assert T.check_item("אני לא יודע מה זה בכלל", "אני לא יודע מה זה בכלל", "he", "iw") is None
    assert T.check_item("Hindi ko alam kung ano iyon", "Hindi ko alam kung ano iyon", "fr", "tl") == "untranslated"
    # 没有大小写的文字写的名单认不出是名字（报告写明的限制）
    assert T.check_item("李明、王芳、张伟、刘洋", "李明、王芳、张伟、刘洋", "ja", "zh") == "untranslated"


def test_t11_names_released_all_caps_checked():
    assert T.check_item("John Smith, Jane Doe, Bob Lee", "John Smith, Jane Doe, Bob Lee", "fr", "en") is None
    assert T.check_item("I DO NOT KNOW WHAT YOU MEAN", "I DO NOT KNOW WHAT YOU MEAN", "fr", "en") == "untranslated"


def test_t12_code_and_urls_released():
    assert T.check_item("See https://example.com/docs for the full guide", "See https://example.com/docs for the full guide", "fr", "en") is None
    assert T.check_item("mail me at someone@example.com about this today", "mail me at someone@example.com about this today", "fr", "en") is None
    assert T.check_item("x = f(a, b) + g(c) * 2 // 3", "x = f(a, b) + g(c) * 2 // 3", "fr", "en") is None


@pytest.mark.parametrize(
    "line",
    [
        "def main(): return foo_bar(x)",
        "npm install --save react-dom",
        "import numpy as np",
        "console.log(user.name)",
        "git commit -m fix bug",
        "from os import path here",
        "class Parser extends the Base",
        "$ sudo apt install python three",
        "set the userName for this one",
        "cd into the folder and run it",
    ],
)
def test_t12b_common_code_lines_released(line):
    """2026-10-30 用户决定（审查中 1）：有代码样子的写法，或以小写的常见命令、代码开头词开头"""
    assert T.check_item(line, line, "fr", "en") is None


@pytest.mark.parametrize(
    "line",
    [
        "for the first time in my life",  # 自动字幕常是全小写：常见英文词开头照常检查
        "from here you can see the city",
        "class is starting now for everyone",
        "Import duties went up again this year",
        "We worked at Google Brain together.",
    ],
)
def test_t12c_ordinary_sentences_still_checked(line):
    assert T.check_item(line, line, "fr", "en") == "untranslated"


def test_existing_codes_unchanged():
    assert T.check_item("We worked at Google Brain.", "We worked at Google Brain.", "zh-Hans", "en") == "wrong_language"
    assert T.check_item("你好世界", "你好世界", "en") == "wrong_language"
    assert T.check_item("Hello world", "Hello world", "zh-Hans") is None


def test_evaluate_passes_source_language():
    s = _s("s1", "This is a plain English sentence.")
    assert T.evaluate([s], {"s1": s.text}, "en", "en")[0] == {"s1": s.text}
    assert T.evaluate([s], {"s1": s.text}, "fr", "en")[0] == {}


def _long_cues(n):
    return [{"start_ms": i * 2000, "end_ms": i * 2000 + 1900, "text": f"This is sentence number {i} here."} for i in range(n)]


def test_t5_t14_human_path_copy_retried_once_then_failed(client):
    login(client)
    pid = _translation_profile(client)
    job_id = _job(client, _hvideo(client), pid, target_language="fr")
    worker.process_one("w1")
    assert _upload(client, job_id, _long_cues(3)).status_code == 200
    fake = FakeModel(transform=lambda it: it["text"])  # 原样交回英文
    _run(fake)
    j = _hstatus(client, job_id)
    assert [len(c) for c in fake.calls] == [3, 3]  # 整批 + 重新请求一次
    assert j["status"] == "failed" and j["progress"]["done"] == 0 and j["progress"]["failed"] == 3
    with session_scope() as db:
        meta = db.scalars(select(SubtitleVersion)).one().generation_metadata
    assert meta["failed_cues"] == 3 and meta["copied_untranslated"] == 6


def test_t9_human_path_same_language_kept(client):
    login(client)
    pid = _translation_profile(client)
    job_id = _job(client, _hvideo(client), pid, target_language="en-GB")
    worker.process_one("w1")
    assert _upload(client, job_id, _long_cues(3)).status_code == 200
    fake = FakeModel(transform=lambda it: it["text"])
    _run(fake)
    assert _hstatus(client, job_id)["status"] == "completed" and len(fake.calls) == 1


class CopyFake(Fake):
    """识别：英文；翻译：原样交回原文"""

    def handler(self, req):
        if req.url.path.endswith("/chat/completions"):
            items = json.loads(json.loads(req.content)["messages"][-1]["content"])["items"]
            self.tr_calls.append(items)
            return _reply([{"id": i["id"], "text": i["text"]} for i in items])
        return super().handler(req)


ENGLISH = lambda d: [{"start": 0.0, "end": min(d, 1.5), "text": "This is plain English speech today."}]  # noqa: E731


def test_t13_auto_source_detected_english_to_english_released(client):
    job_id = _audio_job(client, target="en")
    fake = CopyFake(asr=ENGLISH)
    cap = Capture(client, job_id)
    cap.send(talk(3))
    drive(fake)
    with session_scope() as db:
        meta = db.scalars(select(SubtitleVersion)).one().generation_metadata
    assert int(meta.get("failed_cues", 0)) == 0 and "copied_untranslated" not in meta and len(fake.tr_calls) == 1


def test_t13_auto_source_detected_english_to_french_flagged(client):
    job_id = _audio_job(client, target="fr")
    fake = CopyFake(asr=ENGLISH)
    cap = Capture(client, job_id)
    cap.send(talk(3))
    drive(fake)
    with session_scope() as db:
        meta = db.scalars(select(SubtitleVersion)).one().generation_metadata
    assert meta["failed_cues"] >= 1 and meta["copied_untranslated"] >= 2 and len(fake.tr_calls) == 2


class UnknownLanguageFake(CopyFake):
    """识别服务不返回语言；翻译原样交回原文"""

    def handler(self, req):
        r = super().handler(req)
        if req.url.path.endswith("/audio/transcriptions") and r.status_code == 200:
            body = json.loads(r.content)
            body.pop("language", None)
            return httpx.Response(200, json=body)
        return r


def test_t13b_unknown_source_language_flagged_whole_flow(client):
    """审查低 4：原文语言为“自动”、识别服务也不返回语言（完全不知道）→ 照常检查：英文照抄成“英文”目标也判为没翻译（Q4）"""
    job_id = _audio_job(client, target="en")
    fake = UnknownLanguageFake(asr=ENGLISH)
    cap = Capture(client, job_id)
    cap.send(talk(3))
    drive(fake)
    with session_scope() as db:
        meta = db.scalars(select(SubtitleVersion)).one().generation_metadata
    assert "asr_language" not in meta and "asr_language_locked" not in meta
    assert meta["failed_cues"] >= 1 and meta["copied_untranslated"] >= 2 and len(fake.tr_calls) == 2


def test_t15_probe_unchanged():
    s = T.Sentence("s1", (T.Cue("c1", 0, 2000, M.PROBE_TEXT),))
    assert T.evaluate([s], {"s1": "おはようございます。これは字幕翻訳の短いテストです。"}, M.PROBE_TARGET)[1] == []
    assert T.evaluate([s], {"s1": M.PROBE_TEXT}, M.PROBE_TARGET)[1] == [s]


def test_source_language_of():
    assert catalog.source_language_of("en", None, {}) == "en"
    assert catalog.source_language_of("und", "ja", {}) == "ja"
    assert catalog.source_language_of("und", "und", {"asr_language": "english"}) == "en"
    assert catalog.source_language_of("und", "und", {"asr_language": "welsh", "asr_language_locked": "ja"}) == "ja"
    assert catalog.source_language_of("und", None, {}) is None


# ---------------- ISS-146 识别语言锁定 ----------------


def _vote(version: SubtitleVersion, language: str, texts: list[str]) -> None:
    E._vote_language(version, A.AsrResult(segments=[A.asr.Segment(0.0, 1.0, t) for t in texts], language=language))


def test_t16_t17_cjk_locks_by_characters():
    v = SubtitleVersion(generation_metadata={})
    _vote(v, "japanese", ["今日はいい天気ですね"])
    _vote(v, "japanese", ["明日も晴れるでしょう"])
    assert v.generation_metadata.get("asr_language_locked") == "ja"
    v = SubtitleVersion(generation_metadata={})
    _vote(v, "chinese", ["今天天气好"])
    _vote(v, "chinese", ["明天也很好"])
    assert "asr_language_locked" not in v.generation_metadata  # 每段只有 5 个字
    _vote(v, "chinese", ["今天天气很好"])
    _vote(v, "chinese", ["明天天气也好"])
    assert v.generation_metadata.get("asr_language_locked") == "zh"


def test_t18_t19_codes_from_catalog():
    assert E.lang_code("welsh") == "cy" and E.lang_code("Tagalog") == "tl" and E.lang_code("mandarin") == "zh"
    assert E.lang_code("cantonese") == "yue" and E.lang_code("English") == "en" and E.lang_code("ja") == "ja"
    assert E.lang_code("javanese") is None and E.lang_code("jw") is None  # 审查低 1：未核实识别服务认不认，不送
    assert E.lang_code("hawaiian") is None and E.lang_code("zh-CN") is None and E.lang_code("Klingon") is None and E.lang_code(None) is None
    v = SubtitleVersion(generation_metadata={})
    _vote(v, "welsh", ["Mae hi'n braf heddiw"])
    _vote(v, "welsh", ["Diolch yn fawr iawn"])
    assert v.generation_metadata.get("asr_language_locked") == "cy"


def test_t20_english_rule_unchanged():
    v = SubtitleVersion(generation_metadata={})
    _vote(v, "english", ["Thank you"])
    _vote(v, "english", ["Thank you"])
    assert "asr_language_locked" not in v.generation_metadata  # 每段 2 个词不计票
    _vote(v, "english", ["Thank you all"])
    _vote(v, "english", ["See you soon"])
    assert v.generation_metadata.get("asr_language_locked") == "en"


def test_t16_engine_sends_locked_japanese(client):
    job_id = _audio_job(client)
    sent = []

    class JaFake(Fake):
        def handler(self, req):
            if req.url.path.endswith("/audio/transcriptions"):
                sent.append(b'name="language"\r\n\r\nja' in req.content)
                r = super().handler(req)
                body = json.loads(r.content)
                body["language"] = "japanese"
                return httpx.Response(200, json=body)
            return super().handler(req)

    fake = JaFake(asr=lambda d: [{"start": 0.0, "end": min(d, 1.5), "text": "今日はいい天気ですね"}])
    cap = Capture(client, job_id)
    for _ in range(3):
        cap.send(talk(3))
        drive(fake)
    with session_scope() as db:
        assert db.scalars(select(SubtitleVersion)).one().generation_metadata.get("asr_language_locked") == "ja"
    assert sent[:2] == [False, False] and sent[-1] is True
    assert _status(client, job_id)["status"] in ("running", "partial", "completed")
