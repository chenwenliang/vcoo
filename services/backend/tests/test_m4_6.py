"""M4.6（PLAN-006-v2-M4.6）字幕切段与分句质量：
- ISS-080：切下的一段末尾伸进已识别的部分时截掉、开头已识别过的部分记为已覆盖——所有来源（a / b / c）、所有任务（不只接着生成）；
- ISS-071：识别结果一行之内的句末拆开的小漏洞（日文句号后带空格、句末 No. / etc.）；
- ISS-031 ④：规则拆行时“很 / 更 / 最”在前面断开；
- ISS-086：几乎没有标点的字幕原文，翻译前先请模型补标点（逐字校验）。

模型调用用 httpx.MockTransport 模拟（不访问外部服务）。复用 test_audio_path / test_engine / test_s2b_sources 的模拟插件与模拟服务。
"""

from __future__ import annotations

from sqlalchemy import func, select

from tests.test_audio_path import Capture, Fake, _start, speech
from tests.test_engine import _parallel, drive, talk  # noqa: F401（_parallel 为自动夹具）
from tests.test_s2b_sources import _pos
from vco.db import session_scope
from vco.models import AsrSegment, Job, SourceCue

# ---------------- ISS-080 ----------------


def _sent_after(fake: Fake, n: int) -> float:
    return sum(fake.asr_calls[n:])


def _starts(job_id: str) -> list[int]:
    with session_scope() as db:
        return sorted(db.scalars(select(SourceCue.start_ms)).all())


def test_ahead_segment_tail_trimmed_where_already_recognized(client):
    """字幕缓冲（b）：先拿到 10–22 秒并识别完，再拖回 0 秒拿到 0–12 秒——只识别 0–10 秒，跨过 10 秒的那段不整段再识别（ISS-080）"""
    job_id = _start(client)
    _pos(client, job_id, 10_000)
    Capture(client, job_id, media_ms=10_000).send(talk(12), source="b")
    fake = Fake()
    drive(fake)
    n = len(fake.asr_calls)
    _pos(client, job_id, 0, epoch=1)
    Capture(client, job_id, media_ms=0, epoch=1, frame=10**6).send(talk(12), source="b")
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "user"})
    drive(fake)
    assert _sent_after(fake, n) <= 10.2, fake.asr_calls[n:]
    with session_scope() as db:
        segs = db.execute(select(AsrSegment.status, AsrSegment.media_start_ms, AsrSegment.media_end_ms).where(AsrSegment.epoch == 1)).all()
    assert all(e <= 10_100 for st, s, e in segs if st == "done"), segs


def test_ahead_source_a_tail_trimmed_too(client):
    """YouTube 播放器已下载的声音（来源 A）同样截断（Plan 要求三种来源各一例；边看边录按用户决定不截，见下一项）"""
    job_id = _start(client)
    _pos(client, job_id, 10_000)
    Capture(client, job_id, media_ms=10_000).send(talk(12), source="a")
    fake = Fake()
    drive(fake)
    n = len(fake.asr_calls)
    _pos(client, job_id, 0, epoch=1)
    Capture(client, job_id, media_ms=0, epoch=1, frame=10**6).send(talk(12), source="a")
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "user"})
    drive(fake)
    assert _sent_after(fake, n) <= 10.2, fake.asr_calls[n:]


def test_live_replay_not_trimmed_keeps_whole_sentence(client):
    """边看边录（c）重看不截（用户 2026-10-18 决定，M4.6 独立审查中 2）：第一次从 10 秒（句子中间）开始看，拖回 5.5 秒重看时，
    跨过 10 秒的那段整段重新识别，以便整句替换上次的半句（ISS-046 的另一个方向）"""
    job_id = _start(client)
    cap = Capture(client, job_id, media_ms=10_000)
    cap.send(talk(12))
    fake = Fake()
    drive(fake)
    n = len(fake.asr_calls)
    cap.seek(5_500)
    cap.send(talk(12))
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "user"})
    drive(fake)
    assert _sent_after(fake, n) > 4.7, fake.asr_calls[n:]  # 跨过 10 秒的那段整段送识别（截断时只有 5.5–10 秒，约 4.5 秒）


