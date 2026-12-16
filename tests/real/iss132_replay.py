"""ISS-132 复现与验证（PLAN-012-v1 T1 / T4，真实模型，不打开 YouTube / X）。

从开发库取 YouTube gUgfS1vkMxw 的视频自带中文字幕（source_tracks.source_type = human_caption），按实际代码分句、分批
（vco.domain.translation.group_sentences / order_from / make_batches，从 0 秒起，与 vco/worker/human.py 选批相同），
取第一批：
  old 模式（T1，改代码之前）：按 build_prompt 原样请求模型，存原始回答与按编号取出的译文，供逐句核对是否错开；
  new 模式（T4，改代码之后）：走 vco.worker.human.call（含新的比对、小批重请求、记缺口），存最后被认可的译文与发现错开的次数。
翻译 gpt-5.4-mini（openai_compatible，https://api.openai.com/v1），密钥取环境变量 OPENAI_API_KEY（~/.config/vco-m0/openai-shoot.env）。
用法：.venv/bin/python ../../tests/real/iss132_replay.py <old|new> <次数> <证据目录>   （在 services/backend 下运行）
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

from sqlalchemy import select

from vco.adapters import translate as tr
from vco.db import session_scope
from vco.domain import translation as T
from vco.models import SourceCue, SourceTrack, Video

VIDEO = "gUgfS1vkMxw"
MODEL = "gpt-5.4-mini"
ENDPOINT = "https://api.openai.com/v1"


def first_batch() -> list[T.Sentence]:
    with session_scope() as db:
        track = db.scalars(select(SourceTrack).join(Video, Video.id == SourceTrack.video_id).where(Video.platform_video_id == VIDEO, SourceTrack.source_type == "human_caption")).one()
        rows = db.scalars(select(SourceCue).where(SourceCue.track_id == track.id).order_by(SourceCue.start_ms, SourceCue.id)).all()
        cues = [T.Cue(r.cue_id, r.start_ms, r.end_ms, r.text) for r in rows]
    sentences = T.group_sentences(cues)
    return T.make_batches(T.order_from(sentences, 0))[0]


def main() -> None:
    mode, n, out = sys.argv[1], int(sys.argv[2]), Path(sys.argv[3])
    key = os.environ["OPENAI_API_KEY"]
    out.mkdir(parents=True, exist_ok=True)
    batch = first_batch()
    (out / "batch.json").write_text(json.dumps([{"id": s.sid, "cues": [c.cue_id for c in s.cues], "text": s.text} for s in batch], ensure_ascii=False, indent=1))
    print(f"第一批 {len(batch)} 句（{batch[0].sid} … {batch[-1].sid}）")
    tokens = [0, 0]
    for i in range(1, n + 1):
        if mode == "old":
            system, user = T.build_prompt(batch, [], "en", "general", None)
            attempts: list = []
            with tr.http_client() as http:
                content = tr.translate(http, "openai_compatible", ENDPOINT, MODEL, key, system, user, attempts)
            items = T.parse_items(content) or {}
            rec = {"run": i, "raw": content, "items": items, "missing": [s.sid for s in batch if s.sid not in items], "attempts": [a.__dict__ for a in attempts]}
        else:
            from vco.worker import human

            plan = human.Plan("replay", "replay", None, "openai_compatible", ENDPOINT, MODEL, key, list(batch), [], "en", "general", None, None)
            with tr.http_client() as http:
                res = human.call(plan, http)
            attempts = res.attempts
            rec = {"run": i, "good": res.good, "failed": [s.sid for s in res.failed], "merged": res.merged, "misaligned": res.misaligned, "echo_missing": res.echo_missing, "attempts": [a.__dict__ for a in attempts]}
        for a in attempts:
            tokens[0] += a.tokens_in or 0
            tokens[1] += a.tokens_out or 0
        (out / f"run-{i:02d}.json").write_text(json.dumps(rec, ensure_ascii=False, indent=1, default=str))
        print(f"第 {i} 次：{'缺编号 ' + str(rec['missing']) if mode == 'old' else '错开 ' + str(rec['misaligned']) + ' 缺口 ' + str(rec['failed'])}")
    (out / "tokens.json").write_text(json.dumps({"tokens_in": tokens[0], "tokens_out": tokens[1]}))
    print(f"合计 token：输入 {tokens[0]}、输出 {tokens[1]}")


if __name__ == "__main__":
    main()
