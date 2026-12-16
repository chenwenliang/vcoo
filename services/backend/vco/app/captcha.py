"""说明书：docs/reference/api.md 2.4 `GET /auth/captcha`（改这里时同步更新）。"""

from __future__ import annotations

import base64
import io
import secrets
from datetime import timedelta

from PIL import Image, ImageDraw, ImageFont
from sqlalchemy import select
from sqlalchemy.orm import Session

from vco import security
from vco.app.common import rate_limit, utcnow
from vco.config import Settings
from vco.errors import AppError
from vco.ids import new_id
from vco.models import Captcha

WIDTH, HEIGHT = 140, 48
INK, GRAY = (20, 20, 20), (112, 112, 112)  # 只用现有颜色：墨黑、灰（PROTO-001-v22）


def _render(answer: str) -> bytes:
    rnd = secrets.SystemRandom()
    img = Image.new("RGB", (WIDTH, HEIGHT), (255, 255, 255))
    draw = ImageDraw.Draw(img)
    for _ in range(40):
        x, y = rnd.uniform(0, WIDTH), rnd.uniform(0, HEIGHT)
        r = rnd.uniform(0.6, 1.6)
        draw.ellipse((x - r, y - r, x + r, y + r), fill=GRAY)
    for i, ch in enumerate(answer):
        font = ImageFont.load_default(size=rnd.randint(26, 32))
        tile = Image.new("RGBA", (40, 44), (0, 0, 0, 0))
        ImageDraw.Draw(tile).text((8, 2), ch, font=font, fill=INK, stroke_width=1, stroke_fill=INK)
        tile = tile.rotate(rnd.uniform(-20, 20), resample=Image.BICUBIC, expand=False)
        img.paste(tile, (int(8 + i * 31 + rnd.uniform(-3, 3)), int(2 + rnd.uniform(-4, 4))), tile)
    for _ in range(5):
        pts = [(rnd.uniform(0, WIDTH), rnd.uniform(0, HEIGHT)) for _ in range(3)]
        draw.line(pts, fill=GRAY, width=rnd.choice((1, 2)))
    buf = io.BytesIO()
    img.save(buf, format="PNG", optimize=True)
    return buf.getvalue()


def _hash(settings: Settings, captcha_id: str, answer: str) -> str:
    return security.keyed_hash(settings, f"captcha|{captcha_id}|{answer.strip().upper()}")


def create(db: Session, settings: Settings, client_ip: str) -> dict:
    rate_limit(db, f"captcha_ip:{client_ip}", 3600, settings.captcha_per_ip_hour)
    answer = security.new_captcha_answer()
    cid = new_id("cap")
    db.add(
        Captcha(
            id=cid,
            answer_hash=_hash(settings, cid, answer),
            dev_answer=answer if settings.env != "production" else None,
            expires_at=utcnow() + timedelta(seconds=settings.captcha_ttl_s),
        )
    )
    return {"captcha_id": cid, "image": "data:image/png;base64," + base64.b64encode(_render(answer)).decode()}


def check(db: Session, settings: Settings, captcha_id: str, answer: str) -> None:
    """答错、过期时先提交作废再报错，不随请求撤回；答对时作废随调用者的事务提交。"""
    row = db.scalars(select(Captcha).where(Captcha.id == captcha_id).with_for_update()).first()
    now = utcnow()
    if row is None or row.used_at is not None:
        raise AppError("auth.captcha_invalid")
    row.used_at = now
    expired = row.expires_at <= now
    wrong = not secrets.compare_digest(row.answer_hash, _hash(settings, captcha_id, answer))
    if expired or wrong:
        db.commit()
        raise AppError("auth.captcha_expired" if expired else "auth.captcha_invalid")


def dev_answer(db: Session, captcha_id: str) -> str | None:
    row = db.get(Captcha, captcha_id)
    return row.dev_answer if row else None