def test_short_gap_before_recognized_part_not_sent_and_no_duplicate(client):
    """回退时播放器从 9.7 秒给声音、已识别部分从 10 秒开始：0.3 秒空档不单独送识别，也不多出一句重复字幕（M4.3 OpenAIDevs）"""
    job_id = _start(client)
    _pos(client, job_id, 10_000)
    Capture(client, job_id, media_ms=10_000).send(talk(12), source="b")
    fake = Fake(asr=lambda d: [{"start": 0.0, "end": min(d, 2.4), "text": "Hello there."}])
    drive(fake)
    before = _starts(job_id)
    n = len(fake.asr_calls)
    _pos(client, job_id, 9_700, epoch=1)
    Capture(client, job_id, media_ms=9_700, epoch=1, frame=10**6).send(speech([(0.3, True)]) + talk(9), source="b")
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "user"})
    drive(fake)
    assert len(fake.asr_calls) == n, fake.asr_calls[n:]
    assert _starts(job_id) == before
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(AsrSegment).where(AsrSegment.epoch == 1, AsrSegment.status == "pending")) == 0


# ---------------- ISS-071 ----------------


def test_split_lines_small_gaps():
    """ISS-049 已有的行内拆句补两处小漏洞（开发库 10-12 后没拆开的行）：日文句号后带空格；句末 No. / etc. 后接大写"""
    from vco.adapters.asr import Segment as S
    from vco.worker import engine as E

    texts = lambda segs: [x.text for x in E.split_lines(segs)]  # noqa: E731
    assert texts([S(0.0, 4.0, "あ、笑ってる。 あ、なんかやってる。")]) == ["あ、笑ってる。", "あ、なんかやってる。"]
    assert texts([S(0.0, 4.0, "No. We're really excited about it.")]) == ["No.", "We're really excited about it."]
    assert texts([S(0.0, 4.0, "Greek etc. Every time it's like this")]) == ["Greek etc.", "Every time it's like this"]
    # 仍然不拆：编号 No. 5、称呼、首字母缩写（分不清 “U.S. Army” 与 “L.A. We”，宁可不拆）
    assert texts([S(0.0, 4.0, "Look at No. 5 and Mr. Smith at the U.S. Army base.")]) == ["Look at No. 5 and Mr. Smith at the U.S. Army base."]
    assert texts([S(0.0, 4.0, "Dan is back from L.A. We want to ask you")]) == ["Dan is back from L.A. We want to ask you"]
    out = E.split_lines([S(1.0, 5.0, "あ、笑ってる。 あ、なんかやってる。")])
    assert out[0].start_s == 1.0 and out[-1].end_s == 5.0 and out[0].end_s == out[1].start_s  # 时间按文字长度分，首尾不变


# ---------------- ISS-031 ④ ----------------


def _cues(*durations: int):
    from vco.domain import translation as T

    return tuple(T.Cue(f"c{i}", 0, d, "") for i, d in enumerate(durations))


def test_rule_split_breaks_before_degree_words():
    """模型按行给的译文不合格、退回规则拆行时：“很 / 更 / 最”不在后面断开，改在前面断开（开发库例子）"""
    from vco.domain import translation as T

    assert T.split_translation("这是我这辈子见过最荒唐的事。", _cues(9_000, 5_000)) == ["这是我这辈子见过", "最荒唐的事。"]
    for text, durs in (("追求意义比试图逃避不适更有益于健康。", (12_000, 6_000)), ("因为我也会向大家提出很多问题", (10_000, 4_000)), ("可以通过更新曾遭遇安全漏洞的账户", (3_000, 12_000))):
        parts = T.split_translation(text, _cues(*durs))
        assert "".join(parts) == text and not any(p[-1] in "很更最" for p in parts[:-1]), parts


def test_degree_word_inside_a_word_not_split():
    """“变更 / 変更 / 真っ最中”：程度词是词的后一个字，前面不断开（独立审查中 3）"""
    from vco.domain import translation as T

    for text in ("我们需要尽快变更账户的安全设置", "設定を変更してください今すぐ", "会議の真っ最中に電話が来た"):
        for durs in ((6_000, 8_000), (8_000, 6_000), (5_000, 5_000)):
            parts = T.split_translation(text, _cues(*durs))
            assert not any(a[-1] in "变変っ" and b[0] in "更最" for a, b in zip(parts, parts[1:])), parts


