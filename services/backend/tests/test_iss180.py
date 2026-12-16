"""ISS-180 第一部分（PLAN-023-v2 第二节第 4 条，Q8–Q9）：视频自带字幕路径（human_caption / platform_auto）——
你正等着的那一批（这一批的第一句正是当前播放位置所在的这句或下一句）先只翻 FIRST_BATCH_SENTENCES（8）句，
其余照旧一批 BATCH_SENTENCES（40）句；字数上限照旧；补标点（Q10）不改；录音路径的分批不变。

模型调用用 httpx.MockTransport 模拟（不访问外部服务）。
"""

from __future__ import annotations

from tests.test_human_path import FakeModel, _cues, _job, _run, _status, _translation_profile, _upload, _video
from tests.test_m4_6 import PunctModel, _caption_job, _prun, _raw
from tests.test_m4_6 import _status as _pstatus
from tests.conftest import login
from vco.domain import translation as T
from vco.worker import main as worker


def _sizes(fake: FakeModel) -> list[int]:
    return [len(c) for c in fake.calls]


def _first_text(fake: FakeModel, i: int) -> str:
    return fake.calls[i][0]["text"]


def _start(client, n, **over):
    login(client)
    job_id = _job(client, _video(client), _translation_profile(client), **over)
    assert _upload(client, job_id, _cues(n)).json()["accepted"]
    return job_id


def _step(fake: FakeModel, times=1):
    for _ in range(times):
        assert worker.process_one("w1", http_factory=fake.factory())


def test_constants_one_place():
    assert T.FIRST_BATCH_SENTENCES == 8 and T.BATCH_SENTENCES == 40


def test_start_first_batch_small_then_normal(client):
    job_id = _start(client, 100)  # 句子 i 在 i*2 秒
    fake = FakeModel()
    _run(fake)
    assert _sizes(fake) == [8, 40, 40, 12]
    assert _first_text(fake, 0) == "Sentence number 0." and _first_text(fake, 1) == "Sentence number 8."
    assert _status(client, job_id)["status"] == "completed"


def test_start_mid_video_small_then_wrap_normal(client):
    """从 100 秒开始：当前位置那批 8 句，后面剩下的照常，回头翻前面的部分也照常"""
    job_id = _start(client, 60, initial_position_ms=100_000)
    fake = FakeModel()
    _run(fake)
    assert _sizes(fake) == [8, 2, 40, 10]
    assert _first_text(fake, 0) == "Sentence number 50." and _first_text(fake, 2) == "Sentence number 0."
    assert _status(client, job_id)["status"] == "completed"


def test_seek_to_untranslated_small_batch(client):
    """拖到还没翻译的地方（Q9）：从新位置起那批 8 句；之后在提前翻后面的部分照常"""
    job_id = _start(client, 60)
    fake = FakeModel()
    _step(fake, 2)  # 配置检查 → running；第一批（0–7）
    assert _sizes(fake) == [8]
    assert client.post(f"/api/v1/jobs/{job_id}/playback", json={"position_ms": 60_000, "rate": 1.0, "epoch": 1}).status_code == 200
    _step(fake)
    assert _sizes(fake) == [8, 8] and _first_text(fake, 1) == "Sentence number 30."
    _run(fake)
    assert _sizes(fake)[2:] == [22, 22]  # 38–59（当前位置往后已有译文：照常）；再回头 8–29
    assert _status(client, job_id)["status"] == "completed"


def test_playback_in_translated_part_normal_batch(client):
    """当前位置这句已有译文、在提前翻后面的：照常 40 句"""
    job_id = _start(client, 100)
    fake = FakeModel()
    _step(fake, 2)
    client.post(f"/api/v1/jobs/{job_id}/playback", json={"position_ms": 6_000, "rate": 1.0, "epoch": 1})  # 第 3 句，已翻好
    _step(fake)
    assert _sizes(fake) == [8, 40] and _first_text(fake, 1) == "Sentence number 8."


