"""说明书：docs/reference/api.md 3.7（改这里时同步更新）。页面带来的数据都不可信：规范链接由后端生成，不用网页给的地址。"""

from __future__ import annotations

import re
from typing import Literal

from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from vco.config import Settings
from vco.domain import sources as S
from vco.domain.catalog import is_language_tag
from vco.errors import AppError
from vco.ids import new_id
from vco.models import Video

YT_ID = re.compile(r"^[A-Za-z0-9_-]{11}$")
X_ID = re.compile(r"^[0-9]{1,25}$")


class CaptionTrack(BaseModel):
    lang: str = Field(max_length=35)
    kind: Literal["manual", "auto"]


class ProbeEvidence(BaseModel):
    is_live: bool = False
    playable: Literal["ok", "restricted", "unknown"] = "unknown"
    captions_known: bool = False
    caption_tracks: list[CaptionTrack] = Field(default_factory=list, max_length=300)


class VideoResolve(BaseModel):
    platform: Literal["youtube", "x"]
    platform_video_id: str = Field(max_length=100)
    media_variant: str = Field(default="", max_length=100)
    post_id: str | None = Field(default=None, max_length=30)
    # 长期直播回放的“时长”可达数年：这里只防不合理的数值，超长由 too_long 规则处理
    duration_ms: int | None = Field(default=None, ge=0, le=100 * 365 * 24 * 3600 * 1000)
    probe: ProbeEvidence | None = None


def canonical_url(platform: str, vid: str, post_id: str | None) -> str:
    if platform == "youtube":
        return f"https://www.youtube.com/watch?v={vid}"
    return f"https://x.com/i/status/{post_id}" if post_id else f"https://x.com/i/status/{vid}"


def evaluate_probe(ev: ProbeEvidence | None, duration_ms: int | None, max_duration_s: int, platform: str = "youtube") -> dict:
    max_ms = max_duration_s * 1000
    if ev is None:
        return {"status": "not_probed", "human_caption": "unknown", "human_caption_languages": [], "platform_auto_languages": [], "video_audio": "unknown", "source_path": None, "unavailable_reason": None, "max_duration_ms": max_ms}
    for t in ev.caption_tracks:
        if not is_language_tag(t.lang):
            raise AppError("video.invalid", "字幕语言代码无效")
    langs: list[str] = []
    auto_langs: list[str] = []
    for t in ev.caption_tracks:
        if t.kind == "manual" and t.lang not in langs:
            langs.append(t.lang)
        elif t.kind == "auto" and platform == "x" and t.lang not in auto_langs:
            auto_langs.append(t.lang)
    human = "available" if langs else ("unavailable" if ev.captions_known else "unknown")
    reason = None
    if ev.is_live:
        reason = "live"
    elif ev.playable == "restricted":
        reason = "restricted"
    elif duration_ms is not None and duration_ms > max_ms:
        reason = "too_long"
    path = None if reason else (S.HUMAN if human == "available" else S.PLATFORM_AUTO if auto_langs else S.AUDIO)
    return {"status": "probed", "human_caption": human, "human_caption_languages": langs, "platform_auto_languages": auto_langs, "video_audio": "unknown", "source_path": path, "unavailable_reason": reason, "max_duration_ms": max_ms}


def resolve(db: Session, settings: Settings, req: VideoResolve) -> dict:
    if req.platform == "youtube":
        ok = bool(YT_ID.match(req.platform_video_id)) and req.media_variant == ""
    else:
        ok = bool(X_ID.match(req.platform_video_id)) and (req.media_variant == "" or bool(X_ID.match(req.media_variant))) and (
            req.post_id is None or bool(X_ID.match(req.post_id))
        )
    if not ok:
        raise AppError("video.invalid")
    probe = evaluate_probe(req.probe, req.duration_ms, settings.max_video_duration_s, req.platform)
    url = canonical_url(req.platform, req.platform_video_id, req.post_id)
    stmt = insert(Video).values(
        id=new_id("vid"), platform=req.platform, platform_video_id=req.platform_video_id, media_variant=req.media_variant, canonical_url=url, duration_ms=req.duration_ms
    ).on_conflict_do_nothing(index_elements=["platform", "platform_video_id", "media_variant"])
    db.execute(stmt)
    v = db.scalars(
        select(Video).where(Video.platform == req.platform, Video.platform_video_id == req.platform_video_id, Video.media_variant == req.media_variant)
    ).one()
    if v.duration_ms is None and req.duration_ms:
        v.duration_ms = req.duration_ms
    return {
        "video": {"id": v.id, "platform": v.platform, "platform_video_id": v.platform_video_id, "media_variant": v.media_variant, "canonical_url": v.canonical_url, "duration_ms": v.duration_ms},
        "probe": probe,
    }


def remember_meta(db: Session, video_id: str, title: str, cover_url: str | None) -> None:
    """只给后台内容管理显示（F18.3 Q1）。页面带来的数据不可信：截图只收 https 地址。"""
    v = db.get(Video, video_id)
    if v is None:
        return
    title = (title or "").strip()
    if title and v.title != title:
        v.title = title
    if cover_url and cover_url.startswith("https://") and v.cover_url != cover_url:
        v.cover_url = cover_url