def test_edited_split_breaks_before_degree_words():
    """你改过的整句拆回各行用同一张表：同样在“最”前面断开"""
    from vco.domain import sentences as SE

    assert SE.split_edited("这是我这辈子见过最荒唐的事。", [9_000, 5_000]) == ["这是我这辈子见过", "最荒唐的事。"]


# ---------------- ISS-086 ----------------

import json  # noqa: E402

import httpx  # noqa: E402

from tests.conftest import login  # noqa: E402
from tests.test_human_path import _job as _hjob  # noqa: E402
from tests.test_human_path import _translation_profile, _upload  # noqa: E402
from tests.test_human_path import _video as _hvideo  # noqa: E402
from vco.domain import translation as T  # noqa: E402
from vco.models import ModelProfile, SourceTrack, SubtitleVersion, TranslatedCue, UsageRecord  # noqa: E402
from vco.worker import human  # noqa: E402
from vco.worker import main as worker  # noqa: E402


class PunctModel:
    """补标点请求（{"lines": [...]}）按 punct(lines) 返回，或按 punct_plan 依次注入错误；翻译请求返回“译+原文”。
    kinds 记下每次请求的种类与内容（p：补标点的行编号 / t：翻译的句子原文）"""

    def __init__(self, punct=None, punct_plan=None, on_translate=None):
        self.kinds: list[tuple[str, list]] = []
        self.punct = punct or (lambda lines: [{"id": x["id"], "text": x["text"] + "."} for x in lines])
        self.punct_plan = list(punct_plan or [])
        self.on_translate = on_translate

    def handler(self, req: httpx.Request) -> httpx.Response:
        body = json.loads(json.loads(req.content)["messages"][-1]["content"])
        if "lines" in body and "items" not in body:
            self.kinds.append(("p", [x["id"] for x in body["lines"]]))
            action = self.punct_plan.pop(0) if self.punct_plan else None
            if isinstance(action, httpx.Response):
                return action
            if action == "timeout":
                raise httpx.ReadTimeout("t", request=req)
            if callable(action):
                action()
            content = json.dumps({"lines": self.punct(body["lines"])}, ensure_ascii=False)
        else:
            self.kinds.append(("t", [x["text"] for x in body["items"]]))
            if self.on_translate:
                self.on_translate()
            content = json.dumps({"items": [{"id": x["id"], "text": "译" + x["text"]} for x in body["items"]]}, ensure_ascii=False)
        return httpx.Response(200, json={"choices": [{"message": {"content": content}}], "usage": {"prompt_tokens": 10, "completion_tokens": 8}})

    def factory(self):
        return lambda: httpx.Client(transport=httpx.MockTransport(self.handler))


def _prun(fake: PunctModel, limit=200):
    from tests.test_audio_path import _wake

    for _ in range(limit):
        _wake()
        if not worker.process_one("w1", http_factory=fake.factory()):
            return


def _raw(n: int, step=2000, start=0):
    """没有标点的字幕（像 X 平台自动字幕）"""
    return [{"start_ms": start + i * step, "end_ms": start + i * step + step - 100, "text": f"word number {i} and more"} for i in range(n)]


def _caption_job(client, cues, key="key-m46-001", vid="dQw4w9WgXcQ", target="zh-Hans", login_first=True, pid=None):
    if login_first:
        login(client)
    pid = pid or _translation_profile(client)
    job_id = _hjob(client, _hvideo(client, vid), pid, key=key, target_language=target)
    worker.process_one("w1")
    assert _upload(client, job_id, cues).json()["accepted"] is True
    return job_id, pid


def _punct_state(job_id):
    with session_scope() as db:
        v = db.scalars(select(SubtitleVersion)).first()
        return dict(db.get(SourceTrack, v.source_track_id).origin_evidence.get("punct") or {})


def _texts():
    with session_scope() as db:
        return [c.text for c in db.scalars(select(SourceCue).order_by(SourceCue.start_ms))]


def _status(client, job_id):
    return client.get(f"/api/v1/jobs/{job_id}").json()["status"]


