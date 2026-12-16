"""仅测试用（说明书：docs/reference/modules.md 1.1）：不调用模型，不作为真实识别或翻译的证据；正式环境不加载（见 worker/main.py）。"""

from __future__ import annotations

from sqlalchemy.orm import Session

from vco.app.jobs import transition, upsert_cue
from vco.models import Job

FAKE_CUES = [
    ("cue_1", 1000, 3000, "Hello.", "你好。"),
    ("cue_2", 3000, 5500, "This is a test.", "这是一次测试。"),
    ("cue_3", 5500, 8000, "Goodbye.", "再见。"),
]


def run_fake_pipeline(db: Session, job: Job) -> None:
    transition(db, job, "running")
    for cue_id, s, e, src, tgt in FAKE_CUES:
        upsert_cue(db, job, {"cue_id": cue_id, "revision": 2, "start_ms": s, "end_ms": e, "source_text": src, "target_text": tgt, "finalized": True})
    transition(db, job, "completed")
