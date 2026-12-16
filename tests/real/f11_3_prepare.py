"""F11.3 真实冒烟的准备（本机开发数据库，只动测试账户）：

  prepare <测试账户已有字幕编号> <比例>   新建一个共享者测试账户，把那份字幕“前一部分”（视频时间 < 比例 × 时长）
                                        写成它的一份部分字幕并开启共享；输出 JSON {sharer, version, cutoff_ms, kind}
  clone-profiles <从邮箱> <到邮箱>        把一个测试账户的翻译 / 识别配置（含密钥，重新加密）复制给另一个测试账户，
                                        能力测试结果一起带过去（不再调用模型）；密钥不打印
  unshare <字幕编号>                      冒烟结束后停止共享

共享者那份只用测试账户已有的内容，不调用模型、不花钱。
"""

from __future__ import annotations

import json
import sys
import time

from sqlalchemy import select

from vco import security
from vco.app import profiles
from vco.config import get_settings
from vco.db import session_scope
from vco.ids import new_id
from vco.models import AsrSegment, Job, LibraryItem, ModelProfile, ProviderCredential, SourceCue, SourceTrack, SubtitleVersion, TranslatedCue, User, Video


def prepare(version_id: str, ratio: float) -> dict:
    with session_scope() as db:
        src = db.get(SubtitleVersion, version_id)
        video = db.get(Video, src.video_id)
        track = db.get(SourceTrack, src.source_track_id)
        cutoff = int(video.duration_ms * ratio)
        sharer = new_id("usr")
        db.add(User(id=sharer, email=f"f11-sharer+{int(time.time())}@example.com", preferences={}))
        db.flush()
        tr = SourceTrack(id=new_id("trk"), owner_id=sharer, video_id=video.id, source_type=track.source_type, language=track.language, origin_evidence={k: v for k, v in (track.origin_evidence or {}).items() if k != "job_id"}, coverage=track.coverage, revision=track.revision)
        db.add(tr)
        db.flush()
        human = track.source_type == "human_caption"
        for c in db.scalars(select(SourceCue).where(SourceCue.track_id == track.id)):
            if human or c.start_ms < cutoff:  # 人工字幕原文整条都在（与重新取到的核对），录音只有前一部分
                db.add(SourceCue(track_id=tr.id, cue_id=c.cue_id, start_ms=c.start_ms, end_ms=c.end_ms, text=c.text, language=c.language, timing_quality=c.timing_quality))
        ver = SubtitleVersion(id=new_id("sub"), owner_id=sharer, video_id=video.id, source_track_id=tr.id, source_language=src.source_language, target_language=src.target_language, domain_id=src.domain_id, domain_hash=src.domain_hash, status="partial", generation_metadata={k: v for k, v in (src.generation_metadata or {}).items() if k in ("domain_custom_text", "asr_language", "asr_language_locked")}, sharing_enabled=True)
        db.add(ver)
        db.flush()
        ver.shared_at = ver.created_at
        for c in db.scalars(select(TranslatedCue).where(TranslatedCue.version_id == src.id, TranslatedCue.finalized.is_(True), TranslatedCue.start_ms < cutoff)):
            db.add(TranslatedCue(version_id=ver.id, cue_id=c.cue_id, revision=c.revision, epoch=c.epoch, start_ms=c.start_ms, end_ms=c.end_ms, source_text=c.source_text, target_text=c.target_text, finalized=True, sentence_id=c.sentence_id))
        if not human:
            jobs = select(Job.id).where(Job.version_id == src.id)
            for s in db.scalars(select(AsrSegment).where((AsrSegment.version_id == src.id) | AsrSegment.job_id.in_(jobs), AsrSegment.status.in_(("done", "silent", "covered")), AsrSegment.media_end_ms <= cutoff)):
                db.add(AsrSegment(job_id=None, version_id=ver.id, epoch=s.epoch, start_frame=s.start_frame, end_frame=s.end_frame, media_start_ms=s.media_start_ms, media_end_ms=s.media_end_ms, status=s.status))
        db.add(LibraryItem(id=new_id("lib"), owner_id=sharer, video_id=video.id, subtitle_version_id=ver.id, title="F11.3 sharer", author="", duration_ms=video.duration_ms))
        return {"sharer": sharer, "version": ver.id, "cutoff_ms": cutoff, "kind": track.source_type, "duration_ms": video.duration_ms, "url": video.canonical_url}


def clone_profiles(src_email: str, dst_email: str) -> dict:
    settings = get_settings()
    out = {}
    with session_scope() as db:
        src = db.scalars(select(User).where(User.email == src_email)).one()
        dst = db.scalars(select(User).where(User.email == dst_email)).one()
        for p in db.scalars(select(ModelProfile).where(ModelProfile.owner_id == src.id)).all():
            cred = db.get(ProviderCredential, p.credential_id) if p.credential_id else None
            key = security.decrypt_secret(settings, src.id, cred.id, cred.endpoint, cred.encrypted_secret, cred.nonce, cred.key_version) if cred else None
            saved = profiles.save_profile(db, settings, dst.id, profiles.ProfileInput(purpose=p.purpose, protocol=p.protocol, endpoint=p.endpoint, model=p.model, api_key=key))
            np = db.get(ModelProfile, saved["id"])
            np.capabilities, np.test_status, np.tested_at = dict(p.capabilities or {}), p.test_status, p.tested_at
            out[p.purpose] = {"model": p.model, "test_status": p.test_status}
    return out


def unshare(version_id: str) -> dict:
    with session_scope() as db:
        v = db.get(SubtitleVersion, version_id)
        v.sharing_enabled, v.shared_at = False, None
    return {"unshared": version_id}


if __name__ == "__main__":
    cmd, *args = sys.argv[1:]
    if cmd == "prepare":
        print(json.dumps(prepare(args[0], float(args[1]))))
    elif cmd == "clone-profiles":
        print(json.dumps(clone_profiles(args[0], args[1])))
    elif cmd == "unshare":
        print(json.dumps(unshare(args[0])))
    else:
        raise SystemExit(f"未知命令 {cmd}")
