"""生成前后端合句规则对照用例（tests/fixtures/sentence-groups.json）：伪随机的字幕行（确定性种子），期望结果由后台规则计算。
后台 test_translation_rules.py 与浮窗 overlay/model.test.ts 都核对同一份文件，保证两边规则一致。
用法（在 services/backend 下）：.venv/bin/python tests/gen_sentence_fixture.py
"""

import json
import random
from pathlib import Path

from vco.domain import translation as T

OUT = Path(__file__).resolve().parents[3] / "tests" / "fixtures" / "sentence-groups.json"
ENDINGS = ["", "", "", ",", "，", "、", ".", "。", "?", ";"]


def cases(n: int = 60) -> list[dict]:
    rnd = random.Random(20261010)
    out = []
    for k in range(n):
        t = 0
        cues = []
        for i in range(rnd.randint(3, 14)):
            t += rnd.choice([0, 0, 50, 100, 200, 400, 800, 1600, 2500])
            d = rnd.choice([900, 2000, 3500, 5000, 7000, 9000])
            cues.append({"cue_id": f"c{i + 1}", "start_ms": t, "end_ms": t + d, "text": f"line {k}-{i}{rnd.choice(ENDINGS)}"})
            t += d
        groups = [[c.cue_id for c in s.cues] for s in T.group_sentences([T.Cue(c["cue_id"], c["start_ms"], c["end_ms"], c["text"]) for c in cues])]
        out.append({"cues": cues, "groups": groups})
    return out


if __name__ == "__main__":
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(cases(), ensure_ascii=False, indent=1))
    print("saved", OUT)
