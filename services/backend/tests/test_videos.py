"""F07.1 认出视频与来源判断：/videos/resolve 的探测证据校验、不可用原因、字幕来源、2 小时上限。"""

from tests.conftest import login


def _resolve(client, probe, duration_ms=600_000, **ident):
    body = {"platform": "youtube", "platform_video_id": "dQw4w9WgXcQ", "duration_ms": duration_ms, "probe": probe, **ident}
    return client.post("/api/v1/videos/resolve", json=body)


def test_human_caption_path_ignores_auto_tracks(client):
    login(client)
    r = _resolve(client, {"playable": "ok", "captions_known": True, "caption_tracks": [{"lang": "en", "kind": "auto"}, {"lang": "ko", "kind": "manual"}, {"lang": "en", "kind": "manual"}, {"lang": "ko", "kind": "manual"}]})
    p = r.json()["probe"]
    assert r.status_code == 200
    assert p["status"] == "probed" and p["human_caption"] == "available" and p["human_caption_languages"] == ["ko", "en"]
    assert p["source_path"] == "human_caption" and p["unavailable_reason"] is None and p["video_audio"] == "unknown"
    assert p["max_duration_ms"] == 7_200_000


def test_auto_only_or_none_uses_audio(client):
    login(client)
    p = _resolve(client, {"playable": "ok", "captions_known": True, "caption_tracks": [{"lang": "en", "kind": "auto"}]}).json()["probe"]
    assert p["human_caption"] == "unavailable" and p["human_caption_languages"] == [] and p["source_path"] == "audio"
    p = _resolve(client, {"playable": "ok", "captions_known": True}).json()["probe"]
    assert p["human_caption"] == "unavailable" and p["source_path"] == "audio"


def test_unknown_captions_fall_back_to_audio(client):
    # X 尚未加载字幕清单：不能确认，按录音方式处理，不猜测
    login(client)
    r = client.post("/api/v1/videos/resolve", json={"platform": "x", "platform_video_id": "1840000000000000001", "post_id": "1840000000000000000", "probe": {"playable": "ok", "captions_known": False}})
    p = r.json()["probe"]
    assert p["human_caption"] == "unknown" and p["source_path"] == "audio"


def test_unavailable_reasons_and_priority(client):
    login(client)
    p = _resolve(client, {"is_live": True, "playable": "restricted", "captions_known": True, "caption_tracks": [{"lang": "en", "kind": "manual"}]}, duration_ms=None).json()["probe"]
    assert p["unavailable_reason"] == "live" and p["source_path"] is None
    p = _resolve(client, {"playable": "restricted"}, duration_ms=99_000_000).json()["probe"]
    assert p["unavailable_reason"] == "restricted" and p["source_path"] is None
    p = _resolve(client, {"playable": "ok"}, duration_ms=7_200_001).json()["probe"]
    assert p["unavailable_reason"] == "too_long" and p["source_path"] is None


def test_two_hour_boundary(client):
    login(client)
    assert _resolve(client, {"playable": "ok"}, duration_ms=7_200_000).json()["probe"]["unavailable_reason"] is None
    assert _resolve(client, {"playable": "ok"}, duration_ms=7_201_000).json()["probe"]["unavailable_reason"] == "too_long"
    # 时长未知时不判超限
    assert _resolve(client, {"playable": "ok"}, duration_ms=None).json()["probe"]["unavailable_reason"] is None


def test_probe_evidence_is_validated(client):
    login(client)
    bad = [
        {"caption_tracks": [{"lang": "<script>", "kind": "manual"}]},
        {"caption_tracks": [{"lang": "en", "kind": "asr"}]},
        {"playable": "yes"},
        {"caption_tracks": [{"lang": "en", "kind": "manual"}] * 301},
    ]
    for probe in bad:
        r = _resolve(client, probe)
        assert r.status_code == 422, probe
        assert r.json()["code"] in ("request.invalid", "video.invalid")
    assert _resolve(client, {"playable": "ok"}, duration_ms=-1).status_code == 422


def test_without_probe_stays_not_probed(client):
    login(client)
    p = client.post("/api/v1/videos/resolve", json={"platform": "youtube", "platform_video_id": "dQw4w9WgXcQ"}).json()["probe"]
    assert p["status"] == "not_probed" and p["source_path"] is None


def test_requires_login(client):
    r = _resolve(client, {"playable": "ok"})
    assert r.status_code == 401
