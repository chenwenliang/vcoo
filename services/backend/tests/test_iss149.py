"""ISS-149 核实（PLAN-015-v1-D D-1、Q2）：删除字幕 / 删除账户转为平台公共字幕后，别的用户拿不到原用户的信息，管理员在内容管理里也拿不到。

别的用户：查找、加载、资料库详情、时间线、读字幕、导出（SRT / TXT）里没有原用户的编号、邮箱，也没有改译文前模型原来的译文；
管理员：内容管理列表与详情显示 VCO、没有原用户的编号与邮箱；原用户的用户详情里不再算这份字幕。
后台操作记录里转公共之前打开过的标签仍含原邮箱（R6），随 ISS-178 修复时补断言。
"""

from __future__ import annotations

import pytest

from tests.admin_helpers import admin_client, super_admin
from tests.conftest import login, new_client
from tests.test_f10_5 import CUES, _del
from tests.test_f11_2 import _complete, _match, _reuse
from tests.test_library import _uid
from vco.app.deletion import PLATFORM_USER_ID

OWNER = "lin@example.com"
EDITED = "您好呀。"
MACHINE = CUES[0][2]  # 模型原来的译文 “你好。”


def _publish(client, *, by_account: bool):
    """原用户生成、改一句译文、删除（或删除账户）→ 平台公共字幕。返回 (原用户编号, 字幕编号, 视频编号)"""
    login(client, OWNER)
    me = _uid(client)
    item, ver, vid = _complete(me, shared=False)
    assert client.put(f"/api/v1/library/{item}/sentences/c0", json={"target_text": EDITED}).status_code == 200
    if by_account:
        assert client.request("DELETE", "/api/v1/me", json={"confirm": True}).status_code == 200
    else:
        assert _del(client, item).status_code == 200
    return me, ver, vid


def _other_sees(app, ver, vid) -> str:
    """别的用户走一遍：查找 → 加载 → 资料库详情、时间线、读字幕、导出。返回全部回答的文字"""
    other = new_client(app)
    login(other, "other@example.com")
    texts = []
    m = _match(other, vid)
    assert m["shared"]["id"] == ver
    texts.append(str(m))
    r = _reuse(other, ver)
    assert r.status_code == 200, r.text
    texts.append(r.text)
    item = r.json()["library_item_id"]
    for url, params in [
        (f"/api/v1/library/{item}", None),
        (f"/api/v1/library/{item}/timeline", None),
        (f"/api/v1/subtitle-versions/{ver}/cues", None),
        (f"/api/v1/library/{item}/export", {"format": "srt", "lang": "zh"}),
        (f"/api/v1/library/{item}/export", {"format": "txt", "lang": "zh"}),
    ]:
        resp = other.get(url, params=params)
        assert resp.status_code == 200, (url, resp.text)
        texts.append(resp.text)
    return "\n".join(texts)


def _assert_no_owner(text: str, me: str) -> None:
    assert me not in text and OWNER not in text
    assert EDITED in text and MACHINE not in text  # 改后的译文照常给，改之前模型原来的译文不给


def test_other_user_sees_no_former_owner_after_delete(client, app):
    me, ver, vid = _publish(client, by_account=False)
    _assert_no_owner(_other_sees(app, ver, vid), me)


def test_other_user_sees_no_former_owner_after_account_deletion(client, app):
    me, ver, vid = _publish(client, by_account=True)
    _assert_no_owner(_other_sees(app, ver, vid), me)


@pytest.mark.parametrize("by_account", [False, True])
def test_admin_sees_vco_not_former_owner(client, app, by_account):
    """操作记录里管理员转公共之前打开过的标签仍含原邮箱（R6），按用户 2026-11-04 Q-E 随 ISS-178 修复时再补断言"""
    me, ver, vid = _publish(client, by_account=by_account)
    with admin_client(app) as adm:
        super_admin(adm)
        listing = adm.get(f"/api/v1/admin/content/videos/{vid}")
        assert listing.status_code == 200, listing.text
        rows = {r["id"]: r for r in listing.json()["versions"]}
        assert rows[ver]["owner_id"] is None and rows[ver]["owner_email"] is None and rows[ver]["kind"] == "public"
        detail = adm.get(f"/api/v1/admin/content/versions/{ver}")
        assert detail.status_code == 200, detail.text
        assert detail.json()["version"]["owner_email"] is None
        lines = adm.get(f"/api/v1/admin/content/versions/{ver}/lines")
        assert lines.status_code == 200, lines.text
        text = listing.text + detail.text + lines.text
        assert me not in text and OWNER not in text and PLATFORM_USER_ID not in text
        user = adm.get(f"/api/v1/admin/users/{me}")
        if by_account:
            assert user.status_code == 404  # 账户已删除
        else:
            assert user.status_code == 200, user.text
            assert ver not in user.text  # 原用户的用户详情里不再有这份字幕
