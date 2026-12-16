"""说明书：docs/reference/api.md 3.9 `POST /jobs/{job_id}/source-track`（改这里时同步更新）。上传内容不可信：数量、长度、时间都重新检查。"""

from __future__ import annotations

import hashlib
import json
from typing import Literal

from pydantic import BaseModel, Field, field_validator
from sqlalchemy import func, select
from sqlalchemy.orm import Session
from sqlalchemy.orm.attributes import flag_modified

from vco.app.common import audit, db_now
from vco.app.jobs import emit, job_view, own_job, transition
from vco.domain import sources as S
from vco.domain.catalog import canonical_language_tag, is_language_tag, is_undetermined
from vco.domain.jobs import can_transition
from vco.domain.translation import clean_text
from vco.errors import AppError
from vco.ids import new_id
from vco.models import SourceCue, SourceTrack, SubtitleVersion, Video

MAX_CUES = 10_000
MAX_CUE_CHARS = 1_000
MAX_TOTAL_CHARS = 1_500_000
END_TOLERANCE_MS = 5_000
UPLOAD_STATES = ("created", "probing", "awaiting_capture", "blocked_configuration")


class CueIn(BaseModel):
    start_ms: int = Field(ge=0, le=100 * 365 * 24 * 3600 * 1000)
    end_ms: int = Field(ge=0, le=100 * 365 * 24 * 3600 * 1000)
    text: str = Field(max_length=MAX_CUE_CHARS * 2)


class SourceTrackIn(BaseModel):
    platform: Literal["youtube", "x"]
    language: str
    kind: Literal["manual", "auto"]
    auto_translated: bool = False
    label: str = Field(default="", max_length=200)
    cues: list[CueIn] = Field(max_length=MAX_CUES)

    @field_validator("language")
    @classmethod
    def _lang(cls, v):
        if not is_language_tag(v) or is_undetermined(v):
            raise ValueError("invalid language tag")
        return canonical_language_tag(v)  # 存和算指纹都用统一写法（ISS-237）


def _normalize(cues: list[CueIn]) -> list[tuple[int, int, str]]:
    out: list[tuple[int, int, str]] = []
    seen: set[tuple[int, int, str]] = set()
    for c in sorted(cues, key=lambda x: (x.start_ms, x.end_ms)):
        t = clean_text(c.text)
        if not t:
            continue
        row = (c.start_ms, c.end_ms, t[:MAX_CUE_CHARS])
        if row in seen:
            continue
        seen.add(row)
        out.append(row)
    return out


def _problem(body: SourceTrackIn, video: Video, rows: list[tuple[int, int, str]], path: str) -> str | None:
    if body.platform != video.platform:
        return "platform_mismatch"
    if body.auto_translated:
        return "auto_translated"
    if S.UPLOAD_KIND[body.kind] != path or (body.kind == "auto" and video.platform != "x"):
        return "kind_mismatch"
    if not rows:
        return "empty"
    if any(e <= s for s, e, _ in rows):
        return "bad_timing"
    if sum(len(t) for _, _, t in rows) > MAX_TOTAL_CHARS:
        return "too_large"
    if video.duration_ms and rows[-1][1] > video.duration_ms + END_TOLERANCE_MS:
        return "beyond_duration"
    return None


def _digest(language: str, rows: list[tuple[int, int, str]]) -> str:
    return hashlib.sha256(json.dumps([language, rows], ensure_ascii=False).encode()).hexdigest()


def upload(db: Session, user_id: str, job_id: str, body: SourceTrackIn) -> dict:
    job = own_job(db, user_id, job_id, lock=True)
    snap = dict(job.config_snapshot or {})
    path = snap.get("source_path")
    if not S.is_caption_path(path):
        raise AppError("job.invalid_transition", details={"from": job.status, "to": "source_track"})
    version = db.get(SubtitleVersion, job.version_id, with_for_update=True)
    video = db.get(Video, job.video_id)
    assert version is not None and video is not None
    rows = _normalize(body.cues)
    digest = _digest(body.language, rows)
    if version.source_track_id is not None:
        track = db.get(SourceTrack, version.source_track_id)
        same = track is not None and (track.origin_evidence or {}).get("sha256") == digest
        if job.mode == "fill_gaps" and snap.get("source_track_id") != version.source_track_id and job.status in UPLOAD_STATES:
            if not same:
                transition(db, job, "failed" if can_transition(job.status, "failed") else "cancelled", error_code="source.changed")
                audit(db, user_id, "job.source_track", job.id, "changed")
                return {"accepted": False, "job": job_view(db, job)}
            snap["source_track_id"] = track.id
            job.config_snapshot = snap
            flag_modified(job, "config_snapshot")
            job.run_after = job.updated_at = db_now(db)  # 处理程序拿来比，按数据库时间（C6）
            total = db.scalar(select(func.count()).select_from(SourceCue).where(SourceCue.track_id == track.id))
            emit(db, job, "source.selected", {"source_path": path, "language": track.language, "cues": total})
            audit(db, user_id, "job.source_track", job.id)
            return {"accepted": True, "job": job_view(db, job)}
        if same:
            return {"accepted": True, "job": job_view(db, job)}
        raise AppError("job.source_exists")
    if job.status not in UPLOAD_STATES:
        raise AppError("job.invalid_transition", details={"from": job.status, "to": "source_track"})
    problem = _problem(body, video, rows, path)
    if problem is not None:
        transition(db, job, "failed", error_code="source.invalid", details={"reason": problem})
        audit(db, user_id, "job.source_track", job.id, "rejected")
        return {"accepted": False, "job": job_view(db, job)}

    track = db.scalars(
        select(SourceTrack).where(
            SourceTrack.owner_id == user_id,
            SourceTrack.video_id == video.id,
            SourceTrack.source_type == S.track_type(path),
            SourceTrack.origin_evidence["sha256"].astext == digest,
        )
    ).first()
    if track is None:
        track = SourceTrack(
            id=new_id("trk"),
            owner_id=user_id,
            video_id=video.id,
            source_type=S.track_type(path),
            language=body.language,
            origin_evidence={"platform": body.platform, "kind": body.kind, "auto_translated": False, "label": body.label[:200], "sha256": digest},
            coverage=[[rows[0][0], rows[-1][1]]],
        )
        db.add(track)
        db.flush()
        db.add_all([SourceCue(track_id=track.id, cue_id=f"c{i + 1}", start_ms=s, end_ms=e, text=t, language=body.language) for i, (s, e, t) in enumerate(rows)])
        db.flush()
    version.source_track_id = track.id
    if snap.get("source_language") in (None, "auto"):
        version.source_language = track.language
        emit(db, job, "language.detected", {"language": track.language})
    snap["source_track_id"] = track.id
    job.config_snapshot = snap
    flag_modified(job, "config_snapshot")
    job.run_after = job.updated_at = db_now(db)
    total = db.scalar(select(func.count()).select_from(SourceCue).where(SourceCue.track_id == track.id))
    emit(db, job, "source.selected", {"source_path": path, "language": track.language, "cues": total})
    audit(db, user_id, "job.source_track", job.id)
    return {"accepted": True, "job": job_view(db, job)}