def test_playback_caught_up_small_batch(client):
    """播放追上了翻译进度（当前位置这句还没译文）：那一批 8 句"""
    job_id = _start(client, 100)
    fake = FakeModel()
    _step(fake, 3)  # 0–7、8–47
    client.post(f"/api/v1/jobs/{job_id}/playback", json={"position_ms": 97_000, "rate": 1.0, "epoch": 1})  # 第 48 句，还没翻
    _step(fake)
    assert _sizes(fake) == [8, 40, 8] and _first_text(fake, 2) == "Sentence number 48."


def test_char_limit_still_applies(client):
    login(client)
    job_id = _job(client, _video(client), _translation_profile(client))
    long = [{"start_ms": i * 2000, "end_ms": i * 2000 + 1900, "text": "Hello, world. " * 70 + f"Line {i}."} for i in range(12)]
    assert _upload(client, job_id, long).json()["accepted"]
    fake = FakeModel()
    _run(fake)
    assert _sizes(fake)[0] == 3  # 每句约 990 字：3000 字上限先到（不到 8 句）


def test_make_batches_default_unchanged_and_limit():
    ss = T.group_sentences([T.Cue(f"c{i}", i * 1000, i * 1000 + 900, f"Sentence {i}.") for i in range(100)])
    assert [len(b) for b in T.make_batches(ss)] == [40, 40, 20]
    assert [len(b) for b in T.make_batches(ss, T.FIRST_BATCH_SENTENCES)][:2] == [8, 8]


def test_platform_auto_punct_unchanged_then_small_batch(client):
    """平台自动字幕：补标点照旧先补当前位置那 80 行（Q10 不改）；补完后翻译的第一批 8 句"""
    job_id, _ = _caption_job(client, _raw(100))
    fake = PunctModel()
    _prun(fake, limit=400)
    assert _pstatus(client, job_id) == "completed"
    p = [ids for k, ids in fake.kinds if k == "p"]
    t = [items for k, items in fake.kinds if k == "t"]
    assert [len(x) for x in p] == [80, 20]
    assert len(t[0]) == 8 and t[0][0].startswith("word number 0")


def test_continue_from_gap_small_batch(client):
    """接着生成从缺口处开始（审查中-3）：缺口那批 8 句；只翻缺的句子"""
    from tests.test_f09_3 import _human_body, _post_job

    login(client)
    pid = _translation_profile(client)
    vid = _video(client)
    first = _post_job(client, _human_body(vid, pid), "key-iss180-c-001").json()["job"]["id"]
    assert _upload(client, first, _cues(50)).json()["accepted"]
    _run(FakeModel(plan=[None, "bad", "bad", "bad", "bad"]))  # 第一批 8 句翻好；第二批 40 句整批不合格、分 4 小批重请求，前 3 小批（第 8–37 句）没翻译成功；其余翻好
    j = _status(client, first)
    assert j["status"] == "partial" and j["progress"]["done"] == 20 and j["progress"]["failed"] == 30
    r = _post_job(client, _human_body(vid, pid, continue_version_id=j["version_id"], initial_position_ms=16_000), "key-iss180-c-002")
    assert r.status_code == 201, r.text
    job = r.json()["job"]["id"]
    worker.process_one("w1")
    assert _upload(client, job, _cues(50)).json()["accepted"]
    fake = FakeModel()
    _run(fake)
    assert _sizes(fake) == [8, 22] and _first_text(fake, 0) == "Sentence number 8."
    assert _status(client, job)["status"] == "completed"


def test_small_first_batch_misaligned_retried(client):
    """8 句的第一批遇到模型错开（ISS-132，审查中-3）：对得上的前 5 句照用，第 6 句起小批重新请求；没有放错位置的译文"""
    from tests.test_iss132 import ShiftModel, _saved
    from tests.test_iss132 import _run as _srun
    from tests.test_iss132 import _start as _sstart

    job_id = _sstart(client)
    fake = ShiftModel("shift", k=5)
    _srun(fake)
    cues = _saved(client, job_id)
    assert len(cues) == 50 and all(c["target_text"] == "译" + c["source_text"] for c in cues)
    assert [len(c) for c in fake.calls] == [8, 3, 40, 2]
    assert _status(client, job_id)["status"] == "completed"