def test_punct_rules():
    assert T.needs_punctuation(["北朝鮮は本日 15 時頃", "北東方向に向けて発射しました", "so this is it"])
    assert not T.needs_punctuation(["Hello there.", "and then,", "we go"])
    assert not T.needs_punctuation([])
    assert T.check_punctuated("so this is it", "So, this is it.") == "So, this is it."
    assert T.check_punctuated("北東方向に向けて発射しました", "北東方向に向けて発射しました。") == "北東方向に向けて発射しました。"
    assert T.check_punctuated("so this is it", "So this was it.") is None  # 改了字
    assert T.check_punctuated("so this is it", "so this is it ♪") is None  # 加了标点以外的符号
    assert T.check_punctuated("it is 3.5 now", "It is 3,5 now.") is None  # 改了原有的标点（独立审查低 2）
    assert T.check_punctuated("don't go", "dont go.") is None  # 删了原有的标点
    assert T.check_punctuated("北朝鮮は本日 15 時頃", "北朝鮮は本日15時頃、") == "北朝鮮は本日15時頃、"  # 空白可增减
    assert T.check_punctuated("so this is it", "") is None and T.check_punctuated("a", None) is None
    lines = [("c1", "so this is it"), ("c2", "we go")]
    assert T.punctuate_window(lines, {"c1": "So this is it.", "c2": "We go."}) == {"c1": "So this is it.", "c2": "We go."}
    assert T.punctuate_window(lines, {"c1": "So this is it."}) is None  # 少一行：整批不补
    assert T.punctuate_window(lines, {"c1": "So this is it.", "c2": "We went."}) is None
    assert T.parse_punct("```json\n{\"lines\":[{\"id\":\"c1\",\"text\":\"a.\"}]}\n```") == {"c1": "a."} and T.parse_punct("sorry") is None


def test_unpunctuated_captions_punctuated_then_translated_by_sentence(client):
    """几乎没有标点：先补标点（每 3 行一句），再按补过的标点整句翻译；原文显示补过标点的；补标点的用量记为翻译"""
    job_id, _ = _caption_job(client, _raw(12))
    fake = PunctModel(punct=lambda lines: [{"id": x["id"], "text": x["text"] + ("." if int(x["text"].split()[2]) % 3 == 2 else "")} for x in lines])
    _prun(fake)
    assert _status(client, job_id) == "completed"
    assert [k for k, _ in fake.kinds] == ["p", "t"]
    assert len(fake.kinds[1][1]) == 4  # 12 行补成 4 句（原来没有标点时按 4 行一句只能硬凑）
    assert _texts()[2] == "word number 2 and more." and _texts()[0] == "word number 0 and more"
    st = _punct_state(job_id)
    assert st["state"] == "done" and st["settled"] == [0] and not st.get("failed") and st["punctuated"] == 1
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(UsageRecord).where(UsageRecord.operation == "translate")) == 2


def test_punctuated_captions_not_sent_for_punctuation(client):
    from tests.test_human_path import _cues as _good

    job_id, _ = _caption_job(client, _good(10))
    fake = PunctModel()
    _prun(fake)
    assert _status(client, job_id) == "completed" and [k for k, _ in fake.kinds] == ["t", "t"]  # 只翻译、不补标点；10 句分 8 + 2 两批（第一批先翻 8 句，ISS-180）
    assert _punct_state(job_id) == {"state": "skipped", "reason": "has_punctuation"}


def test_model_changing_words_is_rejected_and_translation_goes_on(client):
    job_id, _ = _caption_job(client, _raw(8))
    fake = PunctModel(punct=lambda lines: [{"id": x["id"], "text": x["text"].replace("more", "less") + "."} for x in lines])
    _prun(fake)
    assert _status(client, job_id) == "completed"
    assert _texts()[0] == "word number 0 and more"  # 原文没被改
    st = _punct_state(job_id)
    assert st["state"] == "done" and st["failed"] == {"0": "invalid"} and not st.get("punctuated")


