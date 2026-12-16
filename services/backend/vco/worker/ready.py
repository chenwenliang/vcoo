"""说明书：docs/reference/modules.md 1.1（改这里时同步更新）。处理程序入口、录音路径、人工字幕路径共用。"""

from __future__ import annotations

from sqlalchemy.orm import Session

from vco.models import ModelProfile


def profile_ready(db: Session, user_id: str, profile_id: str | None, purpose: str) -> str | None:
    if not profile_id:
        return f"configuration.{purpose}_missing"
    p = db.get(ModelProfile, profile_id)
    if p is None or p.owner_id != user_id:
        return "configuration.profile_missing"
    if not p.credential_id:
        return "configuration.key_missing"
    cap = "translate" if purpose == "translation" else "asr_timestamps"
    if (p.capabilities or {}).get(cap) != "supported":
        return "configuration.capability_unverified"
    return None
