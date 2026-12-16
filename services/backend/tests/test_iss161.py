"""ISS-161（PLAN-020-v1）：原文是中日韩等文字、里面夹着英文名时，术语也认得出。

term_in 改用与 term_used 相同的分界规则（中日韩、泰文等文字算作词的分界）：收术语（valid_terms 原文一侧）
与附进提示（engine._prepare_translate）两处一起改（Q1）；拉丁字母仍按整词比较；已入库的术语不动（Q2）。

模型调用用 httpx.MockTransport 模拟（不访问外部服务）。
"""

from __future__ import annotations

import pytest
from sqlalchemy import select

from tests.test_audio_path import Capture, drive
from tests.test_engine import talk
from tests.test_iss144_146 import TermFake, _audio_job, _fast, _s  # noqa: F401（_fast：与 A+ 相同，不等真实时间、按音量切段）
from vco.db import session_scope
from vco.domain import translation as T
from vco.models import GlossaryTerm, SubtitleVersion


# ---------------- T1–T3、T8 term_in ----------------


@pytest.mark.parametrize(
    ("key", "text"),
    [
        ("google", "我在Google工作"),
        ("google", "私はGoogleで働いています"),
        ("google", "저는 Google에서 일해요"),
        ("google", "ใช้Googleทุกวัน"),
        ("nvidia", "黄仁勋说NVIDIA的GPU"),
        ("gpu", "黄仁勋说NVIDIA的GPU"),
        ("jensen huang", "我见过Jensen Huang先生"),
        ("google", "我在 Google 工作"),  # 有空格：现在就认得出，不变
    ],
)
def test_t1_latin_term_next_to_cjk_found(key, text):
    assert T.term_in(key, text)


@pytest.mark.parametrize(
    ("key", "text"),
    [
        ("ai", "we maintain systems"),
        ("google", "我在Googleplex工作"),
        ("gpt", "用GPT4o写"),
        ("huang", "我见过Jensen Huangs先生"),
        ("英伟达", "这是苹果的芯片"),
    ],
)
def test_t2_whole_word_rule_unchanged(key, text):
    assert not T.term_in(key, text)


def test_t2b_latin_term_in_latin_text_unchanged():
    assert T.term_in("ai", "we maintain ai systems") and T.term_in("jensen huang", "Jensen  Huang said")
    assert T.term_in("c++", "I write C++ daily") and not T.term_in("ai", "AIs")


def test_t3_cjk_terms_still_by_substring():
    assert T.term_in("英伟达", "这是英伟达的芯片") and T.term_in("pdf文件", "打开PDF文件")
    assert T.term_in("ソニー", "ソニーの新製品") and not T.term_in("英伟达", "这是苹果的芯片")


def test_t3b_thai_lao_khmer_terms_by_substring():
    """审查低 1（2026-10-31 用户选 A，接受）：泰文、老挝文、高棉文写的术语按子串认，与译文一侧（A+）一致；短词也会认出"""
    assert T.term_in("ไทย", "ประเทศไทย") and T.term_in("ລາວ", "ປະເທດລາວ") and T.term_in("ខ្មែរ", "ប្រទេសខ្មែរ")
    assert T.term_in("กู", "กูเกิล")  # 可能多认，用户接受
    assert not T.term_in("ไทย", "ประเทศลาว")


@pytest.mark.parametrize(("key", "text"), [("google", ""), ("google", "   "),("google", "　　"), ("google", "我在　Google　工作")])
def test_t8_blank_and_fullwidth_space(key, text):
    assert T.term_in(key, text) is (text.strip() != "")


# ---------------- T7 term_used（译文一侧）不变 ----------------


@pytest.mark.parametrize(
    ("target", "translation", "want"),
    [
        ("AIDS", "HIV、AIDS和凶杀。", True),
        ("PDF 文件", "现在打开PDF文件。", True),
        ("AID", "AIDS是一种疾病。", False),
        ("英伟达", "英伟达生产芯片。", True),
        ("IA", "L'IA est sociale.", True),
        ("IA", "Le social.", False),
        ("Google", "I work at Google.", True),
        ("Google", "I work at Googleplex.", False),
    ],
)
def test_t7_term_used_unchanged(target, translation, want):
    assert T.term_used(target, translation) is want


# ---------------- T4、T5 收术语 ----------------


def test_t4_term_from_cjk_source_kept():
    batch = [_s("s1", "黄仁勋说NVIDIA很强。")]
    assert T.valid_terms(batch, [("NVIDIA", "英伟达")], {"s1": "Jensen Huang says 英伟达 is strong."}) == [("NVIDIA", "英伟达")]
    assert T.valid_terms([_s("s1", "我在Google工作。")], [("Google", "Google")], {"s1": "I work at Google."}) == [("Google", "Google")]


def test_t5_other_conditions_unchanged():
    batch = [_s("s1", "我在Google工作。"), _s("s2", "他很开心。")]
    assert T.valid_terms(batch, [("Google", "谷歌")], {"s1": "I work at Google."}) == []  # 译法没出现在译文里
    assert T.valid_terms(batch, [("Google", "Google")], {"s2": "Google is happy."}) == []  # 不在同一句
    assert T.valid_terms(batch, [("Google", "Google")], {}) == []  # 这句不合格
    assert T.valid_terms(batch, [("Googleplex", "Googleplex")], {"s1": "I work at Googleplex."}) == []  # 原文里没有这个词


# ---------------- T4、T6 引擎整条流程 ----------------


def _asr_texts(*texts):
    n = [0]

    def asr(d):
        t = texts[min(n[0], len(texts) - 1)]
        n[0] += 1
        return [{"start": 0.0, "end": min(d, 1.5), "text": t}]

    return asr


def test_t4_engine_saves_term_from_cjk_source_and_sends_later(client):
    job_id = _audio_job(client, target="en")
    fake = TermFake(lambda t: "I work at Google.", [{"source": "Google", "target": "Google"}], asr=_asr_texts("我在Google工作。", "他离开了Google。"))
    cap = Capture(client, job_id)
    cap.send(talk(3))
    drive(fake)
    with session_scope() as db:
        assert db.execute(select(GlossaryTerm.source, GlossaryTerm.target)).all() == [("Google", "Google")]
    cap.send(talk(3))
    drive(fake)
    assert "glossary" not in fake.tr_calls[0]
    assert any(c.get("glossary") == [{"source": "Google", "target": "Google"}] for c in fake.tr_calls[1:])


def test_t6_engine_attaches_existing_term_next_to_cjk(client):
    """只看附进提示这一处：术语直接入库（不经过收术语），后一批中文原文里紧挨着的英文名要附上"""
    job_id = _audio_job(client, target="en", key="key-iss161-t6")
    fake = TermFake(lambda t: "He left.", [], asr=_asr_texts("他很开心。", "他离开了Google。"))
    cap = Capture(client, job_id)
    cap.send(talk(3))
    drive(fake)
    with session_scope() as db:
        assert db.scalar(select(GlossaryTerm.id)) is None
        vid = db.scalars(select(SubtitleVersion.id)).one()
        db.add(GlossaryTerm(version_id=vid, source="Google", source_key="google", target="Google"))
    cap.send(talk(3))
    drive(fake)
    later = [c for c in fake.tr_calls[1:] if any("Google" in i["text"] for i in c["items"])]
    assert later and all(c.get("glossary") == [{"source": "Google", "target": "Google"}] for c in later)