def test_punct_call_failures_do_not_block_translation(client):
    for i, action in enumerate(("timeout", httpx.Response(500, json={"error": "x"}), httpx.Response(429, json={"error": "x"}))):
        with session_scope() as db:
            db.execute(TranslatedCue.__table__.delete())
        job_id, _ = _caption_job(client, _raw(6), key=f"key-m46-f{i}", vid=f"dQw4w9WgX{i}a", login_first=(i == 0), pid=None if i == 0 else _pid(client))
        fake = PunctModel(punct_plan=[action] * 5)
        _prun(fake)
        assert _status(client, job_id) == "completed", action
        with session_scope() as db:
            v = db.scalars(select(SubtitleVersion).where(SubtitleVersion.id == client.get(f"/api/v1/jobs/{job_id}").json()["version_id"])).one()
            st = db.get(SourceTrack, v.source_track_id).origin_evidence["punct"]
        assert st["state"] == "done" and "0" in st["failed"]
        assert sum(1 for k, _ in fake.kinds if k == "p") >= 1


def _pid(client):
    with session_scope() as db:
        return db.scalar(select(ModelProfile.id).where(ModelProfile.purpose == "translation"))


def test_punct_auth_failure_blocks_like_translation(client):
    job_id, _ = _caption_job(client, _raw(6))
    fake = PunctModel(punct_plan=[httpx.Response(401, json={"error": "bad key"})])
    _prun(fake, limit=5)
    assert _status(client, job_id) == "blocked_configuration"
    assert not _punct_state(job_id).get("busy")  # 修好后这一批还能补


def test_window_at_position_first_then_interleaved(client):
    """200 行、正在看第 100 行附近：先补当前位置那批（第 80–159 行）并翻译，再补下一批，最后回到开头"""
    job_id, _ = _caption_job(client, _raw(200))
    client.post(f"/api/v1/jobs/{job_id}/playback", json={"position_ms": 200_000, "rate": 1.0, "epoch": 0})
    fake = PunctModel()
    _prun(fake, limit=400)
    assert _status(client, job_id) == "completed"
    p = [ids for k, ids in fake.kinds if k == "p"]
    assert [len(x) for x in p] == [80, 40, 80]
    assert p[0][0] == "c81" and p[1][0] == "c161" and p[2][0] == "c1"
    kinds = "".join(k for k, _ in fake.kinds)
    assert kinds.startswith("pt"), kinds  # 补完当前位置那批就先翻译，不等全部补完
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(TranslatedCue).where(TranslatedCue.finalized.is_(True))) == 200


def test_already_translated_track_not_punctuated_and_reused_track_not_again(client):
    job_id, pid = _caption_job(client, _raw(6))
    fake = PunctModel(punct=lambda lines: [{"id": x["id"], "text": x["text"]} for x in lines])  # 模型认为不用补：原文仍没有标点
    _prun(fake)
    assert sum(1 for k, _ in fake.kinds if k == "p") == 1
    # 换一种语言再用这条轨道：已补过，直接用补过的，不再补
    job2 = _hjob(client, _hvideo(client), pid, key="key-m46-002", target_language="ja")
    worker.process_one("w1")
    _upload(client, job2, _raw(6))
    fake2 = PunctModel()
    _prun(fake2)
    assert _status(client, job2) == "completed" and [k for k, _ in fake2.kinds] == ["t"]
    # 旧轨道（M4.6 之前存的，没有补标点记录）已有译文：不补
    with session_scope() as db:
        for t in db.scalars(select(SourceTrack)):
            ev = dict(t.origin_evidence)
            ev.pop("punct", None)
            t.origin_evidence = ev
    job3 = _hjob(client, _hvideo(client), pid, key="key-m46-003", target_language="ko")
    worker.process_one("w1")
    _upload(client, job3, _raw(6))
    fake3 = PunctModel()
    _prun(fake3)
    assert _status(client, job3) == "completed" and [k for k, _ in fake3.kinds] == ["t"]
    assert _punct_state(job3) == {"state": "skipped", "reason": "already_translated"}


def test_stop_during_punct_call_writes_nothing(client):
    job_id, _ = _caption_job(client, _raw(6))
    fake = PunctModel(punct_plan=[lambda: client.post(f"/api/v1/jobs/{job_id}/cancel")])
    _prun(fake)
    assert _status(client, job_id) == "cancelled"
    assert _texts()[0] == "word number 0 and more"  # 已停止：补标点的结果不写
    st = _punct_state(job_id)
    assert st["state"] == "running" and st["settled"] == []  # 这一批留给之后的任务（占用到期后可再补）
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(UsageRecord)) == 1  # 已付费的调用照记
    # 马上换一种语言重开（同一条原文）：不用等占用到期，立即补这一批再翻译（独立审查高 1）
    job2 = _hjob(client, _hvideo(client), _pid(client), key="key-m46-stop-2", target_language="ja")
    worker.process_one("w1")
    _upload(client, job2, _raw(6))
    fake2 = PunctModel()
    _prun(fake2, limit=20)
    assert _status(client, job2) == "completed" and [k for k, _ in fake2.kinds] == ["p", "t"]


def _running(job_id):
    with session_scope() as db:
        human.awaiting_step(db, db.get(Job, job_id))  # 字幕已上传：开始


def test_window_busy_by_other_job_not_taken_twice(client):
    """两个任务同时用同一条新轨道：一批正被一个任务补着，另一个任务不再补同一批（等它补完）"""
    job_id, pid = _caption_job(client, _raw(6))
    _running(job_id)
    with session_scope() as db:
        job = db.get(Job, job_id)
        p1 = human.plan_batch(db, job)
    assert isinstance(p1, human.PunctPlan)
    with session_scope() as db:
        job = db.get(Job, job_id)
        assert human.plan_batch(db, job) is None  # 唯一的一批正被补着：稍后再来
        assert job.run_after > job.updated_at
    with session_scope() as db:
        job = db.get(Job, job_id)
        human.apply(db, job, p1, human.PunctResult(texts={c: t + "." for c, t in p1.lines}))
    assert _texts()[0] == "word number 0 and more."
    with session_scope() as db:
        job = db.get(Job, job_id)
        assert isinstance(human.plan_batch(db, job), human.Plan)  # 补完：开始翻译


def test_crashed_punct_call_taken_over_after_lease(client):
    from datetime import timedelta

    from vco.app.common import utcnow

    job_id, _ = _caption_job(client, _raw(6))
    _running(job_id)
    with session_scope() as db:
        p1 = human.plan_batch(db, db.get(Job, job_id))
    with session_scope() as db:  # 处理程序在调用期间崩溃：占用到期
        v = db.scalars(select(SubtitleVersion)).one()
        t = db.get(SourceTrack, v.source_track_id)
        ev = json.loads(json.dumps(t.origin_evidence))  # 深拷贝：改里层也要算作改动
        ev["punct"]["busy"]["0"]["until"] = (utcnow() - timedelta(seconds=1)).isoformat()
        t.origin_evidence = ev
    with session_scope() as db:
        p2 = human.plan_batch(db, db.get(Job, job_id))
    # 到期：那次调用结果不确定，不再补，按补失败（unknown）照原样翻译（ISS-162 Q2）
    assert isinstance(p2, human.Plan)
    st = _punct_state(job_id)
    assert st["failed"] == {"0": "unknown"} and st["settled"] == [0] and not st["busy"]
    with session_scope() as db:  # 晚到的旧结果不写
        human.apply(db, db.get(Job, job_id), p1, human.PunctResult(texts={c: t + "!" for c, t in p1.lines}))
    assert _texts()[0] == "word number 0 and more"


def test_crashed_worker_punct_taken_over_without_waiting(client):
    """处理程序在补标点调用中崩溃、任务被别的处理程序接手：不等占用到期，立即判断（独立审查中 1）；
    那次调用结果不确定，这一批不再补，按补失败（unknown）照原样翻译（ISS-162 Q2）"""
    job_id, _ = _caption_job(client, _raw(6))
    _running(job_id)
    with session_scope() as db:
        job = db.get(Job, job_id)
        job.lease_owner = "w-dead"
    with session_scope() as db:
        p1 = human.plan_batch(db, db.get(Job, job_id))
    assert isinstance(p1, human.PunctPlan)
    with session_scope() as db:
        db.get(Job, job_id).lease_owner = "w-new"  # 接手
    with session_scope() as db:
        p2 = human.plan_batch(db, db.get(Job, job_id))
    assert isinstance(p2, human.Plan)
    st = _punct_state(job_id)
    assert st["failed"] == {"0": "unknown"} and st["settled"] == [0] and st["state"] == "done"


def test_copy_does_not_carry_punct_state():
    from vco.app import copying
    import inspect

    assert '"punct"' in inspect.getsource(copying)  # 复制共享字幕时不带补标点状态与占用（独立审查低 3；完整复制流程见 test_f11_3）
